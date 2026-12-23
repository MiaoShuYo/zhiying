/**
 * #372 人工评分与仲裁 / 模型裁判（评价者三分：rule 之外的两类，严格分开，不互相覆盖）。
 * - 人工评分（kind='human'）：评审者代号 + rubric 分项（fidelity/omission/readability，0–5 分或 null=unknown）。
 * - 同一样本同一维度 ≥2 位评审数值分差 > 阈值（默认 1 分）→ conflict；未仲裁 → disputed（门禁 pending_review，不得报 pass）。
 * - 仲裁（BenchArbitration）：第三人给出最终分项分，仅覆盖被争议维度的聚合，不篡改原始评分。
 * - 模型裁判（kind='model'）：单独存放/聚合，记录 id/version/promptHash，不参与人工一致率，不覆盖规则层结论。
 */
import type { BenchDataset } from './types';

export type RatingDimension = 'fidelity' | 'omission' | 'readability';
export const RATING_DIMENSIONS: readonly RatingDimension[] = ['fidelity', 'omission', 'readability'];
export const RATING_MAX_SCORE = 5;

export type RatingScores = Partial<Record<RatingDimension, number | null>>;

export type BenchRating = {
  ratingId: string;
  runId: string;
  sampleId: string;
  evaluator: { kind: 'human' | 'model'; id: string; version?: string; promptHash?: string };
  scores: RatingScores;
  note?: string;
  createdAt: string;
};

export type BenchArbitration = {
  arbitrationId: string;
  runId: string;
  sampleId: string;
  arbitrator: string;
  scores: RatingScores;
  note?: string;
  createdAt: string;
};

export type RatingIssue = { ratingId: string; problem: string };

/** 校验评分记录：维度/分值范围（0–5 或 null）/评价者/样本存在/重复（同 run+sample+kind+id 不允许重复）。 */
export function validateRating(rating: BenchRating, dataset: BenchDataset, existing: BenchRating[] = []): RatingIssue[] {
  const issues: RatingIssue[] = [];
  const where = rating.ratingId || '(no-ratingId)';
  if (!rating.ratingId) issues.push({ ratingId: where, problem: '缺少 ratingId' });
  if (!rating.runId) issues.push({ ratingId: where, problem: '缺少 runId' });
  if (!dataset.samples.some(s => s.sampleId === rating.sampleId)) issues.push({ ratingId: where, problem: `样本不存在于数据集：${rating.sampleId}` });
  if (rating.evaluator?.kind !== 'human' && rating.evaluator?.kind !== 'model') issues.push({ ratingId: where, problem: 'evaluator.kind 只能是 human|model（规则层由 rule 评估器产出，不走评分录入）' });
  if (!rating.evaluator?.id || !rating.evaluator.id.trim()) issues.push({ ratingId: where, problem: 'evaluator.id 不能为空' });
  if (rating.evaluator?.kind === 'model' && !rating.evaluator.promptHash) issues.push({ ratingId: where, problem: '模型裁判必须记录 promptHash 以便追溯' });
  if (existing.some(r => r.ratingId === rating.ratingId)) issues.push({ ratingId: where, problem: 'ratingId 重复' });
  if (existing.some(r => r.runId === rating.runId && r.sampleId === rating.sampleId && r.evaluator.kind === rating.evaluator.kind && r.evaluator.id === rating.evaluator.id)) {
    issues.push({ ratingId: where, problem: '同一评价者已评过该样本（不可重复计分）' });
  }
  let numeric = 0;
  for (const dimension of RATING_DIMENSIONS) {
    const value = rating.scores?.[dimension];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > RATING_MAX_SCORE) {
      issues.push({ ratingId: where, problem: `${dimension} 分值必须在 0–${RATING_MAX_SCORE} 或 null（unknown）` });
    } else numeric += 1;
  }
  if (numeric === 0) issues.push({ ratingId: where, problem: '至少给出一个有效维度分' });
  return issues;
}

