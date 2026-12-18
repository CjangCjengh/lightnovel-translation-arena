import { Env } from './types';
import { randomToken, sha256Hex } from './agent_api';

type JsonRespFn = (data: unknown, status?: number) => Response;

const MIN_SIDE_CHARS = 2000;
const MAX_SIDE_CHARS = 450000;
const CHUNK_CHAR_SIZE = 100000;

function normalizeNovelText(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\0/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

function countRegex(str: string, re: RegExp): number {
  const m = str.match(re);
  return m ? m.length : 0;
}

export function validateContributionTexts(
  rawJa: string,
  rawZh: string
):
  | {
      ok: true;
      jaClean: string;
      zhClean: string;
      jaCharCount: number;
      zhCharCount: number;
      jaLineCount: number;
      zhLineCount: number;
    }
  | { ok: false; error: string } {
  const jaClean = normalizeNovelText(rawJa);
  const zhClean = normalizeNovelText(rawZh);

  const jaNoWs = jaClean.replace(/\s+/g, '');
  const zhNoWs = zhClean.replace(/\s+/g, '');
  const jaCharCount = jaNoWs.length;
  const zhCharCount = zhNoWs.length;

  if (jaCharCount < MIN_SIDE_CHARS || zhCharCount < MIN_SIDE_CHARS) {
    return {
      ok: false,
      error: `单边有效正文需不少于 ${MIN_SIDE_CHARS.toLocaleString()} 字（当前原文 ${jaCharCount.toLocaleString()} 字 / 译文 ${zhCharCount.toLocaleString()} 字），请上传完整单章或单卷`,
    };
  }

  if (jaCharCount > MAX_SIDE_CHARS || zhCharCount > MAX_SIDE_CHARS) {
    return {
      ok: false,
      error: `单边有效正文超过 ${MAX_SIDE_CHARS.toLocaleString()} 字上限（每次请仅上传单卷）`,
    };
  }

  const jaKana = countRegex(jaNoWs, /[\u3040-\u309f\u30a0-\u30ff]/g);
  if (jaKana / jaCharCount < 0.08) {
    return {
      ok: false,
      error: '日文原文中未检测到足够假名，请确认文件未传反且无编码乱码',
    };
  }

  const zhCjk = countRegex(zhNoWs, /[\u4e00-\u9fff]/g);
  const zhKana = countRegex(zhNoWs, /[\u3040-\u309f\u30a0-\u30ff]/g);
  if (zhCjk / zhCharCount < 0.3) {
    return {
      ok: false,
      error: '中文译文中汉字占比过低，请检查文件内容或编码',
    };
  }
  if (zhKana / zhCharCount > 0.05) {
    return {
      ok: false,
      error: '中文译文中残留过多日文假名，请确认未将原文误传至译文栏',
    };
  }

  const ratio = zhCharCount / jaCharCount;
  if (ratio < 0.3 || ratio > 1.85) {
    return {
      ok: false,
      error: `译文与原文字数比例异常（原文 ${jaCharCount.toLocaleString()} 字 / 译文 ${zhCharCount.toLocaleString()} 字），请确认两边对应同一书卷或章节范围`,
    };
  }

  const jaLineCount = jaClean.split('\n').filter((l) => l.trim().length > 0).length;
  const zhLineCount = zhClean.split('\n').filter((l) => l.trim().length > 0).length;

  return {
    ok: true,
    jaClean,
    zhClean,
    jaCharCount,
    zhCharCount,
    jaLineCount,
    zhLineCount,
  };
}

function normalizeOptionalUrl(raw: string): { url: string | null } | { error: string } {
  let s = (raw || '').trim();
  if (!s) return { url: null };
  if (!/^https?:\/\//i.test(s)) {
    s = `https://${s}`;
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { error: '来源链接格式无效' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { error: '来源链接协议无效' };
  }
  const full = u.toString();
  if (full.length > 300) {
    return { error: '来源链接长度超出限制' };
  }
  return { url: full };
}

function splitIntoChunks(text: string, chunkSize = CHUNK_CHAR_SIZE): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks;
}

export async function handlePublicContributeRoutes(
  req: Request,
  env: Env,
  path: string,
  url: URL,
  jsonResp: JsonRespFn
): Promise<Response | null> {
  if (path === '/api/contribute/submit' && req.method === 'POST') {
    const contentLen = Number(req.headers.get('content-length') || '0');
    if (contentLen > 6 * 1024 * 1024) {
      return jsonResp({ error: '请求体积过大，每次请仅上传单卷纯文本' }, 413);
    }

    const body = (await req.json()) as Record<string, unknown>;
    const nickname = String(body.translator_nickname ?? '').trim().slice(0, 40);
    const seriesJa = String(body.series_ja ?? '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[《『「【]+|[》』」】]+$/g, '')
      .trim();
    const titleZh = String(body.title_zh ?? '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[《『「【]+|[》』」】]+$/g, '')
      .trim()
      .slice(0, 120);
    const scopeNote = body.scope_note ? String(body.scope_note).trim().slice(0, 500) : null;
    const jaFilename = String(body.ja_filename ?? 'ja.txt').trim().slice(0, 160) || 'ja.txt';
    const zhFilename = String(body.zh_filename ?? 'zh.txt').trim().slice(0, 160) || 'zh.txt';
    const humanConfirmed = body.human_confirmed === true;

    if (!nickname) {
      return jsonResp({ error: '请填写译者署名（昵称）' }, 400);
    }
    if (seriesJa.length < 2 || seriesJa.length > 120) {
      return jsonResp({ error: '请填写有效的日文书名（2–120 字）' }, 400);
    }
    if (!humanConfirmed) {
      return jsonResp({ error: '请勾选确认译文为本人人工翻译' }, 400);
    }

    const parsedUrl = normalizeOptionalUrl(String(body.bookwalker_url ?? ''));
    if ('error' in parsedUrl) {
      return jsonResp({ error: parsedUrl.error }, 400);
    }

    const rawJa = typeof body.ja_text === 'string' ? body.ja_text : '';
    const rawZh = typeof body.zh_text === 'string' ? body.zh_text : '';
    const checked = validateContributionTexts(rawJa, rawZh);
    if (!checked.ok) {
      return jsonResp({ error: checked.error }, 400);
    }

    const pendingRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM book_contributions WHERE status = 'pending_review' AND text_purged = 0`
    ).first<{ cnt: number }>();
    if ((pendingRow?.cnt ?? 0) >= 60) {
      return jsonResp({ error: '当前待审新书队列已满，请稍后再试' }, 429);
    }

    const id = crypto.randomUUID();
    const receiptToken = randomToken('lna_contrib_');
    const tokenHash = await sha256Hex(receiptToken);
    const tokenPreview = `${receiptToken.slice(0, 18)}...`;
    const now = new Date().toISOString();

    const jaChunks = splitIntoChunks(checked.jaClean);
    const zhChunks = splitIntoChunks(checked.zhClean);

    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO book_contributions
         (id, token_hash, token_preview, translator_nickname, series_ja, title_zh, bookwalker_url, scope_note,
          ja_filename, zh_filename, ja_char_count, zh_char_count, ja_line_count, zh_line_count,
          preview_ja, preview_zh, text_purged, status, admin_note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending_review', NULL, ?, ?)`
      ).bind(
        id,
        tokenHash,
        tokenPreview,
        nickname,
        seriesJa,
        titleZh,
        parsedUrl.url,
        scopeNote,
        jaFilename,
        zhFilename,
        checked.jaCharCount,
        checked.zhCharCount,
        checked.jaLineCount,
        checked.zhLineCount,
        checked.jaClean.slice(0, 1500),
        checked.zhClean.slice(0, 1500),
        now,
        now
      ),
    ];

    jaChunks.forEach((chunk, idx) => {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO book_contribution_chunks (contribution_id, side, seq, content) VALUES (?, 'ja', ?, ?)`
        ).bind(id, idx, chunk)
      );
    });
    zhChunks.forEach((chunk, idx) => {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO book_contribution_chunks (contribution_id, side, seq, content) VALUES (?, 'zh', ?, ?)`
        ).bind(id, idx, chunk)
      );
    });

    await env.DB.batch(stmts);

    return jsonResp({
      ok: true,
      contribution_id: id,
      receipt_token: receiptToken,
      ja_char_count: checked.jaCharCount,
      zh_char_count: checked.zhCharCount,
      ja_line_count: checked.jaLineCount,
      zh_line_count: checked.zhLineCount,
    });
  }

  if (path === '/api/contribute/status' && req.method === 'GET') {
    const token = (url.searchParams.get('token') || '').trim();
    if (!token) {
      return jsonResp({ error: '请输入 lna_contrib_ 开头的回执凭证' }, 400);
    }
    const tokenHash = await sha256Hex(token);
    const row = await env.DB.prepare(
      `SELECT id, translator_nickname, series_ja, title_zh, bookwalker_url, scope_note,
              ja_char_count, zh_char_count, ja_line_count, zh_line_count,
              status, admin_note, created_at, updated_at
       FROM book_contributions
       WHERE token_hash = ?`
    )
      .bind(tokenHash)
      .first();

    if (!row) {
      return jsonResp({ error: '未找到对应的投递记录，请检查回执凭证是否完整' }, 404);
    }

    return jsonResp(row);
  }

  return null;
}

