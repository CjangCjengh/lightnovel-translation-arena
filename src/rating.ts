import { ParticipantRow } from './types';

export interface VoteRecordForRating {
  left_participant_id: string;
  right_participant_id: string;
  outcome: 'left' | 'right' | 'tie';
}

export interface HeadToHeadCell {
  a: string;
  b: string;
  winsA: number;
  winsB: number;
  ties: number;
  total: number;
}

export interface CategorySummary {
  key: string;
  label: string;
  elo: number;
  ciLow: number;
  ciHigh: number;
  matches: number;
  wins: number;
  losses: number;
  ties: number;
  winRate: number;
  unrated?: boolean;
  hint?: string;
}

export function getParticipantTier(p: ParticipantRow): 'tw' | 'flagship' | 'local' | 'community' {
  if (p.kind === 'tw_translator') return 'tw';
  if (p.model_tier === 'local' || p.model_tier === 'community' || p.model_tier === 'flagship') {
    return p.model_tier;
  }
  return p.source === 'community' ? 'community' : 'flagship';
}

export interface RatingComputationResult {
  participants: Array<{
    id: string;
    elo_rating: number;
    elo_ci_low: number;
    elo_ci_high: number;
    matches_count: number;
    wins_count: number;
    losses_count: number;
    ties_count: number;
    dynamic_weight: number;
  }>;
  tieNu: number;
  categorySummaries: CategorySummary[];
  headToHead: HeadToHeadCell[];
  totalVotes: number;
}

const ELO_SCALE = 400.0 / Math.LN10; // ~173.71779

interface IndexedMatch {
  i: number;
  j: number;
  y: number; // 1.0 = left win, 0.5 = tie, 0.0 = right win
  isTie: boolean;
  weight: number;
}

function solveDavidsonBT(
  n: number,
  matches: IndexedMatch[],
  anchorIndices: number[],
  priorLambda = 0.85,
  maxIter = 80
): { theta: Float64Array; hessDiag: Float64Array; nu: number } {
  const theta = new Float64Array(n);
  const grad = new Float64Array(n);
  const hessDiag = new Float64Array(n);
  let eta = Math.log(0.55); // nu = exp(eta)

  if (matches.length === 0 || n === 0) {
    for (let k = 0; k < n; k++) hessDiag[k] = priorLambda;
    return { theta, hessDiag, nu: Math.exp(eta) };
  }

  for (let iter = 0; iter < maxIter; iter++) {
    grad.fill(0);
    hessDiag.fill(priorLambda);
    for (let k = 0; k < n; k++) {
      grad[k] = -priorLambda * theta[k];
    }

    const nu = Math.exp(eta);
    let etaGrad = -0.5 * (eta - Math.log(0.55)); // mild prior on tie parameter
    let etaHess = 0.5;

    for (let m = 0; m < matches.length; m++) {
      const { i, j, y, isTie, weight } = matches[m];
      if (weight <= 0) continue;
      const delta = Math.max(-16, Math.min(16, theta[i] - theta[j]));
      const ep = Math.exp(0.5 * delta);
      const em = 1.0 / ep;
      const denom = ep + em + nu;

      const expected = (ep + 0.5 * nu) / denom;
      const diff = (y - expected) * weight;
      grad[i] += diff;
      grad[j] -= diff;

      // Exact derivative d(expected)/d(delta)
      const dExpected = ((0.5 * ep * (em + nu) + 0.5 * em * (ep + 0.5 * nu) - 0.25 * nu * ep) / (denom * denom));
      const curv = Math.max(0.02, Math.abs((1.0 + 0.25 * nu * (ep + em)) / (denom * denom))) * weight;
      hessDiag[i] += curv;
      hessDiag[j] += curv;
      void dExpected;

      const pTie = nu / denom;
      etaGrad += ((isTie ? 1.0 : 0.0) - pTie) * weight;
      etaHess += pTie * (1.0 - pTie) * weight;
    }

    let maxStep = 0;
    for (let k = 0; k < n; k++) {
      const step = Math.max(-1.0, Math.min(1.0, grad[k] / hessDiag[k]));
      theta[k] += step;
      if (Math.abs(step) > maxStep) maxStep = Math.abs(step);
    }

    // Re-center anchor group mean to 0
    const anchors = anchorIndices.length > 0 ? anchorIndices : Array.from({ length: n }, (_, idx) => idx);
    let sumAnchor = 0;
    for (const idx of anchors) sumAnchor += theta[idx];
    const meanAnchor = sumAnchor / anchors.length;
    for (let k = 0; k < n; k++) theta[k] -= meanAnchor;

    const etaStep = Math.max(-0.4, Math.min(0.4, etaGrad / Math.max(1.0, etaHess)));
    eta = Math.max(Math.log(0.12), Math.min(Math.log(2.5), eta + etaStep));

    if (maxStep < 1e-6 && Math.abs(etaStep) < 1e-5) break;
  }

  return { theta, hessDiag, nu: Math.exp(eta) };
}