export type DimensionScoreStat = { rated: number; numeric: number; unknown: number; mean: number | null };
export type DimensionConflict = {
  sampleId: string;
  dimension: RatingDimension;
  scores: Array<{ rater: string; score: number | null }>;
  spread: number | null;
  maxScore: number;
  threshold: number;
  resolved: boolean;
  arbitratedScore: number | null;
  arbitrator: string | null;
};
export type HumanReviewSummary = {
  runId: string;
  totalSamples: number;
  totalHumanRatings: number;
  raters: string[];
  humanRatedSamples: number;
  humanCoverage: number;
  doubleRatedSamples: number;
  conflicts: DimensionConflict[];
  unresolvedConflicts: DimensionConflict[];
  disputedSamples: string[];
  resolvedByArbitration: number;
  agreementRate: number | null;
  meanAbsDiff: number | null;
  unknownScores: number;
  byDimension: Record<RatingDimension, DimensionScoreStat>;
  /** 仲裁后最终分聚合（有仲裁的样本按仲裁分，其余按评审均值；被争议未仲裁维度不计入）。 */
  resolvedMean: Record<RatingDimension, number | null>;
};

export type ModelEvalSummary = {
  totalModelRatings: number;
  unknownScores: number;
  byEvaluator: Array<{ id: string; version: string | null; promptHash: string | null; ratings: number; byDimension: Record<RatingDimension, { mean: number | null; n: number; unknown: number }> }>;
};

export type ReviewOptions = { conflictThreshold?: number };

/** 人工评分聚合：覆盖率、双评冲突、仲裁状态、一致率/平均绝对差、按维度均值。 */
export function summarizeHumanReview(input: { dataset: BenchDataset; runId: string; ratings: BenchRating[]; arbitrations?: BenchArbitration[]; options?: ReviewOptions }): HumanReviewSummary {
  const threshold = input.options?.conflictThreshold ?? 1;
  const human = input.ratings.filter(r => r.runId === input.runId && r.evaluator.kind === 'human');
  const arbitrations = (input.arbitrations ?? []).filter(a => a.runId === input.runId);
  const sampleIds = new Set(human.map(r => r.sampleId));
  const raters = [...new Set(human.map(r => r.evaluator.id))].sort();
  const totalSamples = input.dataset.samples.length;

  const byRater = new Map<string, Map<string, number | null>>();
  for (const r of human) {
    if (!byRater.has(r.sampleId)) byRater.set(r.sampleId, new Map());
    byRater.get(r.sampleId)!.set(`${r.evaluator.kind}:${r.evaluator.id}`, null);
  }

  const conflicts: DimensionConflict[] = [];
  let doubleRatedSamples = 0;
  const pairComparisons: number[] = [];
  let unknownScores = 0;

  for (const [sampleId, map] of byRater) {
    if (map.size >= 2) doubleRatedSamples += 1;
    for (const dimension of RATING_DIMENSIONS) {
      const entries = human.filter(r => r.sampleId === sampleId).map(r => ({ rater: r.evaluator.id, score: r.scores?.[dimension] ?? null }));
      for (const e of entries) if (e.score === null) unknownScores += 1;
      const numeric = entries.filter((e): e is { rater: string; score: number } => typeof e.score === 'number');
      // 一致率/平均绝对差：双评样本上每个有双方数值的维度
      if (entries.length >= 2) {
        for (let i = 0; i < numeric.length; i += 1) {
          for (let j = i + 1; j < numeric.length; j += 1) {
            const diff = Math.abs(numeric[i]!.score - numeric[j]!.score);
            pairComparisons.push(diff);
          }
        }
      }
      if (numeric.length < 2) continue;
      const spread = Math.max(...numeric.map(n => n.score)) - Math.min(...numeric.map(n => n.score));
      if (spread > threshold) {
        const arbitration = arbitrations.find(a => a.sampleId === sampleId && typeof a.scores?.[dimension] === 'number');
        const arbitratedScore = arbitration ? (arbitration.scores[dimension] as number) : null;
        // 仲裁分也必须是合法数值
        const resolved = arbitratedScore !== null && Number.isFinite(arbitratedScore) && arbitratedScore >= 0 && arbitratedScore <= RATING_MAX_SCORE;
        conflicts.push({
          sampleId, dimension,
          scores: entries.map(e => ({ rater: e.rater, score: e.score })),
          spread, maxScore: RATING_MAX_SCORE, threshold,
          resolved,
          arbitratedScore: resolved ? arbitratedScore : null,
          arbitrator: resolved ? arbitration!.arbitrator : null,
        });
      }
    }
  }

  const unresolvedConflicts = conflicts.filter(c => !c.resolved);
  const disputedSamples = [...new Set(unresolvedConflicts.map(c => c.sampleId))].sort();
  const resolvedByArbitration = conflicts.filter(c => c.resolved).length;

  const byDimension = Object.fromEntries(RATING_DIMENSIONS.map(dimension => {
    const entries = human.map(r => r.scores?.[dimension]).filter((v): v is number | null => v !== undefined);
    const numeric = entries.filter((v): v is number => typeof v === 'number');
    return [dimension, {
      rated: entries.length,
      numeric: numeric.length,
      unknown: entries.length - numeric.length,
      mean: numeric.length ? numeric.reduce((a, b) => a + b, 0) / numeric.length : null,
    }];
  })) as Record<RatingDimension, DimensionScoreStat>;

  const resolvedMean = Object.fromEntries(RATING_DIMENSIONS.map(dimension => {
    const samples = [...byRater.keys()];
    const finals: number[] = [];
    for (const sampleId of samples) {
      const entries = human.filter(r => r.sampleId === sampleId).map(r => r.scores?.[dimension]);
      const numeric = entries.filter((v): v is number => typeof v === 'number');
      if (numeric.length === 0) continue;
      const spread = numeric.length >= 2 ? Math.max(...numeric) - Math.min(...numeric) : 0;
      if (spread > threshold) {
        const arbitration = arbitrations.find(a => a.sampleId === sampleId && typeof a.scores?.[dimension] === 'number');
        if (arbitration && Number.isFinite(arbitration.scores[dimension] as number)) finals.push(arbitration.scores[dimension] as number);
        // 未仲裁的争议不计入最终均值
        continue;
      }
      finals.push(numeric.reduce((a, b) => a + b, 0) / numeric.length);
    }
    return [dimension, finals.length ? finals.reduce((a, b) => a + b, 0) / finals.length : null];
  })) as Record<RatingDimension, number | null>;

  const agreementPairs = pairComparisons.filter(diff => diff <= threshold).length;
  return {
    runId: input.runId,
    totalSamples,
    totalHumanRatings: human.length,
    raters,
    humanRatedSamples: sampleIds.size,
    humanCoverage: totalSamples ? sampleIds.size / totalSamples : 0,
    doubleRatedSamples,
    conflicts,
    unresolvedConflicts,
    disputedSamples,
    resolvedByArbitration,
    agreementRate: pairComparisons.length ? agreementPairs / pairComparisons.length : null,
    meanAbsDiff: pairComparisons.length ? pairComparisons.reduce((a, b) => a + b, 0) / pairComparisons.length : null,
    unknownScores,
    byDimension,
    resolvedMean,
  };
}

