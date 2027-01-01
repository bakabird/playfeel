import type { ExperimentChoice, ExperimentReport, ExperimentVote } from './experiments.js';

const binary = ['no', 'yes'] as const;
const graded = ['poor', 'fair', 'good'] as const;
export const scales = { fact: binary, discovery: graded, depth: binary, clarity: graded };
export type RatingKey = keyof typeof scales;
export const ratingKeys = Object.keys(scales) as RatingKey[];
export const overviewKeys = ['fact', 'clarity'] as const;
export type ItemRating = { [K in RatingKey]?: (typeof scales)[K][number] };
export interface ReportRatings {
  overview: Pick<ItemRating, (typeof overviewKeys)[number]>;
  problems: ItemRating[];
}
export interface ExperimentRatings {
  left: ReportRatings;
  right: ReportRatings;
}

const points = { no: 0, yes: 100, poor: 0, fair: 50, good: 100 };
export const weights = { poor: 1, fair: 2, good: 3 };

export function emptyRatings(report: ExperimentReport): ReportRatings {
  return { overview: {}, problems: report.problems.map(() => ({})) };
}

function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
}

function item(value: unknown, keys: readonly RatingKey[]) {
  return fields(value, keys) && Object.entries(value).every(([key, grade]) =>
    scales[key as RatingKey].some(option => option === grade));
}

export function isRatings(value: unknown): value is ExperimentRatings {
  return fields(value, ['left', 'right']) && [value.left, value.right].every(side =>
    fields(side, ['overview', 'problems']) && item(side.overview, overviewKeys)
    && Array.isArray(side.problems) && side.problems.every(problem => item(problem, ratingKeys)));
}

export function scoreDimension(report: ReportRatings, key: RatingKey) {
  let weighted = 0;
  let weight = 0;
  let count = 0;
  function add(row: ItemRating) {
    const grade = row[key];
    if (!grade) return;
    const factor = weights[row.discovery ?? 'fair'];
    weighted += points[grade] * factor;
    weight += factor;
    count++;
  }
  const includeOverview = overviewKeys.some(k => k === key);
  if (includeOverview) add(report.overview);
  for (const row of report.problems) add(row);
  return { score: weight ? Math.round(10 * weighted / weight) / 10 : undefined,
    count, total: report.problems.length + Number(includeOverview) };
}

export function ratingDimensions(ratings: ExperimentRatings, whole?: ExperimentChoice) {
  const result: ExperimentVote['dimensions'] = {};
  for (const key of ratingKeys) {
    const left = scoreDimension(ratings.left, key).score;
    const right = scoreDimension(ratings.right, key).score;
    if (left !== undefined && right !== undefined) result[key] = left === right ? 'tie' : left > right ? 'left' : 'right';
  }
  if (whole) result.whole = whole;
  return result;
}