function sliceWindowAround(text: string, ratio: number, maxLen = 1100): string {
  if (text.length <= maxLen) return text;
  const rawStart = Math.max(0, Math.min(text.length - maxLen, Math.floor(text.length * ratio)));
  const nl = text.indexOf('\n', rawStart);
  const start = nl >= 0 && nl - rawStart < 200 ? nl + 1 : rawStart;
  return text.slice(start, start + maxLen).trim();
}

export async function handleAdminContributeRoutes(
  req: Request,
  env: Env,
  path: string,
  url: URL,
  jsonResp: JsonRespFn
): Promise<Response | null> {
  if (path.startsWith('/api/admin/contribution/') && req.method === 'GET') {
    const rest = path.replace('/api/admin/contribution/', '').trim();
    if (rest.endsWith('/text')) {
      const id = rest.slice(0, -'/text'.length).trim();
      const side = (url.searchParams.get('side') || '').trim();
      if (!id || (side !== 'ja' && side !== 'zh')) {
        return jsonResp({ error: '参数无效' }, 400);
      }
      const meta = await env.DB.prepare(
        `SELECT id, series_ja, title_zh, translator_nickname, ja_filename, zh_filename, text_purged
         FROM book_contributions WHERE id = ?`
      )
        .bind(id)
        .first<{
          id: string;
          series_ja: string;
          title_zh: string;
          translator_nickname: string;
          ja_filename: string;
          zh_filename: string;
          text_purged: number;
        }>();
      if (!meta) {
        return jsonResp({ error: '未找到该投递记录' }, 404);
      }
      if (meta.text_purged === 1) {
        return jsonResp({ error: '该记录的正文大文本已被清理' }, 410);
      }
      const { results: chunks } = await env.DB.prepare(
        `SELECT content FROM book_contribution_chunks WHERE contribution_id = ? AND side = ? ORDER BY seq ASC`
      )
        .bind(id, side)
        .all<{ content: string }>();
      const fullText = chunks.map((c) => c.content).join('');
      const safeTitle = (meta.title_zh || meta.series_ja).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 50);
      const exportName = `${safeTitle}_${meta.translator_nickname}_${side}.txt`;
      return jsonResp({
        ok: true,
        id,
        side,
        filename: exportName,
        text: fullText,
      });
    }

    const id = rest;
    const meta = await env.DB.prepare(`SELECT * FROM book_contributions WHERE id = ?`).bind(id).first<{
      id: string;
      translator_nickname: string;
      series_ja: string;
      title_zh: string;
      bookwalker_url: string | null;
      scope_note: string | null;
      ja_filename: string;
      zh_filename: string;
      ja_char_count: number;
      zh_char_count: number;
      ja_line_count: number;
      zh_line_count: number;
      preview_ja: string;
      preview_zh: string;
      text_purged: number;
      status: string;
      admin_note: string | null;
      created_at: string;
      updated_at: string;
    }>();
    if (!meta) {
      return jsonResp({ error: '未找到该投递记录' }, 404);
    }

    let samples: Array<{ label: string; ja: string; zh: string }> = [
      { label: '开头片段', ja: meta.preview_ja, zh: meta.preview_zh },
    ];

    if (meta.text_purged === 0) {
      const [{ results: jaChunks }, { results: zhChunks }] = await Promise.all([
        env.DB.prepare(
          `SELECT content FROM book_contribution_chunks WHERE contribution_id = ? AND side = 'ja' ORDER BY seq ASC`
        )
          .bind(id)
          .all<{ content: string }>(),
        env.DB.prepare(
          `SELECT content FROM book_contribution_chunks WHERE contribution_id = ? AND side = 'zh' ORDER BY seq ASC`
        )
          .bind(id)
          .all<{ content: string }>(),
      ]);
      const jaFull = jaChunks.map((c) => c.content).join('');
      const zhFull = zhChunks.map((c) => c.content).join('');
      if (jaFull.length > 2600 && zhFull.length > 2600) {
        samples = [
          { label: '开头片段 (0%)', ja: sliceWindowAround(jaFull, 0, 1100), zh: sliceWindowAround(zhFull, 0, 1100) },
          { label: '中段抽查 (50%)', ja: sliceWindowAround(jaFull, 0.48, 1100), zh: sliceWindowAround(zhFull, 0.48, 1100) },
          { label: '后段抽查 (85%)', ja: sliceWindowAround(jaFull, 0.82, 1100), zh: sliceWindowAround(zhFull, 0.82, 1100) },
        ];
      }
    }

    return jsonResp({
      contribution: meta,
      samples,
    });
  }

  if (path === '/api/admin/contribution/update' && req.method === 'POST') {
    const body = (await req.json()) as Record<string, unknown>;
    const id = String(body.id ?? '').trim();
    const action = String(body.action ?? '').trim(); // 'accept' | 'reject' | 'pending' | 'purge_text' | 'delete'
    const hasNote = Object.prototype.hasOwnProperty.call(body, 'admin_note');
    const adminNote = body.admin_note ? String(body.admin_note).trim().slice(0, 400) : null;

    if (!id) {
      return jsonResp({ error: '缺少记录 ID' }, 400);
    }
    const existing = await env.DB.prepare(`SELECT id, admin_note FROM book_contributions WHERE id = ?`)
      .bind(id)
      .first<{ id: string; admin_note: string | null }>();
    if (!existing) {
      return jsonResp({ error: '未找到该投递记录' }, 404);
    }

    const now = new Date().toISOString();
    const nextNote = hasNote ? adminNote : existing.admin_note;

    if (action === 'delete') {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM book_contribution_chunks WHERE contribution_id = ?`).bind(id),
        env.DB.prepare(`DELETE FROM book_contributions WHERE id = ?`).bind(id),
      ]);
      return jsonResp({ ok: true, id, deleted: true });
    }

    if (action === 'purge_text') {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM book_contribution_chunks WHERE contribution_id = ?`).bind(id),
        env.DB.prepare(`UPDATE book_contributions SET text_purged = 1, admin_note = ?, updated_at = ? WHERE id = ?`).bind(
          nextNote,
          now,
          id
        ),
      ]);
      return jsonResp({ ok: true, id, text_purged: true });
    }

    const statusMap: Record<string, string> = {
      accept: 'accepted',
      reject: 'rejected',
      pending: 'pending_review',
    };
    const nextStatus = statusMap[action];
    if (!nextStatus) {
      return jsonResp({ error: '未知操作类型' }, 400);
    }

    await env.DB.prepare(`UPDATE book_contributions SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?`)
      .bind(nextStatus, nextNote, now, id)
      .run();

    return jsonResp({ ok: true, id, status: nextStatus });
  }

  return null;
}