// Deterministic fast PRNG for reproducible bootstrap CIs
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function samplePoissonOne(rng: () => number): number {
  // L = exp(-1)
  const L = 0.36787944117144233;
  let k = 0;
  let p = 1.0;
  do {
    k++;
    p *= rng();
  } while (p > L);
  return k - 1;
}

export function computeArenaRatings(
  participants: ParticipantRow[],
  votes: VoteRecordForRating[]
): RatingComputationResult {
  const n = participants.length;
  const idToIdx = new Map<string, number>();
  participants.forEach((p, idx) => idToIdx.set(p.id, idx));

  const wins = new Int32Array(n);
  const losses = new Int32Array(n);
  const ties = new Int32Array(n);
  const totals = new Int32Array(n);

  const pairMap = new Map<string, HeadToHeadCell>();
  const indexedMatches: IndexedMatch[] = [];

  for (const v of votes) {
    const i = idToIdx.get(v.left_participant_id);
    const j = idToIdx.get(v.right_participant_id);
    if (i === undefined || j === undefined || i === j) continue;

    totals[i]++;
    totals[j]++;
    let y = 0.5;
    if (v.outcome === 'left') {
      wins[i]++;
      losses[j]++;
      y = 1.0;
    } else if (v.outcome === 'right') {
      losses[i]++;
      wins[j]++;
      y = 0.0;
    } else {
      ties[i]++;
      ties[j]++;
      y = 0.5;
    }

    indexedMatches.push({
      i,
      j,
      y,
      isTie: v.outcome === 'tie',
      weight: 1.0,
    });

    const [aId, bId, aIsLeft] =
      v.left_participant_id < v.right_participant_id
        ? [v.left_participant_id, v.right_participant_id, true]
        : [v.right_participant_id, v.left_participant_id, false];
    const key = `${aId}::${bId}`;
    let cell = pairMap.get(key);
    if (!cell) {
      cell = { a: aId, b: bId, winsA: 0, winsB: 0, ties: 0, total: 0 };
      pairMap.set(key, cell);
    }
    cell.total++;
    if (v.outcome === 'tie') cell.ties++;
    else if ((v.outcome === 'left') === aIsLeft) cell.winsA++;
    else cell.winsB++;
  }

  const anchorIndices: number[] = [];
  participants.forEach((p, idx) => {
    if (p.source === 'official' && (p.in_default_pool ?? 1) !== 0) anchorIndices.push(idx);
  });

  const { theta, hessDiag, nu } = solveDavidsonBT(n, indexedMatches, anchorIndices, 0.85, 90);

  // Bootstrap 95% CI if enough votes, blended with analytical Hessian SE for low-sample stability
  const ciLowArr = new Float64Array(n);
  const ciHighArr = new Float64Array(n);

  if (indexedMatches.length >= 12) {
    const B = 80;
    const rng = mulberry32(indexedMatches.length * 2654435761 + 1337);
    const samples: number[][] = Array.from({ length: n }, () => []);
    const bootMatches: IndexedMatch[] = indexedMatches.map((m) => ({ ...m }));

    for (let b = 0; b < B; b++) {
      for (let m = 0; m < bootMatches.length; m++) {
        bootMatches[m].weight = samplePoissonOne(rng);
      }
      const res = solveDavidsonBT(n, bootMatches, anchorIndices, 0.85, 45);
      for (let k = 0; k < n; k++) {
        samples[k].push(1500 + ELO_SCALE * res.theta[k]);
      }
    }

    for (let k = 0; k < n; k++) {
      const elo = 1500 + ELO_SCALE * theta[k];
      if (totals[k] === 0) {
        ciLowArr[k] = 1500;
        ciHighArr[k] = 1500;
        continue;
      }
      samples[k].sort((a, b) => a - b);
      const bLow = samples[k][Math.floor(B * 0.025)];
      const bHigh = samples[k][Math.min(B - 1, Math.ceil(B * 0.975))];
      const seAnalytical = ELO_SCALE * (1.0 / Math.sqrt(Math.max(0.85, hessDiag[k])));
      ciLowArr[k] = Math.min(bLow, elo - 0.8 * seAnalytical);
      ciHighArr[k] = Math.max(bHigh, elo + 0.8 * seAnalytical);
    }
  } else {
    for (let k = 0; k < n; k++) {
      const elo = 1500 + ELO_SCALE * theta[k];
      if (totals[k] === 0) {
        ciLowArr[k] = 1500;
        ciHighArr[k] = 1500;
      } else {
        const halfWidth = 1.96 * ELO_SCALE * (1.0 / Math.sqrt(Math.max(0.85, hessDiag[k])));
        ciLowArr[k] = elo - halfWidth;
        ciHighArr[k] = elo + halfWidth;
      }
    }
  }

  // Dynamic Taiwan Translator Sampling Weights:
  // Initial split: 50% among recommended translators, 50% among other translators.
  // Dynamically scaled by exp(1.25 * (theta_t - mean_tw_theta)) as votes accumulate!
  const twRecIndices: number[] = [];
  const twOtherIndices: number[] = [];
  participants.forEach((p, idx) => {
    if (p.kind === 'tw_translator' && p.active === 1) {
      if (p.is_recommended === 1) twRecIndices.push(idx);
      else twOtherIndices.push(idx);
    }
  });

  const dynWeights = new Float64Array(n).fill(1.0);
  const allTwIndices = [...twRecIndices, ...twOtherIndices];
  if (allTwIndices.length > 0) {
    let meanTwTheta = 0;
    for (const idx of allTwIndices) meanTwTheta += theta[idx];
    meanTwTheta /= allTwIndices.length;

    const baseRec = twRecIndices.length > 0 ? (twOtherIndices.length > 0 ? 0.5 : 1.0) / twRecIndices.length : 0;
    const baseOther = twOtherIndices.length > 0 ? (twRecIndices.length > 0 ? 0.5 : 1.0) / twOtherIndices.length : 0;

    let sumW = 0;
    for (const idx of twRecIndices) {
      const mult = Math.max(0.25, Math.min(4.0, Math.exp(1.25 * (theta[idx] - meanTwTheta))));
      dynWeights[idx] = baseRec * mult;
      sumW += dynWeights[idx];
    }
    for (const idx of twOtherIndices) {
      const mult = Math.max(0.25, Math.min(4.0, Math.exp(1.25 * (theta[idx] - meanTwTheta))));
      dynWeights[idx] = baseOther * mult;
      sumW += dynWeights[idx];
    }
    if (sumW > 0) {
      for (const idx of allTwIndices) {
        dynWeights[idx] = dynWeights[idx] / sumW;
      }
    }
  }

  // Compute Category Summary rows (Pooled Bradley-Terry for Recommended TW, Other TW, All TW, Official Models)
  const categorySummaries = computeCategorySummaries(participants, votes, theta);

  const outParticipants = participants.map((p, k) => ({
    id: p.id,
    elo_rating: Math.round((1500 + ELO_SCALE * theta[k]) * 10) / 10,
    elo_ci_low: Math.round(ciLowArr[k] * 10) / 10,
    elo_ci_high: Math.round(ciHighArr[k] * 10) / 10,
    matches_count: totals[k],
    wins_count: wins[k],
    losses_count: losses[k],
    ties_count: ties[k],
    dynamic_weight: Math.round(dynWeights[k] * 100000) / 100000,
  }));

  return {
    participants: outParticipants,
    tieNu: Math.round(nu * 1000) / 1000,
    categorySummaries,
    headToHead: Array.from(pairMap.values()),
    totalVotes: indexedMatches.length,
  };
}

