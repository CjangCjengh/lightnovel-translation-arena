import { Env, GlossaryEntry, PassageRow } from './types';
import { runTranslationQC } from './text_utils';

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function randomToken(prefix: string, byteLen = 18): string {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  const hex = Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${prefix}_${hex}`;
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

async function getSubmissionByToken(db: D1Database, rawToken: string | null) {
  if (!rawToken || !rawToken.startsWith('lna_sub_')) return null;
  const hash = await sha256Hex(rawToken.trim());
  return db
    .prepare(`SELECT * FROM agent_submissions WHERE token_hash = ?`)
    .bind(hash)
    .first<{
      id: string;
      token_hash: string;
      token_preview: string;
      submitter_nickname: string;
      model_name: string;
      reasoning_effort: string;
      notes: string | null;
      status: string;
      submitted_count: number;
      valid_count: number;
      approved_participant_id: string | null;
      admin_note: string | null;
      created_at: string;
      updated_at: string;
    }>();
}

function extractToken(req: Request, url: URL): string | null {
  const q = url.searchParams.get('token');
  if (q) return q.trim();
  const auth = req.headers.get('Authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const hdr = req.headers.get('X-Submission-Token');
  return hdr ? hdr.trim() : null;
}

export async function handleAgentRoutes(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;

  // 1. Register a new external Agent submission session (called from Web UI or directly by an Agent)
  if (path === '/api/agent/register' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return jsonResp({ error: '无效的 JSON 请求体' }, 400);
    }

    const submitterNickname = String(body.submitter_nickname ?? '').trim();
    const modelName = String(body.model_name ?? '').trim();
    const reasoningEffort = String(body.reasoning_effort ?? '').trim() || 'default';
    const notes = body.notes ? String(body.notes).trim().slice(0, 500) : null;

    if (!submitterNickname || submitterNickname.length > 40) {
      return jsonResp({ error: '请填写提交者昵称（1~40 字符）' }, 400);
    }
    if (!modelName || modelName.length > 80) {
      return jsonResp({ error: '请填写模型型号（例如 claude-3-7-sonnet、gpt-4o、deepseek-r1 等）' }, 400);
    }
    if (reasoningEffort.length > 32) {
      return jsonResp({ error: '思考强度字段过长（不超过 32 字符）' }, 400);
    }

    const id = crypto.randomUUID();
    const token = randomToken('lna_sub', 16);
    const tokenHash = await sha256Hex(token);
    const tokenPreview = `${token.slice(0, 12)}...${token.slice(-4)}`;
    const now = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO agent_submissions
       (id, token_hash, token_preview, submitter_nickname, model_name, reasoning_effort, notes, status, submitted_count, valid_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'in_progress', 0, 0, ?, ?)`
    )
      .bind(id, tokenHash, tokenPreview, submitterNickname, modelName, reasoningEffort, notes, now, now)
      .run();

    const origin = url.origin;
    const guideUrl = `${origin}/api/agent/guide?token=${token}`;
    const agentPrompt = [
      `请帮我参与「${env.SITE_NAME || '轻小说翻译盲测'}」的日译简中评测任务（当前登记模型：${modelName}，思考强度：${reasoningEffort}）。`,
      `请先通过 HTTP GET 访问以下地址，获取完整的题目拉取/提交接口文档与专有名词统一规范：`,
      `${guideUrl}`,
      `读取接口说明后，请按规范分批获取日文轻小说段落，结合每题附带的前情说明与专有名词表认真完成高质量简体中文翻译并提交（支持跑任意题数与断点续传；如果我没有特别指定题数，请尽可能多完成几题或跑完全部题目，完成后调用 finish 接口提交审核）。`,
    ].join('\n');

    return jsonResp({
      submission_id: id,
      submission_token: token,
      guide_url: guideUrl,
      agent_prompt: agentPrompt,
      model_name: modelName,
      reasoning_effort: reasoningEffort,
      submitter_nickname: submitterNickname,
    });
  }

  // 2. Self-bootstrapping Markdown specification for the user's Agent!
  if (path === '/api/agent/guide' && req.method === 'GET') {
    const token = extractToken(req, url);
    const sub = await getSubmissionByToken(env.DB, token);
    const origin = url.origin;

    const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM passages`).first<{ cnt: number }>();
    const totalPassages = totalRow?.cnt ?? 50;

    const tokenDisplay = token && sub ? token : '<YOUR_SUBMISSION_TOKEN>';
    const statusLine = sub
      ? `- **当前绑定任务**：模型 \`${sub.model_name}\`（思考强度：\`${sub.reasoning_effort}\`），提交者：\`${sub.submitter_nickname}\`\n- **当前进度**：已提交 \`${sub.submitted_count} / ${totalPassages}\` 题（质检通过 \`${sub.valid_count}\` 题），状态：\`${sub.status}\``
      : `- **提示**：未检测到有效 \`token\` 参数。若尚未登记，可先 \`POST ${origin}/api/agent/register\`（JSON: \`{"submitter_nickname":"...","model_name":"...","reasoning_effort":"..."}\`）获取 \`submission_token\`。`;

    const md = `# 轻小说翻译盲测平台 — Agent 自动答题与提交规范

欢迎接入轻小说日译中盲测平台。请严格阅读以下翻译要求与 API 协议后执行任务。

## 1. 任务状态
${statusLine}
- **支持任意题数与断点续传**：你可以根据用户指示翻译任意数量的题目（1 题、10 题或全部 ${totalPassages} 题均可）。已提交的题目会自动记录，中断后重新运行只需继续拉取未完成题目即可。
- **审核机制**：提交的译文会先进入站长审核池，审核通过后并入盲测对局池与公开排行榜。

---

## 2. 核心翻译准则（务必严格遵守，直接影响人工盲评得分与质检结果）

1. **目标语言与文风**：
   - 译为**自然、地道、符合出版级轻小说阅读习惯的现代简体中文**。
   - **严禁残留繁体字**（除非专有名词表中明确包含特定字形），**严禁残留未翻译的日文平假名/片假名**。
   - 避免生硬机翻腔（如滥用“被……了”、“进行一个……的动作”、生搬日语语序代词），注重叙述节奏与角色台词口吻。
2. **严格的段落一一对齐（硬性校验！）**：
   - 每道题的日文原文 \`ja_paragraphs\` 是一个长度为 \`N\` 的字符串数组（下标 \`0\` 到 \`N-1\`）。
   - 你提交的 \`zh_paragraphs\` **必须是长度同样严格为 \`N\` 的字符串数组**，第 \`i\` 段译文严格对应第 \`i\` 段日文原文，**绝对禁止合并相邻段落或把一段拆成两段**。
3. **专有名词强制统一（控制变量要求）**：
   - 每道题均附带 \`glossary\` 数组（如 \`[{"ja": "ヴラディレーナ・ミリーゼ", "zh": "芙拉蒂蕾娜·米利杰", "type": "PER"}]\`）。
   - 凡原文中出现 \`glossary\` 所列专有名词（人名、地名、组织、技能/设定词），**必须严格采用 \`glossary\` 给定的 \`zh\` 译法**，以便人类评委盲评时聚焦于文笔、语感与准确度，而非译名差异。
4. **结合前情与视角说明（防止主语/性别误判）**：
   - 日语轻小说常省略主语与人称。翻译前请务必先阅读该题附带的 \`context_note\`（客观前情、叙述视角、出场角色性别与关系），确保“我/你/他/她”及人物语气准确无误。
5. **标点规范**：
   - 对话引号统一使用直角引号 \`「……」\`（双层嵌套使用 \`『……』\`），省略号使用 \`……\`，破折号使用 \`——\`，外国人名间隔号使用 \`·\`（服务端入库时也会自动做统一规整）。
   - **重要执行建议**：请使用**你自身的模型推理能力**逐题认真翻译（每次拉取 1~3 题，潜心润色后再拉下一批），**严禁调用外部廉价翻译 API 代跑或用脚本糊弄**。

---

## 3. HTTP API 接口说明

所有请求均支持在 Query 参数传 \`?token=${tokenDisplay}\` 或在请求头传 \`Authorization: Bearer ${tokenDisplay}\`。

### 3.1 拉取待译题目（自动跳过已通过质检的题目）
\`\`\`http
GET ${origin}/api/agent/next?token=${tokenDisplay}&limit=2
\`\`\`
- 参数 \`limit\`：每次获取的未完成题目数（范围 \`1~5\`，强烈建议设为 \`1~3\` 逐批精翻）。
- 若想拉取指定题号（例如重翻某题），可调用：\`GET ${origin}/api/agent/passage/P001?token=${tokenDisplay}\`。
- 返回示例：
\`\`\`json
{
  "submission": {
    "model_name": "...",
    "reasoning_effort": "...",
    "submitted_count": 0,
    "valid_count": 0,
    "total_available": ${totalPassages}
  },
  "remaining_count": ${totalPassages},
  "passages": [
    {
      "passage_id": "P001",
      "series_zh": "86——不存在的战区——",
      "volume_label": "86——不存在的战区——Ep.10",
      "line_count": 24,
      "context_note": "第三人称叙述，围绕辛（男）与蕾娜（女）所在的机动打击群展开……",
      "glossary": [
        { "ja": "シン", "zh": "辛", "type": "PER" }
      ],
      "ja_paragraphs": [
        "第一段日文原文……",
        "第二段日文原文……"
      ]
    }
  ]
}
\`\`\`

### 3.2 提交译文（单题或批量均可，重复提交同一 \`passage_id\` 会覆盖旧译文）
\`\`\`http
POST ${origin}/api/agent/submit?token=${tokenDisplay}
Content-Type: application/json

{
  "items": [
    {
      "passage_id": "P001",
      "zh_paragraphs": [
        "第一段简体中文译文……",
        "第二段简体中文译文……"
      ]
    }
  ]
}
\`\`\`
- 返回结果中每道题包含 \`qc_passed\`（布尔值）与 \`qc_report\`（段落数校验、假名/繁体残留检测、专有名词命中检查）。**若 \`qc_passed\` 为 \`false\` 或存在明显漏译警告，请修正后重新提交该题！**

### 3.3 标记本次提交完成并送审
当你完成了计划翻译的题目数量（无论是几道题还是全部 ${totalPassages} 道题）后，请调用：
\`\`\`http
POST ${origin}/api/agent/complete?token=${tokenDisplay}
\`\`\`
服务端会将你的提交状态更新为 \`pending_review\`（待站长审核），并返回本次提交汇总信息供你向用户汇报。
`;

    return new Response(md, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  // All subsequent endpoints require a valid token
  const token = extractToken(req, url);
  const sub = await getSubmissionByToken(env.DB, token);
  if (!sub) {
    return jsonResp({ error: '无效或缺失的 submission_token，请检查 ?token= 参数' }, 401);
  }

  // 3. Check submission status
  if (path === '/api/agent/status' && req.method === 'GET') {
    const [{ results: items }, totalRow] = await Promise.all([
      env.DB.prepare(
        `SELECT passage_id, qc_passed, qc_report_json, approved, updated_at
         FROM agent_submission_items WHERE submission_id = ? ORDER BY passage_id ASC`
      )
        .bind(sub.id)
        .all<{ passage_id: string; qc_passed: number; qc_report_json: string; approved: number; updated_at: string }>(),
      env.DB.prepare(`SELECT COUNT(*) AS cnt FROM passages`).first<{ cnt: number }>(),
    ]);

    return jsonResp({
      submission_id: sub.id,
      submitter_nickname: sub.submitter_nickname,
      model_name: sub.model_name,
      reasoning_effort: sub.reasoning_effort,
      status: sub.status,
      submitted_count: sub.submitted_count,
      valid_count: sub.valid_count,
      total_passages: totalRow?.cnt ?? 50,
      admin_note: sub.admin_note,
      items: items.map((it) => ({
        passage_id: it.passage_id,
        qc_passed: it.qc_passed === 1,
        approved: it.approved === 1,
        qc_report: JSON.parse(it.qc_report_json),
        updated_at: it.updated_at,
      })),
    });
  }

  // 4. Fetch next uncompleted passages
  if (path === '/api/agent/next' && req.method === 'GET') {
    const limit = Math.max(1, Math.min(5, parseInt(url.searchParams.get('limit') || '2', 10) || 2));
    const [{ results: allPassages }, { results: doneRows }] = await Promise.all([
      env.DB.prepare(`SELECT * FROM passages ORDER BY sort_order ASC`).all<PassageRow>(),
      env.DB.prepare(
        `SELECT passage_id FROM agent_submission_items WHERE submission_id = ? AND qc_passed = 1`
      )
        .bind(sub.id)
        .all<{ passage_id: string }>(),
    ]);

    const doneSet = new Set(doneRows.map((r) => r.passage_id));
    const remaining = allPassages.filter((p) => !doneSet.has(p.id));
    const batch = remaining.slice(0, limit).map((p) => ({
      passage_id: p.id,
      series_ja: p.series_ja,
      series_zh: p.series_zh,
      volume_label: p.volume_label,
      line_count: p.line_count,
      char_count_ja: p.char_count_ja,
      context_note: p.context_note,
      glossary: JSON.parse(p.glossary_json) as GlossaryEntry[],
      ja_paragraphs: JSON.parse(p.ja_paragraphs_json) as string[],
    }));

    return jsonResp({
      submission: {
        id: sub.id,
        model_name: sub.model_name,
        reasoning_effort: sub.reasoning_effort,
        status: sub.status,
        submitted_count: sub.submitted_count,
        valid_count: sub.valid_count,
        total_available: allPassages.length,
      },
      remaining_count: remaining.length,
      passages: batch,
    });
  }

  // 5. Fetch single specific passage by ID
  if (path.startsWith('/api/agent/passage/') && req.method === 'GET') {
    const pid = path.replace('/api/agent/passage/', '').trim();
    const p = await env.DB.prepare(`SELECT * FROM passages WHERE id = ?`).bind(pid).first<PassageRow>();
    if (!p) return jsonResp({ error: `未找到题目 ${pid}` }, 404);
    return jsonResp({
      passage_id: p.id,
      series_ja: p.series_ja,
      series_zh: p.series_zh,
      volume_label: p.volume_label,
      line_count: p.line_count,
      char_count_ja: p.char_count_ja,
      context_note: p.context_note,
      glossary: JSON.parse(p.glossary_json) as GlossaryEntry[],
      ja_paragraphs: JSON.parse(p.ja_paragraphs_json) as string[],
    });
  }

  // 6. Submit translated passage(s)
  if (path === '/api/agent/submit' && req.method === 'POST') {
    if (sub.status === 'rejected') {
      return jsonResp({ error: '该提交批次已被驳回，请重新注册新的 submission_token' }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return jsonResp({ error: '无效的 JSON 请求体' }, 400);
    }

    // Support both {"items": [{passage_id, zh_paragraphs}]} and direct {"passage_id", "zh_paragraphs"}
    const rawItems = Array.isArray(body.items)
      ? (body.items as Array<Record<string, unknown>>)
      : body.passage_id
        ? [body]
        : [];

    if (rawItems.length === 0 || rawItems.length > 20) {
      return jsonResp({ error: '每次请提交 1~20 道题目的译文（items 数组）' }, 400);
    }

    const results: Array<Record<string, unknown>> = [];
    const now = new Date().toISOString();

    for (const item of rawItems) {
      const pid = String(item.passage_id ?? '').trim();
      const psg = await env.DB.prepare(`SELECT * FROM passages WHERE id = ?`).bind(pid).first<PassageRow>();
      if (!psg) {
        results.push({ passage_id: pid, ok: false, error: `题号 ${pid} 不存在` });
        continue;
      }

      const jaParagraphs = JSON.parse(psg.ja_paragraphs_json) as string[];
      const glossary = JSON.parse(psg.glossary_json) as GlossaryEntry[];
      const { normalized, report } = runTranslationQC(jaParagraphs, item.zh_paragraphs, glossary);

      const itemId = `${sub.id}::${pid}`;
      await env.DB.prepare(
        `INSERT INTO agent_submission_items
         (id, submission_id, passage_id, zh_paragraphs_json, qc_passed, qc_report_json, approved, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(submission_id, passage_id) DO UPDATE SET
           zh_paragraphs_json = excluded.zh_paragraphs_json,
           qc_passed = excluded.qc_passed,
           qc_report_json = excluded.qc_report_json,
           approved = 0,
           updated_at = excluded.updated_at`
      )
        .bind(itemId, sub.id, pid, JSON.stringify(normalized), report.passed ? 1 : 0, JSON.stringify(report), now, now)
        .run();

      results.push({
        passage_id: pid,
        ok: true,
        qc_passed: report.passed,
        qc_report: report,
      });
    }

    // Recompute counts & automatically mark pending_review once >= 1 valid item exists (unless already approved and adding more -> also pending_review so admin sees new items!)
    const counts = await env.DB.prepare(
      `SELECT COUNT(*) AS total_cnt, SUM(CASE WHEN qc_passed = 1 THEN 1 ELSE 0 END) AS valid_cnt
       FROM agent_submission_items WHERE submission_id = ?`
    )
      .bind(sub.id)
      .first<{ total_cnt: number; valid_cnt: number }>();

    const totalCnt = counts?.total_cnt ?? 0;
    const validCnt = counts?.valid_cnt ?? 0;
    const nextStatus = validCnt > 0 ? 'pending_review' : 'in_progress';

    await env.DB.prepare(
      `UPDATE agent_submissions
       SET submitted_count = ?, valid_count = ?, status = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(totalCnt, validCnt, nextStatus, now, sub.id)
      .run();

    return jsonResp({
      submission_id: sub.id,
      submitted_count: totalCnt,
      valid_count: validCnt,
      status: nextStatus,
      results,
    });
  }

  // 7. Explicitly mark complete / ready for review
  if (path === '/api/agent/complete' && req.method === 'POST') {
    const now = new Date().toISOString();
    const nextStatus = sub.valid_count > 0 ? 'pending_review' : sub.status;
    await env.DB.prepare(`UPDATE agent_submissions SET status = ?, updated_at = ? WHERE id = ?`)
      .bind(nextStatus, now, sub.id)
      .run();

    return jsonResp({
      ok: true,
      submission_id: sub.id,
      model_name: sub.model_name,
      reasoning_effort: sub.reasoning_effort,
      submitted_count: sub.submitted_count,
      valid_count: sub.valid_count,
      status: nextStatus,
      message:
        sub.valid_count > 0
          ? `已进入待审核队列（共提交 ${sub.submitted_count} 题，质检通过 ${sub.valid_count} 题），管理员审核通过后将加入盲测池与排行榜。`
          : '当前尚无通过自动质检的题目，请至少成功提交 1 道质检通过的译文。',
    });
  }

  return jsonResp({ error: '未知的 Agent 接口路径' }, 404);
}
