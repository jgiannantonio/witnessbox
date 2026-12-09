/**
 * The scorecard: every target scored on the same checks, side by side.
 * Pure data in, JSON and markdown out.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Calibration } from "./calibration.js";
import type { GateResult } from "./gate.js";
import type { Redactor } from "./redact.js";
import type { TargetInfo } from "./targets/adapter.js";
import type { GradeResult, GraderType, SourceRef } from "./types.js";

export type CaseStatus = "PASS" | "FAIL" | "ERROR";
/** MISSING: no answer recorded. N/A: no check applies to what this target returned. */
export type TargetCaseStatus = CaseStatus | "MISSING" | "N/A";

export interface CheckRow {
	id: string;
	fact: string;
	source: SourceRef;
	grader: GraderType;
	source_age_days: number;
	stale: boolean;
	/** Target name -> result. */
	results: Record<string, GradeResult>;
}

export interface CallRow {
	id: string;
	tool: string;
	ok: boolean;
	is_error: boolean;
	elapsed_ms: number;
	response_file: string | null;
	error?: string;
}

export interface TargetCaseRow {
	status: TargetCaseStatus;
	/** Only when a request needed more than one attempt (an http target retried a transient failure). */
	attempts?: number;
	error?: string;
	calls: CallRow[];
}

export interface CaseRow {
	id: string;
	title: string;
	task: string;
	file?: string;
	/** The gated target's status (MISSING or N/A count as ERROR: the case could not be judged). */
	status: CaseStatus;
	error?: string;
	targets: Record<string, TargetCaseRow>;
	checks: CheckRow[];
}

export interface Tally {
	checks_total: number;
	checks_passed: number;
	checks_failed: number;
	checks_errored: number;
	checks_skipped: number;
	cases_passed: number;
	cases_total: number;
}

export interface ScorecardTarget extends TargetInfo {
	/** The CI gate judges this target only. */
	gated: boolean;
}

export interface Scorecard {
	version: 2;
	generator: "witnessbox";
	suite: string;
	ran_at: string;
	max_source_age_days: number;
	targets: ScorecardTarget[];
	totals: Record<string, Tally>;
	/** Per target, when it has probability checks. */
	calibration?: Record<string, Calibration>;
	cases: CaseRow[];
	/** `<case>/<check>` keys whose source is older than max_source_age_days. */
	stale_checks: string[];
	/** Unknown keys in the suite files that were allowed (`--allow-unknown-keys`): each one is ignored. */
	unknown_keys?: string[];
	gate?: GateResult;
}

/** A subject passes a case only when every graded check passes and at least one was graded. */
export function subjectStatus(results: GradeResult[]): CaseStatus {
	const graded = results.filter((r) => r.status !== "skipped");
	if (graded.length === 0) return "ERROR";
	return graded.every((r) => r.status === "pass") ? "PASS" : "FAIL";
}

export function gatedTarget(card: Scorecard): string {
	return (card.targets.find((t) => t.gated) ?? card.targets[0])?.name ?? "product";
}

export function tally(cases: CaseRow[], target: string): Tally {
	const t: Tally = {
		checks_total: 0,
		checks_passed: 0,
		checks_failed: 0,
		checks_errored: 0,
		checks_skipped: 0,
		cases_passed: 0,
		cases_total: 0,
	};
	for (const c of cases) {
		const row = c.targets[target];
		if (!row) continue;
		t.cases_total += 1;
		if (row.status === "PASS") t.cases_passed += 1;
		for (const ch of c.checks) {
			const r = ch.results[target];
			if (!r) continue;
			t.checks_total += 1;
			if (r.status === "pass") t.checks_passed += 1;
			else if (r.status === "fail") t.checks_failed += 1;
			else if (r.status === "error") t.checks_errored += 1;
			else t.checks_skipped += 1;
		}
	}
	return t;
}

/** "5/7" over graded checks (skipped ones are not in the denominator). */
export function ratio(t: Tally): string {
	return `${t.checks_passed}/${t.checks_total - t.checks_skipped}`;
}

interface V1Card {
	version: 1;
	generator: "witnessbox";
	suite: string;
	server: string;
	ran_at: string;
	max_source_age_days: number;
	baseline?: { label: string; model?: string; recorded_at?: string };
	cases: Array<{
		id: string;
		title: string;
		task: string;
		file?: string;
		status: CaseStatus;
		error?: string;
		baseline_status?: TargetCaseStatus;
		calls: CallRow[];
		checks: Array<Omit<CheckRow, "results"> & { product: GradeResult; baseline?: GradeResult }>;
	}>;
	stale_checks: string[];
	gate?: GateResult;
}