function computeCategorySummaries(
  participants: ParticipantRow[],
  votes: VoteRecordForRating[],
  individualTheta: Float64Array
): CategorySummary[] {
  const pMap = new Map<string, { p: ParticipantRow; theta: number }>();
  participants.forEach((p, idx) => pMap.set(p.id, { p, theta: individualTheta[idx] }));

  const groups: Array<{
    key: string;
    label: string;
    hint?: string;
    pred: (p: ParticipantRow) => boolean;
    oppPred: (p: ParticipantRow) => boolean;
  }> = [
    {
      key: 'tw_all',
      label: '台版官翻 · 全部译者汇总',
      pred: (p) => p.kind === 'tw_translator',
      oppPred: (p) => p.kind === 'model' && getParticipantTier(p) !== 'local',
    },
    {
      key: 'ai_flagship',
      label: '旗舰 AI · 模型汇总',
      pred: (p) => p.kind === 'model' && getParticipantTier(p) === 'flagship',
      oppPred: (p) => p.kind === 'tw_translator' || getParticipantTier(p) === 'community',
    },
    {
      key: 'ai_local',
      label: '本地专模 · 轻量模型汇总',
      hint: '仅在「自选模型」勾选时参评',
      pred: (p) => p.kind === 'model' && getParticipantTier(p) === 'local',
      oppPred: (p) => getParticipantTier(p) !== 'local',
    },
  ];

  return groups
    .filter((g) => {
      for (const { p } of pMap.values()) {
        if (g.pred(p)) return true;
      }
      return false;
    })
    .map((g) => {
      let matches = 0;
      let wins = 0;
      let losses = 0;
      let ties = 0;

      // Fit 1D pooled skill theta_G against fixed opponent skills theta_opp
      let thetaG = 0;
      const memberThetas: number[] = [];
      for (const { p, theta } of pMap.values()) {
        if (g.pred(p)) memberThetas.push(theta);
      }
      if (memberThetas.length > 0) {
        thetaG = memberThetas.reduce((a, b) => a + b, 0) / memberThetas.length;
      }

      const crossMatches: Array<{ oppTheta: number; y: number }> = [];
      for (const v of votes) {
        const left = pMap.get(v.left_participant_id);
        const right = pMap.get(v.right_participant_id);
        if (!left || !right) continue;
        const leftInGroup = g.pred(left.p) && g.oppPred(right.p);
        const rightInGroup = g.pred(right.p) && g.oppPred(left.p);
        if (!leftInGroup && !rightInGroup) continue;

        matches++;
        const oppTheta = leftInGroup ? right.theta : left.theta;
        let y = 0.5;
        if (v.outcome === 'tie') {
          ties++;
          y = 0.5;
        } else if ((v.outcome === 'left' && leftInGroup) || (v.outcome === 'right' && rightInGroup)) {
          wins++;
          y = 1.0;
        } else {
          losses++;
          y = 0.0;
        }
        crossMatches.push({ oppTheta, y });
      }

      let hess = 0.85;
      if (crossMatches.length > 0) {
        thetaG = 0;
        const nu = 0.55;
        for (let iter = 0; iter < 40; iter++) {
          let grad = -0.85 * thetaG;
          hess = 0.85;
          for (const cm of crossMatches) {
            const delta = Math.max(-16, Math.min(16, thetaG - cm.oppTheta));
            const ep = Math.exp(0.5 * delta);
            const em = 1.0 / ep;
            const denom = ep + em + nu;
            const expected = (ep + 0.5 * nu) / denom;
            grad += cm.y - expected;
            hess += Math.max(0.02, (1.0 + 0.25 * nu * (ep + em)) / (denom * denom));
          }
          const step = grad / hess;
          thetaG += step;
          if (Math.abs(step) < 1e-6) break;
        }
      }

      const elo = 1500 + ELO_SCALE * thetaG;
      const halfWidth = matches === 0 ? 0 : 1.96 * ELO_SCALE * (1.0 / Math.sqrt(Math.max(0.85, hess)));
      const winRate = matches > 0 ? (wins + 0.5 * ties) / matches : 0.5;

      return {
        key: g.key,
        label: g.label,
        elo: Math.round(elo * 10) / 10,
        ciLow: Math.round((elo - halfWidth) * 10) / 10,
        ciHigh: Math.round((elo + halfWidth) * 10) / 10,
        matches,
        wins,
        losses,
        ties,
        winRate: Math.round(winRate * 1000) / 1000,
        unrated: matches === 0,
        hint: g.hint,
      };
    });
}
