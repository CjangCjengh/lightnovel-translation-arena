import { Env, ParticipantRow, PassageRow } from './types';
import { computeArenaRatings, getParticipantTier, VoteRecordForRating } from './rating';
import { sampleBlindMatch } from './sampling';
import { handleAgentRoutes, randomToken, sha256Hex } from './agent_api';
import { handleAdminContributeRoutes, handlePublicContributeRoutes } from './contributions';
import { syncArenaToHuggingFace } from './hf_sync';

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Annotator-Code, X-Voter-Token, X-Admin-Token, X-Submission-Token',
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

async function getVoterIdentity(
  req: Request,
  db: D1Database
): Promise<{ voterKey: string; annotatorId: string | null; nickname: string | null } | null> {
  const ann = await getAuthenticatedAnnotator(req, db);
  if (ann) {
    return { voterKey: `ann:${ann.id}`, annotatorId: ann.id, nickname: ann.nickname };
  }
  const rawToken = (req.headers.get('X-Voter-Token') || '').trim();
  if (rawToken.length >= 12 && rawToken.length <= 96) {
    const h = await sha256Hex(rawToken);
    return { voterKey: `anon:${h.slice(0, 24)}`, annotatorId: null, nickname: null };
  }
  return null;
}

function checkAdminAuth(req: Request, env: Env): boolean {
  const token = (req.headers.get('X-Admin-Token') || '').trim();
  const expected = (env.ADMIN_TOKEN || '').trim();
  return Boolean(expected && token && token === expected);
}

