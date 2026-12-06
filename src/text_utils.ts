import { GlossaryEntry, QCReport } from './types';

// Strictly Traditional-only characters (every char here has a distinct Simplified counterpart)
const TRADITIONAL_CHARS_RE =
  /[這們說對開關會時間樣東車長門見貝頁風飛馬魚鳥麗麼發裡為與無從頭實點體書學國話語電氣機聲聽覺親愛業動務經現題問應處變將種總給結統線網級紀約紅紙練組終絡維緒續繪繼響顯類顧願顏顆額養驗驚髮鬥鬧鮮鳴鳳麥麵黃黨齊齒龍龜]/g;

// Hiragana & standard Katakana (excluding middle dot ・/ー which can be punctuation/chōonpu)
const JAPANESE_KANA_RE = /[\u3041-\u3096\u30A1-\u30FA]/g;

/**
 * Convert curly Chinese quotes (“...” / ‘...’) into corner quotes (「...」 / 『...』)
 * and normalize interpuncts, dashes, and ellipses so Taiwan simplified and AI translations
 * share identical typographic conventions in blind tests.
 */
export function normalizeToCornerQuotes(text: string): string {
  let s = text.replace(/\r\n/g, '\n').trim();

  // Normalize interpuncts (・, ‧, •) -> ·
  s = s.replace(/[・‧•]/g, '·');

  // Normalize dashes (──, ―, — when paired or standalone) -> ——
  s = s.replace(/[─―]{2,}/g, '——');
  s = s.replace(/(?<!—)—(?!—)/g, '——');

  // Normalize ellipses (… single or 3+ dots)
  s = s.replace(/\.{3,}|。{3,}/g, '……');
  s = s.replace(/(?<!…)…(?!…)/g, '……');

  // Convert paired curly double quotes “...” -> 「...」
  s = s.replace(/“([^”]*)”/g, '「$1」');
  // Convert paired curly single quotes ‘...’ -> 『...』
  s = s.replace(/‘([^’]*)’/g, '『$1』');

  // Handle any stray unpaired curly quotes by alternating state
  if (/[“”]/.test(s)) {
    let open = true;
    s = s.replace(/[“”]/g, () => {
      const ch = open ? '「' : '」';
      open = !open;
      return ch;
    });
  }
  if (/[‘’]/.test(s)) {
    let open = true;
    s = s.replace(/[‘’]/g, () => {
      const ch = open ? '『' : '』';
      open = !open;
      return ch;
    });
  }

  // Handle straight ASCII double quotes if used around Chinese text
  if (/"/.test(s)) {
    let open = true;
    s = s.replace(/"/g, () => {
      const ch = open ? '「' : '」';
      open = !open;
      return ch;
    });
  }

  // Normalize fullwidth spaces at start of paragraph (strip leading indent spaces)
  s = s.replace(/^[\s\u3000]+/, '');
  return s;
}

export function normalizeParagraphs(paragraphs: string[]): string[] {
  return paragraphs.map((p) => normalizeToCornerQuotes(String(p ?? '')));
}

export function runTranslationQC(
  jaParagraphs: string[],
  zhParagraphsRaw: unknown,
  glossary: GlossaryEntry[]
): { normalized: string[]; report: QCReport } {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!Array.isArray(zhParagraphsRaw)) {
    return {
      normalized: [],
      report: {
        passed: false,
        errors: ['提交译文必须是字符串数组（与日文原段一一对应）'],
        warnings: [],
        lineCountExpected: jaParagraphs.length,
        lineCountActual: 0,
        kanaCount: 0,
        tradCharCount: 0,
        glossaryChecked: 0,
        glossaryMatched: 0,
        glossaryMissed: [],
      },
    };
  }

  const normalized = normalizeParagraphs(zhParagraphsRaw.map((x) => String(x ?? '')));

  if (normalized.length !== jaParagraphs.length) {
    errors.push(`段落数量不匹配：原文共 ${jaParagraphs.length} 段，提交了 ${normalized.length} 段`);
  }

  let emptyLines = 0;
  let badRatioLines = 0;
  const maxCheck = Math.min(jaParagraphs.length, normalized.length);
  for (let i = 0; i < maxCheck; i++) {
    const ja = jaParagraphs[i];
    const zh = normalized[i];
    if (!zh) {
      emptyLines++;
      continue;
    }
    if (ja.length >= 16) {
      const ratio = zh.length / ja.length;
      if (ratio < 0.2 || ratio > 2.6) {
        badRatioLines++;
      }
    }
  }
  if (emptyLines > 0) {
    errors.push(`存在 ${emptyLines} 个空段落`);
  }
  if (badRatioLines > 0) {
    warnings.push(`有 ${badRatioLines} 段译文与原文长度比例异常（可能存在漏译或串行）`);
  }

  const fullZh = normalized.join('\n');
  const fullJa = jaParagraphs.join('\n');

  const kanaMatches = fullZh.match(JAPANESE_KANA_RE) || [];
  if (kanaMatches.length > 2) {
    errors.push(`译文中检测到未翻译的日文假名（共 ${kanaMatches.length} 个字符）`);
  } else if (kanaMatches.length > 0) {
    warnings.push(`译文中含有少量日文假名：${kanaMatches.join('')}`);
  }

  // Exclude characters that legitimately appear inside glossary target terms
  let textWithoutGlossary = fullZh;
  for (const g of glossary) {
    if (g.zh) {
      textWithoutGlossary = textWithoutGlossary.split(g.zh).join('');
    }
  }
  const tradMatches = textWithoutGlossary.match(TRADITIONAL_CHARS_RE) || [];
  if (tradMatches.length > 4) {
    errors.push(`检测到较多繁体字残留（${tradMatches.length} 处，如：${Array.from(new Set(tradMatches)).slice(0, 8).join('')}），请使用简体中文`);
  } else if (tradMatches.length > 0) {
    warnings.push(`可能含有少量繁体字：${Array.from(new Set(tradMatches)).slice(0, 6).join('')}`);
  }

  let glossaryChecked = 0;
  let glossaryMatched = 0;
  const glossaryMissed: string[] = [];

  for (const g of glossary) {
    if (!g.ja || !g.zh) continue;
    if (fullJa.includes(g.ja)) {
      glossaryChecked++;
      const normalizedTerm = normalizeToCornerQuotes(g.zh);
      if (fullZh.includes(normalizedTerm) || fullZh.includes(g.zh)) {
        glossaryMatched++;
      } else {
        glossaryMissed.push(`${g.ja} → ${normalizedTerm}`);
      }
    }
  }

  if (glossaryMissed.length > 0) {
    warnings.push(`部分指定专有名词未完全匹配：${glossaryMissed.slice(0, 5).join('；')}`);
  }

  return {
    normalized,
    report: {
      passed: errors.length === 0,
      errors,
      warnings,
      lineCountExpected: jaParagraphs.length,
      lineCountActual: normalized.length,
      kanaCount: kanaMatches.length,
      tradCharCount: tradMatches.length,
      glossaryChecked,
      glossaryMatched,
      glossaryMissed,
    },
  };
}
