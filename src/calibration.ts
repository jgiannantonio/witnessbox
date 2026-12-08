/**
 * Calibration metrics for probabilistic products (classifiers, decision models).
 *
 * Every `probability` check contributes points: a predicted probability p and the outcome (1 when the
 * event happened, 0 when it did not). A yes/no check adds one point; a label check over a map of
 * label -> probability adds one point per label (one-vs-rest), the expected label with outcome 1.
 *
 *   accuracy  share of probability checks whose decision at their threshold was right
 *   Brier     mean of (p - outcome)^2 over all points; 0 is perfect, 0.25 is a coin flip at p = 0.5
 *   buckets   reliability table: points grouped by p into equal-width bins, with the mean predicted
 *             probability and the observed frequency in each
 *   ECE       expected calibration error: sum over bins of (n_bin / n) * |mean p - observed|
 */
import type { GradeResult, ProbabilityPoint } from "./types.js";

export interface ReliabilityBucket {
	from: number;
	to: number;
	n: number;
	mean_p: number | null;
	observed: number | null;
}

export interface Calibration {
	/** probability checks graded (pass or fail). */
	checks: number;
	checks_passed: number;
	accuracy: number;
	points: number;
	brier: number;
	ece: number;
	buckets: ReliabilityBucket[];
}

export const DEFAULT_BINS = 5;

export function brierScore(points: readonly ProbabilityPoint[]): number {
	if (points.length === 0) return 0;
	return points.reduce((s, x) => s + (x.p - x.outcome) ** 2, 0) / points.length;
}

export function reliability(points: readonly ProbabilityPoint[], bins = DEFAULT_BINS): ReliabilityBucket[] {
	const out: Array<{ from: number; to: number; n: number; sumP: number; sumO: number }> = [];
	for (let i = 0; i < bins; i++) out.push({ from: i / bins, to: (i + 1) / bins, n: 0, sumP: 0, sumO: 0 });
	for (const x of points) {
		const b = out[Math.min(Math.floor(x.p * bins), bins - 1)];
		if (!b) continue;
		b.n += 1;
		b.sumP += x.p;
		b.sumO += x.outcome;
	}
	return out.map((b) => ({
		from: b.from,
		to: b.to,
		n: b.n,
		mean_p: b.n ? b.sumP / b.n : null,
		observed: b.n ? b.sumO / b.n : null,
	}));
}

export function expectedCalibrationError(buckets: readonly ReliabilityBucket[]): number {
	const total = buckets.reduce((s, b) => s + b.n, 0);
	if (total === 0) return 0;
	return buckets.reduce(
		(s, b) =>
			b.n && b.mean_p !== null && b.observed !== null ? s + (b.n / total) * Math.abs(b.mean_p - b.observed) : s,
		0,
	);
}

/** Calibration over a target's probability-check results; null when it has none. */
export function calibrate(results: readonly GradeResult[], bins = DEFAULT_BINS): Calibration | null {
	const graded = results.filter((r) => r.points && (r.status === "pass" || r.status === "fail"));
	if (graded.length === 0) return null;
	const points = graded.flatMap((r) => r.points ?? []);
	const buckets = reliability(points, bins);
	const passed = graded.filter((r) => r.status === "pass").length;
	return {
		checks: graded.length,
		checks_passed: passed,
		accuracy: passed / graded.length,
		points: points.length,
		brier: brierScore(points),
		ece: expectedCalibrationError(buckets),
		buckets,
	};
}
