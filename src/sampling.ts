import type { ParticipantRow, PassageRow } from './types';
import type { HeadToHeadCell } from './rating';

export interface SampledMatch {
  passage: PassageRow;
  leftParticipant: ParticipantRow;
  rightParticipant: ParticipantRow;
  leftParagraphs: string[];
  rightParagraphs: string[];
  filterMode: 'default' | 'custom';
}

function weightedChoice<T>(items: T[], weights: number[]): T {
  let total = 0;
  for (const w of weights) total += Math.max(0, w);
  if (total <= 0) {
    return items[Math.floor(Math.random() * items.length)];
  }
  let r = Math.random() * total;
  for (let i = 0; i < items.length; i++) {
    r -= Math.max(0, weights[i]);
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

interface PairCandidate {
  a: ParticipantRow;
  b: ParticipantRow;
  shared: PassageRow[];
  weight: number;
}

const RECENT_DRAWS = 4;

function pairKey(a: string, b: string): string {
  return JSON.stringify(a < b ? [a, b] : [b, a]);
}

function choosePair(
  candidates: PairCandidate[],
  headToHead: HeadToHeadCell[],
  recent: { left_participant_id: string; right_participant_id: string }[]
): PairCandidate {
  if (candidates.length === 1) return candidates[0];
  const totals = new Map(headToHead.map((cell) => [pairKey(cell.a, cell.b), cell.total]));
  const keys = candidates.map(({ a, b }) => pairKey(a.id, b.id));
  const counts = keys.map((key) => totals.get(key) ?? 0);
  const mean = counts.reduce((sum, n) => sum + n, 0) / counts.length;

  // Include skipped draws in the short cooldown, never in the global vote totals.
  const appearances = new Map<string, number>();
  const recentKeys = recent.map(({ left_participant_id: a, right_participant_id: b }) => {
    for (const id of [a, b]) appearances.set(id, (appearances.get(id) ?? 0) + 1);
    return pairKey(a, b);
  });

  const exposure = (p: ParticipantRow) => p.kind === 'model' ? (appearances.get(p.id) ?? 0) : 0;
  const weights = candidates.map(({ a, b, weight }, i) => {
    // Two prior votes smooth cold starts. Bound the adjustment so older pairs stay in rotation.
    const rarity = Math.max(0.5, Math.min(2, Math.sqrt((mean + 2) / (counts[i] + 2))));
    const last = recentKeys.indexOf(keys[i]);
    const cooldown = last < 0 ? 1 : (last + 1) / (RECENT_DRAWS + 1);
    const variety = 1 / Math.sqrt((1 + exposure(a)) * (1 + exposure(b)));
    return weight * rarity * cooldown * variety;
  });
  return weightedChoice(candidates, weights);
}

function pickBestPassageForPair(
  sharedPassages: PassageRow[],
  idA: string,
  idB: string,
  seenPassagesAllTime: Set<string>,
  seenPassagesSession: Set<string>,
  seenExactPairs: Set<string>
): PassageRow {
  const [p1, p2] = idA < idB ? [idA, idB] : [idB, idA];
  const unseenAll = sharedPassages.filter((psg) => !seenPassagesAllTime.has(psg.id));
  if (unseenAll.length > 0) {
    return unseenAll[Math.floor(Math.random() * unseenAll.length)];
  }
  const unseenSess = sharedPassages.filter((psg) => !seenPassagesSession.has(psg.id));
  if (unseenSess.length > 0) {
    const unseenPair = unseenSess.filter((psg) => !seenExactPairs.has(`${psg.id}::${p1}::${p2}`));
    const pool = unseenPair.length > 0 ? unseenPair : unseenSess;
    return pool[Math.floor(Math.random() * pool.length)];
  }
  const unseenPairAny = sharedPassages.filter((psg) => !seenExactPairs.has(`${psg.id}::${p1}::${p2}`));
  const pool = unseenPairAny.length > 0 ? unseenPairAny : sharedPassages;
  return pool[Math.floor(Math.random() * pool.length)];
}

export async function sampleBlindMatch(
  db: D1Database,
  annotatorId: string,
  sessionId: string,
  selectedIds: string[] | null,
  selectedSeries: string[] | null = null
): Promise<{ match?: SampledMatch; error?: string }> {
  const [
    { results: allParticipants },
    { results: allPassages },
    { results: transPairs },
    { results: seenRows },
    meta,
    { results: recent },
  ] = await Promise.all([
    db.prepare(`SELECT * FROM participants WHERE active = 1`).all<ParticipantRow>(),
    db.prepare(`SELECT * FROM passages ORDER BY sort_order ASC`).all<PassageRow>(),
    db.prepare(`SELECT passage_id, participant_id FROM translations`).all<{ passage_id: string; participant_id: string }>(),
    db
      .prepare(
        `SELECT passage_id, left_participant_id, right_participant_id, session_id
         FROM match_assignments
         WHERE annotator_id = ? AND status IN ('voted', 'skipped')`
      )
      .bind(annotatorId)
      .all<{
        passage_id: string;
        left_participant_id: string;
        right_participant_id: string;
        session_id: string;
      }>(),
    // Ratings already aggregate completed votes in both orientations after each vote.
    db.prepare(`SELECT value_json FROM system_kv WHERE key = 'leaderboard_meta'`).first<{ value_json: string }>(),
    db.prepare(
      `SELECT left_participant_id, right_participant_id FROM match_assignments
       WHERE session_id = ? AND annotator_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?`
    ).bind(sessionId, annotatorId, RECENT_DRAWS).all<{ left_participant_id: string; right_participant_id: string }>(),
  ]);

  const activeById = new Map<string, ParticipantRow>();
  for (const p of allParticipants) activeById.set(p.id, p);

  const passageAvail = new Map<string, Set<string>>();
  for (const tp of transPairs) {
    if (!activeById.has(tp.participant_id)) continue;
    let s = passageAvail.get(tp.passage_id);
    if (!s) {
      s = new Set();
      passageAvail.set(tp.passage_id, s);
    }
    s.add(tp.participant_id);
  }

  const seenPassagesSession = new Set<string>();
  const seenPassagesAllTime = new Set<string>();
  const seenExactPairs = new Set<string>();

  for (const r of seenRows) {
    seenPassagesAllTime.add(r.passage_id);
    if (r.session_id === sessionId) seenPassagesSession.add(r.passage_id);
    const [a, b] =
      r.left_participant_id < r.right_participant_id
        ? [r.left_participant_id, r.right_participant_id]
        : [r.right_participant_id, r.left_participant_id];
    seenExactPairs.add(`${r.passage_id}::${a}::${b}`);
  }

  const isCustomParticipants = Array.isArray(selectedIds) && selectedIds.length > 0;
  const cleanSeries = Array.isArray(selectedSeries)
    ? Array.from(new Set(selectedSeries.map((s) => String(s).trim()).filter(Boolean)))
    : [];
  const isCustomBooks = cleanSeries.length > 0;
  const selectedSeriesSet = new Set(cleanSeries);

  const eligiblePassages = isCustomBooks
    ? allPassages.filter((psg) => selectedSeriesSet.has(psg.series_ja))
    : allPassages;

  if (isCustomBooks && eligiblePassages.length === 0) {
    return { error: '所选书籍在当前题库中暂无可用段落，请重新选择书籍。' };
  }

  const isCustom = isCustomParticipants || isCustomBooks;
  const candidates: PairCandidate[] = [];

  if (isCustomParticipants) {
    const allowedList = Array.from(new Set(selectedIds!.filter((id) => activeById.has(id)))).map(
      (id) => activeById.get(id)!
    );
    if (allowedList.length < 2) {
      return { error: '请至少勾选 2 个有效的模型或译者后再开始盲测。' };
    }

    // Build all valid participant pairs among selected participants that share >= 1 passage
    for (let i = 0; i < allowedList.length; i++) {
      for (let j = i + 1; j < allowedList.length; j++) {
        const c1 = allowedList[i];
        const c2 = allowedList[j];
        const shared: PassageRow[] = [];
        for (const psg of eligiblePassages) {
          const av = passageAvail.get(psg.id);
          if (av && av.has(c1.id) && av.has(c2.id)) {
            shared.push(psg);
          }
        }
        if (shared.length > 0) {
          const hasUnseenSess = shared.some((psg) => !seenPassagesSession.has(psg.id));
          const isTwPair = c1.kind !== c2.kind;
          // Balance pair selection so 50-passage models aren't drowned out by 200-passage models unless exhausted
          const w = (hasUnseenSess ? 1.0 : 0.2) * (isTwPair ? 1.25 : 1.0);
          candidates.push({ a: c1, b: c2, shared, weight: w });
        }
      }
    }

    if (candidates.length === 0) {
      const onlyTw = allowedList.every((p) => p.kind === 'tw_translator');
      if (onlyTw) {
        return {
          error:
            '同一轻小说段落仅有一版台版官翻，无法在多位台版译者之间进行同题直接对比；请至少同时勾选 1 个 AI 模型。',
        };
      }
      if (isCustomBooks) {
        return {
          error:
            '当前所选「书籍」与「模型 / 台版译者」组合没有共同覆盖的题目（例如所选作品并非由已勾选的台版译者翻译），请放宽书籍或译者筛选。',
        };
      }
      return { error: '当前勾选的组合暂无共同覆盖的题目，请增加勾选的模型或译者。' };
    }
  } else {
    // DEFAULT SMART MODE (optionally restricted to user-selected books):
    // 50% 'tw_vs_ai', 50% 'ai_vs_ai'
    // Exclude opt-in-only models (e.g. local small models with in_default_pool = 0)
    const wantTwVsAi = Math.random() < 0.5;
    const allModels = allParticipants.filter(
      (p) => p.kind === 'model' && (p.in_default_pool ?? 1) !== 0
    );

    if (wantTwVsAi) {
      // Group passages by official tw_participant_id (exclude opt-in-only or fan translators from default TW pool)
      const twPassagesMap = new Map<string, PassageRow[]>();
      for (const psg of eligiblePassages) {
        const twPart = activeById.get(psg.tw_participant_id);
        if (!twPart || twPart.model_tier === 'fan' || (twPart.in_default_pool ?? 1) === 0) continue;
        const av = passageAvail.get(psg.id);
        if (!av || !av.has(psg.tw_participant_id)) continue;
        const hasAnyModel = allModels.some((m) => av.has(m.id));
        if (!hasAnyModel) continue;
        let arr = twPassagesMap.get(psg.tw_participant_id);
        if (!arr) {
          arr = [];
          twPassagesMap.set(psg.tw_participant_id, arr);
        }
        arr.push(psg);
      }

      const twCandidates = Array.from(twPassagesMap.keys()).map((id) => activeById.get(id)!);
      if (twCandidates.length > 0) {
        const twWeights = twCandidates.map((tw) => {
          const psgs = twPassagesMap.get(tw.id)!;
          const hasFreshSess = psgs.some((psg) => !seenPassagesSession.has(psg.id));
          return Math.max(0.001, tw.dynamic_weight) * (hasFreshSess ? 1.0 : 0.25);
        });
        const chosenTw = weightedChoice(twCandidates, twWeights);
        const twPsgs = twPassagesMap.get(chosenTw.id)!;

        // Participant-first model selection among models sharing >= 1 passage with chosenTw
        for (const m of allModels) {
          const shared = twPsgs.filter((psg) => passageAvail.get(psg.id)?.has(m.id));
          if (shared.length > 0) {
            const hasFresh = shared.some((psg) => !seenPassagesSession.has(psg.id));
            const explore = 1.0 / Math.sqrt(1 + m.matches_count * 0.06);
            candidates.push({ a: chosenTw, b: m, shared, weight: (hasFresh ? 1.0 : 0.25) * explore });
          }
        }
      }
    }

    // 50% AI vs AI (participant-pair-first so 50-passage models & 200-passage models both get balanced play!)
    if (candidates.length === 0) {
      for (let i = 0; i < allModels.length; i++) {
        for (let j = i + 1; j < allModels.length; j++) {
          const m1 = allModels[i];
          const m2 = allModels[j];
          const shared: PassageRow[] = [];
          for (const psg of eligiblePassages) {
            const av = passageAvail.get(psg.id);
            if (av && av.has(m1.id) && av.has(m2.id)) {
              shared.push(psg);
            }
          }
          if (shared.length > 0) {
            const hasFresh = shared.some((psg) => !seenPassagesSession.has(psg.id));
            // Slight log bonus for larger shared pool without starving 50-passage pairs
            const poolFactor = 1.0 + 0.15 * Math.log2(Math.max(1, shared.length / 50));
            candidates.push({ a: m1, b: m2, shared, weight: (hasFresh ? 1.0 : 0.2) * poolFactor });
          }
        }
      }

      if (candidates.length === 0) {
        return { error: '所选范围内暂无足够模型译文可供抽取。' };
      }
    }
  }

  const history = meta ? JSON.parse(meta.value_json).headToHead : undefined;
  const { a, b, shared } = choosePair(candidates, Array.isArray(history) ? history : [], recent);
  const chosenPassage = pickBestPassageForPair(
    shared, a.id, b.id, seenPassagesAllTime, seenPassagesSession, seenExactPairs
  );
  // Randomize Left vs Right 50/50 to prevent position bias
  const [leftP, rightP] = Math.random() < 0.5 ? [a, b] : [b, a];

  const { results: trRows } = await db
    .prepare(
      `SELECT participant_id, zh_paragraphs_json FROM translations
       WHERE passage_id = ? AND participant_id IN (?, ?)`
    )
    .bind(chosenPassage.id, leftP.id, rightP.id)
    .all<{ participant_id: string; zh_paragraphs_json: string }>();

  const trMap = new Map<string, string[]>();
  for (const r of trRows) {
    trMap.set(r.participant_id, JSON.parse(r.zh_paragraphs_json));
  }

  const leftParagraphs = trMap.get(leftP.id);
  const rightParagraphs = trMap.get(rightP.id);
  if (!leftParagraphs || !rightParagraphs) {
    return { error: '读取候选译文失败，请重试。' };
  }

  return {
    match: {
      passage: chosenPassage,
      leftParticipant: leftP,
      rightParticipant: rightP,
      leftParagraphs,
      rightParagraphs,
      filterMode: isCustom ? 'custom' : 'default',
    },
  };
}