/** Read a scorecard written by any version (0.1.0 wrote version 1: product + baseline). */
export function upgradeScorecard(raw: unknown): Scorecard {
	const card = raw as { version?: unknown; generator?: unknown };
	if (card?.generator !== "witnessbox" || (card.version !== 1 && card.version !== 2))
		throw new Error("not a witnessbox scorecard (version 1 or 2)");
	if (card.version === 2) return raw as Scorecard;
	const v1 = raw as V1Card;
	const targets: ScorecardTarget[] = [{ name: "product", kind: "mcp", description: v1.server, gated: true }];
	if (v1.baseline) targets.push({ name: "baseline", kind: "file", description: "file", gated: false, ...v1.baseline });
	const cases: CaseRow[] = v1.cases.map((c) => ({
		id: c.id,
		title: c.title,
		task: c.task,
		...(c.file ? { file: c.file } : {}),
		status: c.status,
		...(c.error ? { error: c.error } : {}),
		targets: {
			product: { status: c.status, ...(c.error ? { error: c.error } : {}), calls: c.calls },
			...(c.baseline_status ? { baseline: { status: c.baseline_status, calls: [] } } : {}),
		},
		checks: c.checks.map(({ product, baseline, ...rest }) => ({
			...rest,
			results: { product, ...(baseline ? { baseline } : {}) },
		})),
	}));
	return {
		version: 2,
		generator: "witnessbox",
		suite: v1.suite,
		ran_at: v1.ran_at,
		max_source_age_days: v1.max_source_age_days,
		targets,
		totals: Object.fromEntries(targets.map((t) => [t.name, tally(cases, t.name)])),
		cases,
		stale_checks: v1.stale_checks,
		...(v1.gate ? { gate: v1.gate } : {}),
	};
}

const MARK: Record<string, string> = {
	pass: "✅ pass",
	fail: "❌ fail",
	error: "⚠️ error",
	skipped: "➖ n/a",
};

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();
const cell = (s: string): string => oneLine(s).replace(/\|/g, "\\|");
const pct = (x: number): string => `${(x * 100).toFixed(0)}%`;
const fixed = (x: number | null, d = 3): string => (x === null ? "" : x.toFixed(d));