function normalizeBookWalkerUrl(rawInput: string): { url: string; canonicalKey: string } | { error: string } {
  let s = (rawInput || '').trim();
  if (!s) {
    return { error: '请填写书籍链接' };
  }
  if (!/^https?:\/\//i.test(s)) {
    s = `https://${s}`;
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { error: '链接格式无效' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { error: '链接协议无效' };
  }
  u.protocol = 'https:';
  const host = u.hostname.toLowerCase();
  if (!host.includes('.')) {
    return { error: '链接域名无效' };
  }
  const cleanPath = u.pathname.replace(/\/+$/, '');
  if ((!cleanPath || cleanPath.length < 2) && !u.search) {
    return { error: '请填写具体作品页面的链接' };
  }
  const fullUrl = u.toString();
  if (fullUrl.length > 300) {
    return { error: '链接长度超出限制（最多 300 字符）' };
  }
  const lowerPath = cleanPath.toLowerCase();
  const isJpBw = host === 'bookwalker.jp' || (host.endsWith('.bookwalker.jp') && host !== 'global.bookwalker.jp');
  const canonicalKey =
    isJpBw && !lowerPath.startsWith('/search') ? `${host}${lowerPath}` : `${host}${lowerPath}${u.search}`;
  return { url: fullUrl, canonicalKey };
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

      // Delegate /api/contribute/* routes
      if (path.startsWith('/api/contribute/')) {
        const contribResp = await handlePublicContributeRoutes(req, env, path, url, jsonResp);
        if (contribResp) return contribResp;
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

      // --- Public Metadata, Arena Books & Participants List ---
      if (path === '/api/participants' && req.method === 'GET') {
        const [{ results: participants }, { results: covRows }, arenaBooksRes] = await Promise.all([
          env.DB.prepare(`SELECT * FROM participants WHERE active = 1 ORDER BY elo_rating DESC, display_name ASC`).all<ParticipantRow>(),
          env.DB.prepare(
            `SELECT participant_id, COUNT(*) AS passage_count FROM translations GROUP BY participant_id`
          ).all<{ participant_id: string; passage_count: number }>(),
          env.DB.prepare(
            `SELECT p.series_ja,
                    COALESCE(cs.title_zh, MIN(p.series_zh)) AS title_zh,
                    COALESCE(cs.search_aliases, '') AS search_aliases,
                    COALESCE(cs.translators_text, '') AS translators_text,
                    COUNT(*) AS passage_count,
                    MIN(p.sort_order) AS first_sort_order
             FROM passages p
             LEFT JOIN corpus_series cs ON cs.series_ja = p.series_ja
             GROUP BY p.series_ja
             ORDER BY passage_count DESC, first_sort_order ASC`
          )
            .all<{
              series_ja: string;
              title_zh: string;
              search_aliases: string;
              translators_text: string;
              passage_count: number;
              first_sort_order: number;
            }>()
            .catch(() =>
              env.DB.prepare(
                `SELECT series_ja, MIN(series_zh) AS title_zh, '' AS search_aliases, '' AS translators_text,
                        COUNT(*) AS passage_count, MIN(sort_order) AS first_sort_order
                 FROM passages
                 GROUP BY series_ja
                 ORDER BY passage_count DESC, first_sort_order ASC`
              ).all<{
                series_ja: string;
                title_zh: string;
                search_aliases: string;
                translators_text: string;
                passage_count: number;
                first_sort_order: number;
              }>()
            ),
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
          arena_books: (arenaBooksRes.results || []).map((b) => ({
            series_ja: b.series_ja,
            title_zh: b.title_zh,
            search_aliases: b.search_aliases,
            translators_text: b.translators_text,
            passage_count: b.passage_count,
          })),
        });
      }

      // --- Parallel Corpus Book Catalog & Reader Nominations ---
      if (path === '/api/books/catalog' && req.method === 'GET') {
        const voter = await getVoterIdentity(req, env.DB);
        const [{ results: catalogRows }, { results: noteRows }, myVoteRes] = await Promise.all([
          env.DB.prepare(
            `SELECT cs.series_ja,
                    cs.title_zh,
                    cs.search_aliases,
                    cs.vol_count,
                    cs.translators_text,
                    cs.source,
                    cs.bookwalker_url,
                    COALESCE(ap.arena_count, 0) AS arena_count,
                    COALESCE(bv.votes_count, 0) AS votes_count,
                    bv.last_voted_at
             FROM corpus_series cs
             LEFT JOIN (
               SELECT series_ja, COUNT(*) AS arena_count FROM passages GROUP BY series_ja
             ) ap ON ap.series_ja = cs.series_ja
             LEFT JOIN (
               SELECT series_ja, COUNT(*) AS votes_count, MAX(updated_at) AS last_voted_at
               FROM book_suggestion_votes
               GROUP BY series_ja
             ) bv ON bv.series_ja = cs.series_ja
             ORDER BY COALESCE(bv.votes_count, 0) DESC, cs.vol_count DESC, cs.series_ja ASC`
          ).all<{
            series_ja: string;
            title_zh: string;
            search_aliases: string;
            vol_count: number;
            translators_text: string;
            source: string | null;
            bookwalker_url: string | null;
            arena_count: number;
            votes_count: number;
            last_voted_at: string | null;
          }>(),
          env.DB.prepare(
            `SELECT series_ja, voter_nickname, note, updated_at
             FROM book_suggestion_votes
             WHERE note IS NOT NULL AND TRIM(note) != ''
             ORDER BY updated_at DESC
             LIMIT 300`
          ).all<{ series_ja: string; voter_nickname: string | null; note: string; updated_at: string }>(),
          voter
            ? env.DB.prepare(`SELECT series_ja, note FROM book_suggestion_votes WHERE voter_key = ?`)
                .bind(voter.voterKey)
                .all<{ series_ja: string; note: string | null }>()
            : Promise.resolve({ results: [] as { series_ja: string; note: string | null }[] }),
        ]);

        const notesBySeries = new Map<string, Array<{ nickname: string | null; note: string; updated_at: string }>>();
        for (const nr of noteRows) {
          let arr = notesBySeries.get(nr.series_ja);
          if (!arr) {
            arr = [];
            notesBySeries.set(nr.series_ja, arr);
          }
          if (arr.length < 4) {
            arr.push({ nickname: nr.voter_nickname, note: nr.note, updated_at: nr.updated_at });
          }
        }

        const myMap = new Map<string, string | null>();
        for (const mv of myVoteRes.results || []) {
          myMap.set(mv.series_ja, mv.note ?? null);
        }

        const books = catalogRows.map((r) => ({
          series_ja: r.series_ja,
          title_zh: r.title_zh,
          search_aliases: r.search_aliases,
          vol_count: r.vol_count,
          translators_text: r.translators_text,
          source: r.source || 'corpus',
          bookwalker_url: r.bookwalker_url || null,
          arena_count: r.arena_count,
          votes_count: r.votes_count,
          my_voted: myMap.has(r.series_ja),
          my_note: myMap.get(r.series_ja) ?? '',
          notes: notesBySeries.get(r.series_ja) ?? [],
        }));

        return jsonResp({
          total_corpus_books: books.filter((b) => b.source !== 'custom').length,
          custom_books_count: books.filter((b) => b.source === 'custom').length,
          in_arena_books: books.filter((b) => b.arena_count > 0).length,
          books,
        });
      }

      if (path === '/api/books/suggest' && req.method === 'POST') {
        const voter = await getVoterIdentity(req, env.DB);
        if (!voter) {
          return jsonResp({ error: '缺少投票会话标识，请刷新页面后重试' }, 400);
        }

        const body = (await req.json()) as Record<string, unknown>;
        const seriesJa = String(body.series_ja ?? '').trim();
        const action = String(body.action ?? 'toggle').trim(); // 'toggle' | 'upvote' | 'unvote' | 'note'
        const hasNoteField = Object.prototype.hasOwnProperty.call(body, 'note');
        const cleanNote = body.note ? String(body.note).trim().slice(0, 200) : null;

        if (!seriesJa) {
          return jsonResp({ error: '请选择要提名的书籍' }, 400);
        }

        const existsRow = await env.DB.prepare(`SELECT series_ja, source FROM corpus_series WHERE series_ja = ?`)
          .bind(seriesJa)
          .first<{ series_ja: string; source: string | null }>();
        if (!existsRow) {
          return jsonResp({ error: '所选书目不存在' }, 404);
        }

        const existingVote = await env.DB.prepare(
          `SELECT id, note FROM book_suggestion_votes WHERE series_ja = ? AND voter_key = ?`
        )
          .bind(seriesJa, voter.voterKey)
          .first<{ id: string; note: string | null }>();

        const now = new Date().toISOString();
        let voted = false;
        let savedNote: string | null = existingVote?.note ?? null;

        if (action === 'unvote' || (action === 'toggle' && existingVote)) {
          if (existingVote) {
            await env.DB.prepare(`DELETE FROM book_suggestion_votes WHERE id = ?`).bind(existingVote.id).run();
          }
          voted = false;
          savedNote = null;
        } else {
          voted = true;
          savedNote = hasNoteField ? cleanNote : existingVote?.note ?? null;
          if (existingVote) {
            await env.DB.prepare(
              `UPDATE book_suggestion_votes
               SET annotator_id = COALESCE(?, annotator_id),
                   voter_nickname = COALESCE(?, voter_nickname),
                   note = ?,
                   updated_at = ?
               WHERE id = ?`
            )
              .bind(voter.annotatorId, voter.nickname, savedNote, now, existingVote.id)
              .run();
          } else {
            await env.DB.prepare(
              `INSERT INTO book_suggestion_votes
               (id, series_ja, voter_key, annotator_id, voter_nickname, note, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            )
              .bind(
                crypto.randomUUID(),
                seriesJa,
                voter.voterKey,
                voter.annotatorId,
                voter.nickname,
                savedNote,
                now,
                now
              )
              .run();
          }
        }

        const cntRow = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM book_suggestion_votes WHERE series_ja = ?`
        )
          .bind(seriesJa)
          .first<{ cnt: number }>();

        const votesCount = cntRow?.cnt ?? 0;
        let removedCustom = false;
        if (!voted && votesCount === 0 && existsRow.source === 'custom') {
          await env.DB.prepare(
            `DELETE FROM corpus_series
             WHERE series_ja = ? AND source = 'custom'
               AND NOT EXISTS (SELECT 1 FROM book_suggestion_votes WHERE series_ja = ?)`
          )
            .bind(seriesJa, seriesJa)
            .run();
          removedCustom = true;
        }

        return jsonResp({
          ok: true,
          series_ja: seriesJa,
          voted,
          note: savedNote ?? '',
          votes_count: votesCount,
          removed_custom: removedCustom,
        });
      }

      if (path === '/api/books/custom' && req.method === 'POST') {
        const voter = await getVoterIdentity(req, env.DB);
        if (!voter) {
          return jsonResp({ error: '缺少投票会话标识，请刷新页面后重试' }, 400);
        }

        const body = (await req.json()) as Record<string, unknown>;
        let rawJa = String(body.series_ja ?? body.title ?? '')
          .replace(/[\r\n\t]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        let rawUrl = String(body.bookwalker_url ?? body.source_url ?? '').trim();

        if (
          !rawUrl &&
          rawJa &&
          (/^https?:\/\//i.test(rawJa) || /^(www\.|[a-z0-9-]+\.(jp|com|cn|net|org|tv|me|cc)\/\S+)/i.test(rawJa))
        ) {
          rawUrl = rawJa;
          rawJa = '';
        }

        let cleanedJa = rawJa.replace(/^[《『「【"']+|[》』」】"']+$/g, '').trim();
        if (cleanedJa.length > 120) {
          cleanedJa = cleanedJa.slice(0, 120).trim();
        }

        let parsedUrl: { url: string; canonicalKey: string } | null = null;
        if (rawUrl) {
          const bw = normalizeBookWalkerUrl(rawUrl);
          if ('error' in bw) {
            return jsonResp({ error: bw.error }, 400);
          }
          parsedUrl = bw;
        }

        if (!cleanedJa && !parsedUrl) {
          return jsonResp({ error: '请填写书名或作品链接' }, 400);
        }

        let derivedLabel = '';
        if (!cleanedJa && parsedUrl) {
          try {
            const u = new URL(parsedUrl.url);
            const hostClean = u.hostname.replace(/^www\./i, '');
            let pathClean = u.pathname.replace(/\/+$/, '');
            try {
              pathClean = decodeURIComponent(pathClean);
            } catch {
              // keep raw
            }
            derivedLabel = `${hostClean}${pathClean}${u.search}`.slice(0, 120);
          } catch {
            derivedLabel = parsedUrl.url.slice(0, 120);
          }
        }

        const nfkcJa = (cleanedJa || derivedLabel).normalize('NFKC').trim();
        let matchedRow: { series_ja: string; title_zh: string; source: string | null; bookwalker_url: string | null } | null =
          null;

        if (cleanedJa) {
          matchedRow = await env.DB.prepare(
            `SELECT series_ja, title_zh, source, bookwalker_url
             FROM corpus_series
             WHERE LOWER(series_ja) IN (LOWER(?), LOWER(?))
                OR LOWER(title_zh) IN (LOWER(?), LOWER(?))
             LIMIT 1`
          )
            .bind(cleanedJa, nfkcJa, cleanedJa, nfkcJa)
            .first<{ series_ja: string; title_zh: string; source: string | null; bookwalker_url: string | null }>();
        }

        if (!matchedRow && parsedUrl) {
          const { results: customRows } = await env.DB.prepare(
            `SELECT series_ja, title_zh, source, bookwalker_url
             FROM corpus_series
             WHERE bookwalker_url IS NOT NULL`
          ).all<{ series_ja: string; title_zh: string; source: string | null; bookwalker_url: string | null }>();
          for (const cr of customRows) {
            if (!cr.bookwalker_url) continue;
            const parsed = normalizeBookWalkerUrl(cr.bookwalker_url);
            if (!('error' in parsed) && parsed.canonicalKey === parsedUrl.canonicalKey) {
              matchedRow = cr;
              break;
            }
          }
        }

        const now = new Date().toISOString();

        if (matchedRow) {
          if (!matchedRow.bookwalker_url && parsedUrl) {
            await env.DB.prepare(`UPDATE corpus_series SET bookwalker_url = ? WHERE series_ja = ?`)
              .bind(parsedUrl.url, matchedRow.series_ja)
              .run();
          }

          const existingVote = await env.DB.prepare(
            `SELECT id FROM book_suggestion_votes WHERE series_ja = ? AND voter_key = ?`
          )
            .bind(matchedRow.series_ja, voter.voterKey)
            .first<{ id: string }>();

          if (!existingVote) {
            await env.DB.prepare(
              `INSERT INTO book_suggestion_votes
               (id, series_ja, voter_key, annotator_id, voter_nickname, note, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
            )
              .bind(crypto.randomUUID(), matchedRow.series_ja, voter.voterKey, voter.annotatorId, voter.nickname, now, now)
              .run();
          }

          const cntRow = await env.DB.prepare(
            `SELECT COUNT(*) AS cnt FROM book_suggestion_votes WHERE series_ja = ?`
          )
            .bind(matchedRow.series_ja)
            .first<{ cnt: number }>();

          return jsonResp({
            ok: true,
            created: false,
            existed: true,
            series_ja: matchedRow.series_ja,
            title_zh: matchedRow.title_zh,
            source: matchedRow.source || 'corpus',
            bookwalker_url: matchedRow.bookwalker_url || (parsedUrl ? parsedUrl.url : null),
            voted: true,
            votes_count: cntRow?.cnt ?? 1,
          });
        }

        const since24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        const quotaRow = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt
           FROM book_suggestion_votes bv
           JOIN corpus_series cs ON cs.series_ja = bv.series_ja
           WHERE bv.voter_key = ? AND cs.source = 'custom' AND bv.created_at > ?`
        )
          .bind(voter.voterKey, since24h)
          .first<{ cnt: number }>();

        if ((quotaRow?.cnt ?? 0) >= 30) {
          return jsonResp({ error: '单日提名书单外新书数量已达上限' }, 429);
        }

        const finalKey = (cleanedJa || derivedLabel).slice(0, 120);
        const finalUrl = parsedUrl ? parsedUrl.url : null;

        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO corpus_series
             (series_ja, title_zh, search_aliases, vol_count, translators_text, source, bookwalker_url, created_at)
             VALUES (?, ?, '', 0, '', 'custom', ?, ?)`
          ).bind(finalKey, finalKey, finalUrl, now),
          env.DB.prepare(
            `INSERT INTO book_suggestion_votes
             (id, series_ja, voter_key, annotator_id, voter_nickname, note, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
          ).bind(crypto.randomUUID(), finalKey, voter.voterKey, voter.annotatorId, voter.nickname, now, now),
        ]);

        return jsonResp({
          ok: true,
          created: true,
          existed: false,
          series_ja: finalKey,
          title_zh: finalKey,
          source: 'custom',
          bookwalker_url: finalUrl,
          voted: true,
          votes_count: 1,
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
        if (
          !meta ||
          (Array.isArray(meta.categorySummaries) &&
            meta.categorySummaries.some((c: { key?: string }) => c.key === 'ai_all' || c.key === 'ai_local'))
        ) {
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
        const selectedSeries = Array.isArray(body.selected_series)
          ? (body.selected_series as unknown[]).map((x) => String(x))
          : null;

        const sampled = await sampleBlindMatch(env.DB, ann.id, sessionId, selectedIds, selectedSeries);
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
            series_ja: m.passage.series_ja,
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
        const outcome = String(body.outcome ?? '').trim() as 'left' | 'right' | 'tie' | 'none';
        const finalize = Boolean(body.finalize);
        const includeReveal = body.include_reveal === undefined ? true : Boolean(body.include_reveal);
        const reason = body.reason ? String(body.reason).trim().slice(0, 1000) : null;
        const readDurationMs =
          typeof body.read_duration_ms === 'number' && body.read_duration_ms >= 0
            ? Math.round(body.read_duration_ms)
            : null;

        let lineCommentsJson: string | null = null;
        if (Array.isArray(body.line_comments)) {
          const cleaned = (body.line_comments as Array<Record<string, unknown>>)
            .slice(0, 80)
            .map((item) => {
              const lineIndex = typeof item.line_index === 'number' ? Math.floor(item.line_index) : -1;
              const prefRaw = item.preference ? String(item.preference).trim() : '';
              const preference = ['left', 'right', 'tie', 'both_bad'].includes(prefRaw) ? prefRaw : null;
              const comment = item.comment ? String(item.comment).trim().slice(0, 300) : '';
              return { line_index: lineIndex, preference, comment };
            })
            .filter((item) => item.line_index >= 0 && (item.preference !== null || item.comment.length > 0));
          if (cleaned.length > 0) {
            lineCommentsJson = JSON.stringify(cleaned);
          }
        }

        if (!assignmentId || !['left', 'right', 'tie', 'none'].includes(outcome)) {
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

        if (asg.status === 'skipped') {
          return jsonResp({ error: '该题投票已作废，无法重新计票' }, 400);
        }

        const existingVote = await env.DB.prepare(
          `SELECT id FROM votes WHERE assignment_id = ? AND annotator_id = ?`
        )
          .bind(asg.id, ann.id)
          .first<{ id: string }>();

        const now = new Date().toISOString();

        if (outcome === 'none') {
          if (existingVote) {
            await env.DB.batch([
              env.DB.prepare(`DELETE FROM votes WHERE id = ?`).bind(existingVote.id),
              env.DB.prepare(`UPDATE match_assignments SET status = 'assigned' WHERE id = ?`).bind(asg.id),
              env.DB.prepare(
                `UPDATE annotators SET votes_count = MAX(0, votes_count - 1), last_seen_at = ? WHERE id = ?`
              ).bind(now, ann.id),
            ]);
            if (finalize) {
              await recomputeAndPersistRatings(env.DB);
            } else {
              ctx.waitUntil(recomputeAndPersistRatings(env.DB));
            }
          }
          return jsonResp({
            ok: true,
            outcome: 'none',
            cleared: true,
            had_vote: Boolean(existingVote),
            reveal: null,
          });
        }

        if (!existingVote) {
          const voteId = crypto.randomUUID();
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
        } else {
          await env.DB.batch([
            env.DB.prepare(
              `UPDATE votes
               SET outcome = ?, reason = ?, line_comments_json = ?, read_duration_ms = ?, synced_to_hf = 0
               WHERE id = ?`
            ).bind(outcome, reason, lineCommentsJson, readDurationMs, existingVote.id),
            env.DB.prepare(`UPDATE match_assignments SET status = 'voted' WHERE id = ?`).bind(asg.id),
            env.DB.prepare(`UPDATE annotators SET last_seen_at = ? WHERE id = ?`).bind(now, ann.id),
          ]);
        }

        if (finalize) {
          await recomputeAndPersistRatings(env.DB);
        } else {
          ctx.waitUntil(recomputeAndPersistRatings(env.DB));
        }

        let reveal: { left: unknown; right: unknown } | null = null;
        if (includeReveal) {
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

          reveal = {
            left: formatParticipant(pMap.get(asg.left_participant_id)),
            right: formatParticipant(pMap.get(asg.right_participant_id)),
          };
        }

        return jsonResp({
          ok: true,
          outcome,
          created: !existingVote,
          updated: Boolean(existingVote),
          reveal,
        });
      }

      if (path === '/api/match/revoke' && req.method === 'POST') {
        const ann = await getAuthenticatedAnnotator(req, env.DB);
        if (!ann) {
          return jsonResp({ error: '身份校验失败，请刷新重试' }, 401);
        }

        const body = (await req.json()) as Record<string, unknown>;
        const assignmentId = String(body.assignment_id ?? '').trim();
        if (!assignmentId) {
          return jsonResp({ error: '缺少题目参数' }, 400);
        }

        const asg = await env.DB.prepare(
          `SELECT id, annotator_id, status FROM match_assignments WHERE id = ? AND annotator_id = ?`
        )
          .bind(assignmentId, ann.id)
          .first<{ id: string; annotator_id: string; status: string }>();

        if (!asg) {
          return jsonResp({ error: '未找到对应的盲评题目记录' }, 404);
        }
        if (asg.status === 'skipped') {
          return jsonResp({ ok: true, already_revoked: true });
        }
        if (asg.status !== 'voted') {
          return jsonResp({ error: '该题尚未提交投票' }, 400);
        }

        const existingVote = await env.DB.prepare(
          `SELECT id FROM votes WHERE assignment_id = ? AND annotator_id = ?`
        )
          .bind(asg.id, ann.id)
          .first<{ id: string }>();

        const now = new Date().toISOString();
        const stmts: D1PreparedStatement[] = [
          env.DB.prepare(`DELETE FROM votes WHERE assignment_id = ? AND annotator_id = ?`).bind(asg.id, ann.id),
          env.DB.prepare(`UPDATE match_assignments SET status = 'skipped' WHERE id = ? AND annotator_id = ?`).bind(
            asg.id,
            ann.id
          ),
        ];
        if (existingVote) {
          stmts.push(
            env.DB.prepare(
              `UPDATE annotators SET votes_count = MAX(0, votes_count - 1), last_seen_at = ? WHERE id = ?`
            ).bind(now, ann.id)
          );
        }

        await env.DB.batch(stmts);
        await recomputeAndPersistRatings(env.DB);

        return jsonResp({
          ok: true,
          assignment_id: asg.id,
          deleted_vote: Boolean(existingVote),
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
            const humanPart = left.kind === 'tw_translator' ? left : right;
            const modelPart = left.kind === 'model' ? left : right;
            if (getParticipantTier(humanPart) === 'tw') {
              const twSide = left.kind === 'tw_translator' ? 'left' : 'right';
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

        const adminContribResp = await handleAdminContributeRoutes(req, env, path, url, jsonResp);
        if (adminContribResp) return adminContribResp;

        if (path === '/api/admin/overview' && req.method === 'GET') {
          const [{ results: submissions }, { results: syncLogs }, bookSugRes, contribRes] = await Promise.all([
            env.DB.prepare(
              `SELECT id, token_preview, submitter_nickname, model_name, reasoning_effort, notes,
                      status, submitted_count, valid_count, approved_participant_id, admin_note, created_at, updated_at
               FROM agent_submissions
               ORDER BY updated_at DESC`
            ).all(),
            env.DB.prepare(`SELECT * FROM hf_sync_logs ORDER BY id DESC LIMIT 15`).all(),
            env.DB.prepare(
              `SELECT cs.series_ja,
                      cs.title_zh,
                      cs.vol_count,
                      cs.translators_text,
                      cs.source,
                      cs.bookwalker_url,
                      COALESCE(ap.arena_count, 0) AS arena_count,
                      COUNT(bv.id) AS votes_count,
                      MAX(bv.updated_at) AS last_voted_at,
                      GROUP_CONCAT(
                        CASE WHEN bv.note IS NOT NULL AND TRIM(bv.note) != ''
                             THEN COALESCE(bv.voter_nickname, '匿名读者') || '：' || bv.note
                             ELSE NULL END,
                        ' ｜ '
                      ) AS notes_summary
               FROM book_suggestion_votes bv
               JOIN corpus_series cs ON cs.series_ja = bv.series_ja
               LEFT JOIN (SELECT series_ja, COUNT(*) AS arena_count FROM passages GROUP BY series_ja) ap
                 ON ap.series_ja = cs.series_ja
               GROUP BY cs.series_ja
               ORDER BY votes_count DESC, last_voted_at DESC`
            )
              .all()
              .catch(() => ({ results: [] })),
            env.DB.prepare(
              `SELECT id, token_preview, translator_nickname, series_ja, title_zh, bookwalker_url, scope_note,
                      ja_filename, zh_filename, ja_char_count, zh_char_count, ja_line_count, zh_line_count,
                      text_purged, status, admin_note, created_at, updated_at
               FROM book_contributions
               ORDER BY updated_at DESC`
            )
              .all()
              .catch(() => ({ results: [] })),
          ]);
          return jsonResp({
            submissions,
            sync_logs: syncLogs,
            book_suggestions: bookSugRes.results || [],
            book_contributions: contribRes.results || [],
          });
        }

        if (path === '/api/admin/custom-book/delete' && req.method === 'POST') {
          const body = (await req.json()) as Record<string, unknown>;
          const seriesJa = String(body.series_ja ?? '').trim();
          if (!seriesJa) {
            return jsonResp({ error: '缺少书名参数' }, 400);
          }
          const row = await env.DB.prepare(
            `SELECT series_ja FROM corpus_series WHERE series_ja = ? AND source = 'custom'`
          )
            .bind(seriesJa)
            .first<{ series_ja: string }>();
          if (!row) {
            return jsonResp({ error: '未找到该书单外提名记录' }, 404);
          }
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM book_suggestion_votes WHERE series_ja = ?`).bind(seriesJa),
            env.DB.prepare(`DELETE FROM corpus_series WHERE series_ja = ? AND source = 'custom'`).bind(seriesJa),
          ]);
          return jsonResp({ ok: true, series_ja: seriesJa });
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
