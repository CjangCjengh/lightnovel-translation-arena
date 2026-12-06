import { Env, ParticipantRow, PassageRow } from './types';
import { computeArenaRatings, getParticipantTier, VoteRecordForRating } from './rating';
import { sampleBlindMatch } from './sampling';
import { handleAgentRoutes, randomToken, sha256Hex } from './agent_api';
import { syncArenaToHuggingFace } from './hf_sync';

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Annotator-Code, X-Admin-Token, X-Submission-Token',
    },
  });
}

async function recomputeAndPersistRatings(db: D1Database) {
  const [{ results: participants }, { results: votes }] = await Promise.all([
    db.prepare(`SELECT * FROM participants WHERE active = 1`).all<ParticipantRow>(),
    db
      .prepare(`SELECT left_participant_id, right_participant_id, outcome FROM votes`)
      .all<VoteRecordForRating>(),
  ]);

  const computed = computeArenaRatings(participants, votes);
  const stmts: D1PreparedStatement[] = [];

  for (const p of computed.participants) {
    stmts.push(
      db
        .prepare(
          `UPDATE participants
           SET elo_rating = ?, elo_ci_low = ?, elo_ci_high = ?,
               matches_count = ?, wins_count = ?, losses_count = ?, ties_count = ?,
               dynamic_weight = ?
           WHERE id = ?`
        )
        .bind(
          p.elo_rating,
          p.elo_ci_low,
          p.elo_ci_high,
          p.matches_count,
          p.wins_count,
          p.losses_count,
          p.ties_count,
          p.dynamic_weight,
          p.id
        )
    );
  }

  const now = new Date().toISOString();
  stmts.push(
    db
      .prepare(
        `INSERT INTO system_kv (key, value_json, updated_at)
         VALUES ('leaderboard_meta', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .bind(
        JSON.stringify({
          tieNu: computed.tieNu,
          categorySummaries: computed.categorySummaries,
          headToHead: computed.headToHead,
          totalVotes: computed.totalVotes,
          updatedAt: now,
        }),
        now
      )
  );

  if (stmts.length > 0) {
    // D1 batch supports large arrays, chunk by 50 for safety
    for (let i = 0; i < stmts.length; i += 50) {
      await db.batch(stmts.slice(i, i + 50));
    }
  }

  return computed;
}

async function getAuthenticatedAnnotator(req: Request, db: D1Database) {
  const code = (req.headers.get('X-Annotator-Code') || '').trim();
  if (!code) return null;
  const hash = await sha256Hex(code);
  return db
    .prepare(`SELECT id, nickname, votes_count, created_at FROM annotators WHERE recovery_code_hash = ?`)
    .bind(hash)
    .first<{ id: string; nickname: string; votes_count: number; created_at: string }>();
}

function checkAdminAuth(req: Request, env: Env): boolean {
  const token = (req.headers.get('X-Admin-Token') || '').trim();
  const expected = (env.ADMIN_TOKEN || '').trim();
  return Boolean(expected && token && token === expected);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === 'OPTIONS') {
      return jsonResp({ ok: true });
    }

    try {
      // Delegate /api/agent/* routes
      if (path.startsWith('/api/agent/')) {
        return await handleAgentRoutes(req, env, url);
      }

      // --- Annotator Identity Endpoints ---
      if (path === '/api/annotator/register' && req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>;
        const nickname = String(body.nickname ?? '').trim();
        if (!nickname || nickname.length > 32) {
          return jsonResp({ error: '请输入 1~32 个字符的昵称 ID' }, 400);
        }
        const id = crypto.randomUUID();
        const recoveryCode = randomToken('lna_id', 10);
        const hash = await sha256Hex(recoveryCode);
        const now = new Date().toISOString();

        await env.DB.prepare(
          `INSERT INTO annotators (id, nickname, recovery_code_hash, votes_count, created_at, last_seen_at)
           VALUES (?, ?, ?, 0, ?, ?)`
        )
          .bind(id, nickname, hash, now, now)
          .run();

        return jsonResp({
          annotator_id: id,
          nickname,
          recovery_code: recoveryCode,
          votes_count: 0,
        });
      }

      if (path === '/api/annotator/recover' && req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>;
        const recoveryCode = String(body.recovery_code ?? '').trim();
        if (!recoveryCode) {
          return jsonResp({ error: '请输入恢复码' }, 400);
        }
        const hash = await sha256Hex(recoveryCode);
        const row = await env.DB.prepare(
          `SELECT id, nickname, votes_count, created_at FROM annotators WHERE recovery_code_hash = ?`
        )
          .bind(hash)
          .first<{ id: string; nickname: string; votes_count: number; created_at: string }>();

        if (!row) {
          return jsonResp({ error: '未找到对应的恢复码，请检查是否输入完整' }, 404);
        }

        const newNickname = body.nickname ? String(body.nickname).trim() : '';
        if (newNickname && newNickname.length <= 32 && newNickname !== row.nickname) {
          await env.DB.prepare(`UPDATE annotators SET nickname = ?, last_seen_at = ? WHERE id = ?`)
            .bind(newNickname, new Date().toISOString(), row.id)
            .run();
          row.nickname = newNickname;
        }

        return jsonResp({
          annotator_id: row.id,
          nickname: row.nickname,
          recovery_code: recoveryCode,
          votes_count: row.votes_count,
        });
      }

      if (path === '/api/annotator/me' && req.method === 'GET') {
        const ann = await getAuthenticatedAnnotator(req, env.DB);
        if (!ann) return jsonResp({ error: '未登录或恢复码无效' }, 401);
        return jsonResp(ann);
      }

      // --- Public Metadata & Participants List (for Filter UI & Leaderboard) ---
      if (path === '/api/participants' && req.method === 'GET') {
        const [{ results: participants }, { results: covRows }] = await Promise.all([
          env.DB.prepare(`SELECT * FROM participants WHERE active = 1 ORDER BY elo_rating DESC, display_name ASC`).all<ParticipantRow>(),
          env.DB.prepare(
            `SELECT participant_id, COUNT(*) AS passage_count FROM translations GROUP BY participant_id`
          ).all<{ participant_id: string; passage_count: number }>(),
        ]);
        const covMap = new Map<string, number>();
        for (const r of covRows) covMap.set(r.participant_id, r.passage_count);

        return jsonResp({
          participants: participants.map((p) => ({
            id: p.id,
            display_name: p.display_name,
            kind: p.kind,
            model_tier: getParticipantTier(p),
            in_default_pool: (p.in_default_pool ?? 1) !== 0,
            model_name: p.model_name,
            reasoning_effort: p.reasoning_effort,
            translator_name: p.translator_name,
            source: p.source,
            submitter_name: p.submitter_name,
            elo_rating: p.elo_rating,
            passage_count: covMap.get(p.id) ?? 0,
          })),
        });
      }

      if (path === '/api/leaderboard' && req.method === 'GET') {
        const [{ results: participants }, { results: covRows }, metaRow, countRow] = await Promise.all([
          env.DB.prepare(
            `SELECT * FROM participants WHERE active = 1
             ORDER BY (CASE WHEN matches_count > 0 THEN 0 ELSE 1 END) ASC, elo_rating DESC, matches_count DESC`
          ).all<ParticipantRow>(),
          env.DB.prepare(`SELECT participant_id, COUNT(*) AS passage_count FROM translations GROUP BY participant_id`).all<{
            participant_id: string;
            passage_count: number;
          }>(),
          env.DB.prepare(`SELECT value_json, updated_at FROM system_kv WHERE key = 'leaderboard_meta'`).first<{
            value_json: string;
            updated_at: string;
          }>(),
          env.DB.prepare(
            `SELECT
               (SELECT COUNT(*) FROM passages) AS total_passages,
               (SELECT COUNT(*) FROM votes) AS total_votes,
               (SELECT COUNT(DISTINCT annotator_id) FROM votes) AS total_annotators`
          ).first<{ total_passages: number; total_votes: number; total_annotators: number }>(),
        ]);

        const covMap = new Map<string, number>();
        for (const r of covRows) covMap.set(r.participant_id, r.passage_count);

        let meta = metaRow ? JSON.parse(metaRow.value_json) : null;
        if (!meta || (Array.isArray(meta.categorySummaries) && meta.categorySummaries.some((c: { key?: string }) => c.key === 'ai_all'))) {
          const computed = await recomputeAndPersistRatings(env.DB);
          meta = {
            tieNu: computed.tieNu,
            categorySummaries: computed.categorySummaries,
            headToHead: computed.headToHead,
            totalVotes: computed.totalVotes,
            updatedAt: new Date().toISOString(),
          };
        }

        return jsonResp({
          stats: {
            total_passages: countRow?.total_passages ?? 0,
            total_votes: countRow?.total_votes ?? 0,
            total_annotators: countRow?.total_annotators ?? 0,
            hf_dataset_repo: env.HF_DATASET_REPO,
            updated_at: meta.updatedAt,
          },
          tie_nu: meta.tieNu,
          category_summaries: meta.categorySummaries,
          head_to_head: meta.headToHead,
          participants: participants.map((p, idx) => ({
            rank: idx + 1,
            id: p.id,
            display_name: p.display_name,
            kind: p.kind,
            model_tier: getParticipantTier(p),
            in_default_pool: (p.in_default_pool ?? 1) !== 0,
            model_name: p.model_name,
            reasoning_effort: p.reasoning_effort,
            translator_name: p.translator_name,
            source: p.source,
            submitter_name: p.submitter_name,
            elo_rating: p.elo_rating,
            elo_ci_low: p.elo_ci_low,
            elo_ci_high: p.elo_ci_high,
            matches_count: p.matches_count,
            wins_count: p.wins_count,
            losses_count: p.losses_count,
            ties_count: p.ties_count,
            dynamic_weight: p.dynamic_weight,
            passage_count: covMap.get(p.id) ?? 0,
            provisional: p.matches_count < 8,
          })),
        });
      }

      // --- Blind Match Sampling & Voting ---
      if (path === '/api/match/next' && req.method === 'POST') {
        const ann = await getAuthenticatedAnnotator(req, env.DB);
        if (!ann) {
          return jsonResp({ error: '请先设置或恢复你的标注者昵称 ID' }, 401);
        }

        const body = (await req.json()) as Record<string, unknown>;
        const sessionId = String(body.session_id || crypto.randomUUID()).trim();
        const selectedIds = Array.isArray(body.selected_participant_ids)
          ? (body.selected_participant_ids as unknown[]).map((x) => String(x))
          : null;

        const sampled = await sampleBlindMatch(env.DB, ann.id, sessionId, selectedIds);
        if (sampled.error || !sampled.match) {
          return jsonResp({ error: sampled.error || '无法抽取题目' }, 400);
        }

        const m = sampled.match;
        const assignmentId = crypto.randomUUID();
        const now = new Date().toISOString();

        await env.DB.prepare(
          `INSERT INTO match_assignments
           (id, session_id, annotator_id, passage_id, left_participant_id, right_participant_id, filter_mode, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'assigned', ?)`
        )
          .bind(
            assignmentId,
            sessionId,
            ann.id,
            m.passage.id,
            m.leftParticipant.id,
            m.rightParticipant.id,
            m.filterMode,
            now
          )
          .run();

        // Notice: Strictly NO participant IDs, names, or book titles leaked before voting if book title could hint translator!
        // Wait: showing series/context_note + glossary is needed for accurate judging; translator identity is strictly hidden!
        return jsonResp({
          assignment_id: assignmentId,
          session_id: sessionId,
          filter_mode: m.filterMode,
          passage: {
            id: m.passage.id,
            series_zh: m.passage.series_zh,
            volume_label: m.passage.volume_label,
            context_note: m.passage.context_note,
            glossary: JSON.parse(m.passage.glossary_json),
            ja_paragraphs: JSON.parse(m.passage.ja_paragraphs_json),
            line_count: m.passage.line_count,
            char_count_ja: m.passage.char_count_ja,
          },
          left_paragraphs: m.leftParagraphs,
          right_paragraphs: m.rightParagraphs,
        });
      }

      if (path === '/api/match/vote' && req.method === 'POST') {
        const ann = await getAuthenticatedAnnotator(req, env.DB);
        if (!ann) {
          return jsonResp({ error: '身份校验失败，请刷新重试' }, 401);
        }

        const body = (await req.json()) as Record<string, unknown>;
        const assignmentId = String(body.assignment_id ?? '').trim();
        const outcome = String(body.outcome ?? '').trim() as 'left' | 'right' | 'tie';
        const reason = body.reason ? String(body.reason).trim().slice(0, 1000) : null;
        const readDurationMs =
          typeof body.read_duration_ms === 'number' && body.read_duration_ms >= 0
            ? Math.round(body.read_duration_ms)
            : null;

        let lineCommentsJson: string | null = null;
        if (Array.isArray(body.line_comments)) {
          const cleaned = (body.line_comments as Array<Record<string, unknown>>)
            .slice(0, 60)
            .map((item) => {
              const lineIndex = typeof item.line_index === 'number' ? Math.floor(item.line_index) : -1;
              const prefRaw = item.preference ? String(item.preference).trim() : '';
              const preference = ['left', 'right', 'both_bad'].includes(prefRaw) ? prefRaw : null;
              const comment = item.comment ? String(item.comment).trim().slice(0, 300) : '';
              return { line_index: lineIndex, preference, comment };
            })
            .filter((item) => item.line_index >= 0 && (item.preference !== null || item.comment.length > 0));
          if (cleaned.length > 0) {
            lineCommentsJson = JSON.stringify(cleaned);
          }
        }

        if (!assignmentId || !['left', 'right', 'tie'].includes(outcome)) {
          return jsonResp({ error: '投票参数不完整或无效' }, 400);
        }

        const asg = await env.DB.prepare(`SELECT * FROM match_assignments WHERE id = ? AND annotator_id = ?`)
          .bind(assignmentId, ann.id)
          .first<{
            id: string;
            session_id: string;
            annotator_id: string;
            passage_id: string;
            left_participant_id: string;
            right_participant_id: string;
            filter_mode: string;
            status: string;
          }>();

        if (!asg) {
          return jsonResp({ error: '未找到对应的盲评题目记录' }, 404);
        }

        if (asg.status !== 'voted') {
          const voteId = crypto.randomUUID();
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(
              `INSERT INTO votes
               (id, assignment_id, session_id, annotator_id, annotator_nickname, passage_id,
                left_participant_id, right_participant_id, outcome, reason, line_comments_json, read_duration_ms, filter_mode, synced_to_hf, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
            ).bind(
              voteId,
              asg.id,
              asg.session_id,
              ann.id,
              ann.nickname,
              asg.passage_id,
              asg.left_participant_id,
              asg.right_participant_id,
              outcome,
              reason,
              lineCommentsJson,
              readDurationMs,
              asg.filter_mode,
              now
            ),
            env.DB.prepare(`UPDATE match_assignments SET status = 'voted' WHERE id = ?`).bind(asg.id),
            env.DB.prepare(`UPDATE annotators SET votes_count = votes_count + 1, last_seen_at = ? WHERE id = ?`).bind(
              now,
              ann.id
            ),
          ]);

          // Update Bradley-Terry ratings & dynamic translator weights in background (or inline fast!)
          ctx.waitUntil(recomputeAndPersistRatings(env.DB));
        }

        // Reveal identities of Left and Right now that vote is locked!
        const { results: partRows } = await env.DB.prepare(`SELECT * FROM participants WHERE id IN (?, ?)`)
          .bind(asg.left_participant_id, asg.right_participant_id)
          .all<ParticipantRow>();
        const pMap = new Map<string, ParticipantRow>();
        for (const r of partRows) pMap.set(r.id, r);

        const formatParticipant = (p?: ParticipantRow) =>
          p
            ? {
                id: p.id,
                display_name: p.display_name,
                kind: p.kind,
                model_tier: getParticipantTier(p),
                in_default_pool: (p.in_default_pool ?? 1) !== 0,
                model_name: p.model_name,
                reasoning_effort: p.reasoning_effort,
                translator_name: p.translator_name,
                source: p.source,
                submitter_name: p.submitter_name,
                elo_rating: p.elo_rating,
                matches_count: p.matches_count,
              }
            : null;

        return jsonResp({
          ok: true,
          outcome,
          reveal: {
            left: formatParticipant(pMap.get(asg.left_participant_id)),
            right: formatParticipant(pMap.get(asg.right_participant_id)),
          },
        });
      }

      // --- Session Summary Statistics (when user clicks "结束本轮") ---
      if (path === '/api/session/summary' && req.method === 'GET') {
        const ann = await getAuthenticatedAnnotator(req, env.DB);
        if (!ann) return jsonResp({ error: '未登录' }, 401);

        const sessionId = (url.searchParams.get('session_id') || '').trim();
        if (!sessionId) return jsonResp({ error: '缺少 session_id' }, 400);

        const [{ results: votes }, { results: participants }, { results: passages }] = await Promise.all([
          env.DB.prepare(
            `SELECT * FROM votes WHERE session_id = ? AND annotator_id = ? ORDER BY created_at ASC`
          )
            .bind(sessionId, ann.id)
            .all<{
              id: string;
              passage_id: string;
              left_participant_id: string;
              right_participant_id: string;
              outcome: 'left' | 'right' | 'tie';
              reason: string | null;
              line_comments_json: string | null;
              created_at: string;
            }>(),
          env.DB.prepare(`SELECT * FROM participants`).all<ParticipantRow>(),
          env.DB.prepare(`SELECT id, series_zh, volume_label FROM passages`).all<{
            id: string;
            series_zh: string;
            volume_label: string;
          }>(),
        ]);

        const pMap = new Map<string, ParticipantRow>();
        for (const p of participants) pMap.set(p.id, p);
        const psgMap = new Map<string, { series_zh: string; volume_label: string }>();
        for (const psg of passages) psgMap.set(psg.id, psg);

        const tallies = new Map<
          string,
          {
            id: string;
            display_name: string;
            kind: string;
            model_tier: string;
            matches: number;
            wins: number;
            losses: number;
            ties: number;
            score: number;
          }
        >();

        let twVsAiTotal = 0;
        let twWinsVsAi = 0;
        let aiWinsVsTw = 0;
        let twAiTies = 0;

        let twVsLocalTotal = 0;
        let twWinsVsLocal = 0;
        let localWinsVsTw = 0;
        let twLocalTies = 0;

        const history = votes.map((v, idx) => {
          const left = pMap.get(v.left_participant_id);
          const right = pMap.get(v.right_participant_id);
          const psg = psgMap.get(v.passage_id);

          for (const [side, part] of [
            ['left', left],
            ['right', right],
          ] as const) {
            if (!part) continue;
            let rec = tallies.get(part.id);
            if (!rec) {
              rec = {
                id: part.id,
                display_name: part.display_name,
                kind: part.kind,
                model_tier: getParticipantTier(part),
                matches: 0,
                wins: 0,
                losses: 0,
                ties: 0,
                score: 0,
              };
              tallies.set(part.id, rec);
            }
            rec.matches++;
            if (v.outcome === 'tie') {
              rec.ties++;
              rec.score += 0.5;
            } else if (v.outcome === side) {
              rec.wins++;
              rec.score += 1.0;
            } else {
              rec.losses++;
            }
          }

          if (left && right && left.kind !== right.kind) {
            const twSide = left.kind === 'tw_translator' ? 'left' : 'right';
            const modelPart = left.kind === 'model' ? left : right;
            if (getParticipantTier(modelPart) === 'local') {
              twVsLocalTotal++;
              if (v.outcome === 'tie') twLocalTies++;
              else if (v.outcome === twSide) twWinsVsLocal++;
              else localWinsVsTw++;
            } else {
              twVsAiTotal++;
              if (v.outcome === 'tie') twAiTies++;
              else if (v.outcome === twSide) twWinsVsAi++;
              else aiWinsVsTw++;
            }
          }

          return {
            index: idx + 1,
            passage_id: v.passage_id,
            volume_label: psg?.volume_label ?? v.passage_id,
            left_name: left?.display_name ?? v.left_participant_id,
            left_kind: left?.kind ?? 'model',
            right_name: right?.display_name ?? v.right_participant_id,
            right_kind: right?.kind ?? 'model',
            outcome: v.outcome,
            reason: v.reason || '',
            line_comments: v.line_comments_json ? JSON.parse(v.line_comments_json) : [],
            created_at: v.created_at,
          };
        });

        const breakdown = Array.from(tallies.values())
          .map((r) => ({
            ...r,
            win_rate: r.matches > 0 ? Math.round((r.score / r.matches) * 1000) / 10 : 0,
          }))
          .sort((a, b) => b.win_rate - a.win_rate || b.wins - a.wins || b.matches - a.matches);

        return jsonResp({
          session_id: sessionId,
          annotator_nickname: ann.nickname,
          total_questions: votes.length,
          tw_vs_ai: {
            total: twVsAiTotal,
            tw_wins: twWinsVsAi,
            ai_wins: aiWinsVsTw,
            ties: twAiTies,
          },
          tw_vs_local: {
            total: twVsLocalTotal,
            tw_wins: twWinsVsLocal,
            local_wins: localWinsVsTw,
            ties: twLocalTies,
          },
          participant_breakdown: breakdown,
          history,
        });
      }

      // --- Admin Review & HF Sync Endpoints ---
      if (path.startsWith('/api/admin/')) {
        if (!checkAdminAuth(req, env)) {
          return jsonResp({ error: '管理员密钥无效或未提供' }, 401);
        }

        if (path === '/api/admin/overview' && req.method === 'GET') {
          const [{ results: submissions }, { results: syncLogs }] = await Promise.all([
            env.DB.prepare(
              `SELECT id, token_preview, submitter_nickname, model_name, reasoning_effort, notes,
                      status, submitted_count, valid_count, approved_participant_id, admin_note, created_at, updated_at
               FROM agent_submissions
               ORDER BY updated_at DESC`
            ).all(),
            env.DB.prepare(`SELECT * FROM hf_sync_logs ORDER BY id DESC LIMIT 15`).all(),
          ]);
          return jsonResp({ submissions, sync_logs: syncLogs });
        }

        if (path.startsWith('/api/admin/submission/') && req.method === 'GET') {
          const subId = path.replace('/api/admin/submission/', '').trim();
          const [sub, { results: items }] = await Promise.all([
            env.DB.prepare(`SELECT * FROM agent_submissions WHERE id = ?`).bind(subId).first(),
            env.DB.prepare(
              `SELECT i.*, p.volume_label, p.ja_paragraphs_json, p.glossary_json, p.tw_participant_id,
                      t.zh_paragraphs_json AS tw_zh_paragraphs_json
               FROM agent_submission_items i
               JOIN passages p ON p.id = i.passage_id
               LEFT JOIN translations t ON t.passage_id = i.passage_id AND t.participant_id = p.tw_participant_id
               WHERE i.submission_id = ?
               ORDER BY i.passage_id ASC`
            )
              .bind(subId)
              .all<{
                id: string;
                passage_id: string;
                zh_paragraphs_json: string;
                qc_passed: number;
                qc_report_json: string;
                approved: number;
                volume_label: string;
                ja_paragraphs_json: string;
                glossary_json: string;
                tw_zh_paragraphs_json: string | null;
              }>(),
          ]);
          if (!sub) return jsonResp({ error: '未找到该提交记录' }, 404);
          return jsonResp({
            submission: sub,
            items: items.map((it) => ({
              passage_id: it.passage_id,
              volume_label: it.volume_label,
              qc_passed: it.qc_passed === 1,
              approved: it.approved === 1,
              qc_report: JSON.parse(it.qc_report_json),
              ja_paragraphs: JSON.parse(it.ja_paragraphs_json),
              tw_paragraphs: it.tw_zh_paragraphs_json ? JSON.parse(it.tw_zh_paragraphs_json) : [],
              submitted_paragraphs: JSON.parse(it.zh_paragraphs_json),
              glossary: JSON.parse(it.glossary_json),
            })),
          });
        }

        if (path === '/api/admin/review' && req.method === 'POST') {
          const body = (await req.json()) as Record<string, unknown>;
          const subId = String(body.submission_id ?? '').trim();
          const action = String(body.action ?? '').trim(); // 'approve' | 'reject'
          const adminNote = body.admin_note ? String(body.admin_note).trim() : null;
          const selectedPassageIds = Array.isArray(body.passage_ids)
            ? new Set((body.passage_ids as unknown[]).map((x) => String(x)))
            : null;

          const sub = await env.DB.prepare(`SELECT * FROM agent_submissions WHERE id = ?`)
            .bind(subId)
            .first<{
              id: string;
              submitter_nickname: string;
              model_name: string;
              reasoning_effort: string;
              approved_participant_id: string | null;
            }>();
          if (!sub) return jsonResp({ error: '未找到该提交' }, 404);

          const now = new Date().toISOString();

          if (action === 'reject') {
            await env.DB.prepare(
              `UPDATE agent_submissions SET status = 'rejected', admin_note = ?, updated_at = ? WHERE id = ?`
            )
              .bind(adminNote, now, subId)
              .run();
            return jsonResp({ ok: true, status: 'rejected' });
          }

          if (action === 'approve') {
            const { results: items } = await env.DB.prepare(
              `SELECT passage_id, zh_paragraphs_json, qc_passed FROM agent_submission_items WHERE submission_id = ?`
            )
              .bind(subId)
              .all<{ passage_id: string; zh_paragraphs_json: string; qc_passed: number }>();

            const toApprove = items.filter((it) =>
              selectedPassageIds ? selectedPassageIds.has(it.passage_id) : it.qc_passed === 1
            );
            if (toApprove.length === 0) {
              return jsonResp({ error: '没有可审核通过的有效译文条目' }, 400);
            }

            const slug = `${sub.model_name}-${sub.reasoning_effort}-${sub.submitter_nickname}`
              .toLowerCase()
              .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
              .slice(0, 48);
            const participantId = sub.approved_participant_id || `community:${slug}:${sub.id.slice(0, 6)}`;
            const displayName = `${sub.model_name} (${sub.reasoning_effort}) · @${sub.submitter_nickname}`;

            const stmts: D1PreparedStatement[] = [
              env.DB.prepare(
                `INSERT INTO participants
                 (id, display_name, kind, model_name, reasoning_effort, is_recommended, source, submitter_name, model_tier, in_default_pool, active, created_at)
                 VALUES (?, ?, 'model', ?, ?, 0, 'community', ?, 'community', 1, 1, ?)
                 ON CONFLICT(id) DO UPDATE SET active = 1, display_name = excluded.display_name`
              ).bind(participantId, displayName, sub.model_name, sub.reasoning_effort, sub.submitter_nickname, now),
              env.DB.prepare(
                `UPDATE agent_submissions
                 SET status = 'approved', approved_participant_id = ?, admin_note = ?, updated_at = ?
                 WHERE id = ?`
              ).bind(participantId, adminNote, now, subId),
            ];

            for (const it of toApprove) {
              stmts.push(
                env.DB.prepare(
                  `INSERT INTO translations (id, passage_id, participant_id, zh_paragraphs_json, created_at)
                   VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT(passage_id, participant_id) DO UPDATE SET zh_paragraphs_json = excluded.zh_paragraphs_json`
                ).bind(`${ it.passage_id }::${ participantId }`, it.passage_id, participantId, it.zh_paragraphs_json, now),
                env.DB.prepare(
                  `UPDATE agent_submission_items SET approved = 1, updated_at = ? WHERE submission_id = ? AND passage_id = ?`
                ).bind(now, subId, it.passage_id)
              );
            }

            for (let i = 0; i < stmts.length; i += 40) {
              await env.DB.batch(stmts.slice(i, i + 40));
            }
            await recomputeAndPersistRatings(env.DB);

            return jsonResp({
              ok: true,
              status: 'approved',
              participant_id: participantId,
              approved_passages: toApprove.length,
            });
          }

          return jsonResp({ error: '未知审核操作' }, 400);
        }

        if (path === '/api/admin/sync-hf' && req.method === 'POST') {
          await recomputeAndPersistRatings(env.DB);
          const syncRes = await syncArenaToHuggingFace(env, 'manual');
          return jsonResp(syncRes, syncRes.ok ? 200 : 500);
        }

        if (path === '/api/admin/recompute' && req.method === 'POST') {
          const computed = await recomputeAndPersistRatings(env.DB);
          return jsonResp({ ok: true, total_votes: computed.totalVotes, tie_nu: computed.tieNu });
        }
      }

      // Static frontend fallback (SPA / public assets)
      if (!path.startsWith('/api/')) {
        return await env.ASSETS.fetch(req);
      }

      return jsonResp({ error: 'Not Found' }, 404);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return jsonResp({ error: `服务器内部错误: ${message}` }, 500);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await recomputeAndPersistRatings(env.DB);
        await syncArenaToHuggingFace(env, 'cron');
      })()
    );
  },
};