function host(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

function describeTarget(t: ScorecardTarget): string {
	const extra = [
		t.label ? `${t.label}${t.model ? ` (${t.model})` : ""}` : "",
		t.recorded_at ? `recorded ${t.recorded_at}` : "",
	].filter(Boolean);
	return `**${t.name}** (${t.kind}${t.gated ? ", gated" : ""}): \`${t.description}\`${extra.length ? `, ${extra.join(", ")}` : ""}`;
}

export function renderMarkdown(card: Scorecard): string {
	const names = card.targets.map((t) => t.name);
	const gated = gatedTarget(card);
	const out: string[] = [];
	const row = (cells: string[]): string => `| ${cells.join(" | ")} |`.replace(/^\| {2}\|/, "| |");
	const sep = (n: number): string => `|${"---|".repeat(n)}`;
	out.push(`# Witnessbox scorecard: ${card.suite}`, "");
	out.push(`- Run: ${card.ran_at}`);
	if (card.targets.length === 1 && card.targets[0]) out.push(`- Target: ${describeTarget(card.targets[0])}`);
	else {
		out.push("- Targets:");
		for (const t of card.targets) out.push(`  - ${describeTarget(t)}`);
	}
	if (card.unknown_keys?.length) {
		out.push(
			`- Warning: ${card.unknown_keys.length} unknown key(s) in the suite files were ignored because unknown keys are allowed (--allow-unknown-keys). A misspelled key changes nothing, so check these:`,
		);
		for (const u of card.unknown_keys) out.push(`  - ${u}`);
	}
	out.push("");
	const totals = names.map((n) => card.totals[n] as Tally);
	out.push(row(["", ...names]), sep(names.length + 1));
	out.push(row(["Cases passed", ...totals.map((t) => `${t.cases_passed}/${t.cases_total}`)]));
	out.push(row(["Checks passed", ...totals.map(ratio)]));
	out.push(row(["Checks failed", ...totals.map((t) => String(t.checks_failed))]));
	out.push(row(["Checks n/a or skipped", ...totals.map((t) => String(t.checks_skipped))]));
	if (totals.some((t) => t.checks_errored))
		out.push(row(["Checks errored", ...totals.map((t) => String(t.checks_errored))]));
	out.push("");
	for (const n of names) {
		const retried = card.cases.map((c) => c.targets[n]).filter((r): r is TargetCaseRow => (r?.attempts ?? 1) > 1);
		const rescued = retried.filter((r) => !r.error && r.calls.every((x) => x.ok)).length;
		if (rescued) out.push(`- ${n}: ${rescued} case(s) answered only after a retry`);
		if (retried.length > rescued) out.push(`- ${n}: ${retried.length - rescued} case(s) still failed after retries`);
	}
	if (card.cases.some((c) => Object.values(c.targets).some((r) => (r.attempts ?? 1) > 1))) out.push("");

	if (card.gate) {
		const g = card.gate;
		out.push(`**Gate: ${g.verdict}** for ${gated}${g.reason ? ` (${g.reason})` : ""}`);
		if (g.regressions.length) out.push(`- New failures: ${g.regressions.join(", ")}`);
		if (g.known.length) out.push(`- Known failures (accepted): ${g.known.join(", ")}`);
		if (g.fixed.length) out.push(`- Known failures now passing (remove from the list): ${g.fixed.join(", ")}`);
		out.push("");
	}

	for (const c of card.cases) {
		out.push(`## ${c.id}: ${c.title}`, "");
		const statuses = names.map((n) => {
			const s = c.targets[n]?.status ?? "";
			return n === gated ? `${n} **${s}**` : `${n} ${s}`;
		});
		out.push(statuses.join(", "), "");
		out.push(`> ${oneLine(c.task)}`, "");
		for (const n of names) {
			const e = c.targets[n]?.error;
			if (e) out.push(`Error (${n}): ${oneLine(e)}`, "");
		}
		out.push(row(["Check", "Expected fact", "Source (as of)", ...names]), sep(names.length + 3));
		for (const ch of c.checks) {
			const src = `[${host(ch.source.url)}](${ch.source.url}) (${ch.source.as_of}${ch.stale ? ", stale" : ""})`;
			const marks = names.map((n) => {
				const r = ch.results[n];
				return r ? (MARK[r.status] ?? r.status) : "";
			});
			out.push(row([ch.id, cell(ch.fact), src, ...marks]));
		}
		const notes: string[] = [];
		for (const ch of c.checks)
			for (const n of names) {
				const r = ch.results[n];
				if (r && (r.status === "fail" || r.status === "error") && !c.targets[n]?.error)
					notes.push(`- ${ch.id} ${n}: ${oneLine(r.detail)}`);
			}
		if (notes.length) out.push("", "Why:", ...notes);
		out.push("");
	}

	const cal = card.calibration ?? {};
	const calNames = names.filter((n) => cal[n]);
	if (calNames.length) {
		const cs = calNames.map((n) => cal[n] as Calibration);
		out.push("## Calibration", "");
		out.push(
			"From `probability` checks. Accuracy: share of decisions right at the check's threshold. Brier: mean squared error of the probabilities (0 is perfect). ECE: expected calibration error over the buckets below.",
			"",
		);
		out.push(row(["", ...calNames]), sep(calNames.length + 1));
		out.push(row(["Probability checks", ...cs.map((x) => String(x.checks))]));
		out.push(row(["Accuracy", ...cs.map((x) => `${pct(x.accuracy)} (${x.checks_passed}/${x.checks})`)]));
		out.push(row(["Brier score", ...cs.map((x) => fixed(x.brier))]));
		out.push(row(["ECE", ...cs.map((x) => fixed(x.ece))]));
		out.push(row(["Points", ...cs.map((x) => String(x.points))]), "");
		for (const n of calNames) {
			const x = cal[n] as Calibration;
			out.push(`Reliability, ${n}:`, "");
			out.push(row(["Predicted", "Points", "Mean predicted", "Observed"]), sep(4));
			for (const b of x.buckets)
				out.push(
					row([`${b.from.toFixed(1)}–${b.to.toFixed(1)}`, String(b.n), fixed(b.mean_p, 2), fixed(b.observed, 2)]),
				);
			out.push("");
		}
	}

	if (card.stale_checks.length) {
		out.push(`## Stale sources`, "");
		out.push(
			`These checks cite a source read more than ${card.max_source_age_days} days before this run. Re-read the source and update \`as_of\` (or the expected fact) before trusting the result:`,
		);
		out.push("", ...card.stale_checks.map((k) => `- ${k}`), "");
	}
	return `${out.join("\n").trimEnd()}\n`;
}

/** Write scorecard.json and scorecard.md into a run directory. */
export function writeScorecard(card: Scorecard, dir: string, redact: Redactor): { json: string; md: string } {
	const json = join(dir, "scorecard.json");
	const md = join(dir, "scorecard.md");
	writeFileSync(json, `${redact(JSON.stringify(card, null, 2))}\n`);
	writeFileSync(md, redact(renderMarkdown(card)));
	return { json, md };
}