/** 模型裁判聚合：单独一组，不混入人工一致率；缺失分（null）记 unknown 不计入均值、不折 0。 */
export function summarizeModelEval(ratings: BenchRating[], runId: string): ModelEvalSummary {
  const model = ratings.filter(r => r.runId === runId && r.evaluator.kind === 'model');
  const byId = new Map<string, BenchRating[]>();
  for (const r of model) {
    const key = `${r.evaluator.id}@${r.evaluator.version ?? 'unknown'}`;
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key)!.push(r);
  }
  let unknownScores = 0;
  const byEvaluator: ModelEvalSummary['byEvaluator'] = [];
  for (const [, list] of byId) {
    const byDimension = Object.fromEntries(RATING_DIMENSIONS.map(dimension => {
      let numeric = 0; let sum = 0; let unknown = 0;
      for (const r of list) {
        const value = r.scores?.[dimension];
        if (value === undefined) continue;
        if (value === null) { unknown += 1; unknownScores += 1; } else { numeric += 1; sum += value; }
      }
      return [dimension, { mean: numeric ? sum / numeric : null, n: numeric, unknown }];
    })) as Record<RatingDimension, { mean: number | null; n: number; unknown: number }>;
    byEvaluator.push({ id: list[0]!.evaluator.id, version: list[0]!.evaluator.version ?? null, promptHash: list[0]!.evaluator.promptHash ?? null, ratings: list.length, byDimension });
  }
  return { totalModelRatings: model.length, unknownScores, byEvaluator };
}
