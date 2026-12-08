/**
 * The scorecard: product and baseline scored on the same checks, side by side.
 * Pure data in, JSON and markdown out.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GateResult } from "./gate.js";
import type { Redactor } from "./redact.js";
import type { GradeResult, GraderType, SourceRef } from "./types.js";

export type CaseStatus = "PASS" | "FAIL" | "ERROR";

export interface CheckRow {
	id: string;
	fact: string;
	source: SourceRef;
	grader: GraderType;
	source_age_days: number;
	stale: boolean;
	product: GradeResult;
	baseline?: GradeResult;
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

export interface CaseRow {
	id: string;
	title: string;
	task: string;
	file?: string;
	status: CaseStatus;
	error?: string;
	/** MISSING: no answer recorded. N/A: no check applies to a text answer. */
	baseline_status?: CaseStatus | "MISSING" | "N/A";
	calls: CallRow[];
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

export interface Scorecard {
	version: 1;
	generator: "witnessbox";
	suite: string;
	server: string;
	ran_at: string;
	max_source_age_days: number;
	baseline?: { label: string; model?: string; recorded_at?: string };
	totals: { product: Tally; baseline?: Tally };
	cases: CaseRow[];
	/** `<case>/<check>` keys whose source is older than max_source_age_days. */
	stale_checks: string[];
	gate?: GateResult;
}

/** A subject passes a case only when every graded check passes and at least one was graded. */
export function subjectStatus(results: GradeResult[]): CaseStatus {
	const graded = results.filter((r) => r.status !== "skipped");
	if (graded.length === 0) return "ERROR";
	return graded.every((r) => r.status === "pass") ? "PASS" : "FAIL";
}

export function tally(cases: CaseRow[], pick: "product" | "baseline"): Tally {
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
		const status = pick === "product" ? c.status : c.baseline_status;
		if (status === undefined) continue;
		t.cases_total += 1;
		if (status === "PASS") t.cases_passed += 1;
		for (const ch of c.checks) {
			const r = ch[pick];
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

const MARK: Record<string, string> = {
	pass: "✅ pass",
	fail: "❌ fail",
	error: "⚠️ error",
	skipped: "➖ n/a",
};

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();
const cell = (s: string): string => oneLine(s).replace(/\|/g, "\\|");

function host(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

export function renderMarkdown(card: Scorecard): string {
	const p = card.totals.product;
	const b = card.totals.baseline;
	const out: string[] = [];
	out.push(`# Witnessbox scorecard: ${card.suite}`, "");
	out.push(`- Server: \`${card.server}\``);
	out.push(`- Run: ${card.ran_at}`);
	if (card.baseline)
		out.push(
			`- Baseline: ${card.baseline.label}${card.baseline.model ? ` (${card.baseline.model})` : ""}${card.baseline.recorded_at ? `, recorded ${card.baseline.recorded_at}` : ""}`,
		);
	out.push("");
	out.push(b ? "| | Product | Baseline |" : "| | Product |");
	out.push(b ? "|---|---|---|" : "|---|---|");
	const row = (label: string, pv: string, bv?: string): string =>
		b ? `| ${label} | ${pv} | ${bv ?? ""} |` : `| ${label} | ${pv} |`;
	out.push(
		row("Cases passed", `${p.cases_passed}/${p.cases_total}`, b ? `${b.cases_passed}/${b.cases_total}` : undefined),
	);
	out.push(row("Checks passed", ratio(p), b ? ratio(b) : undefined));
	out.push(row("Checks failed", String(p.checks_failed), b ? String(b.checks_failed) : undefined));
	out.push(row("Checks n/a or skipped", String(p.checks_skipped), b ? String(b.checks_skipped) : undefined));
	if (p.checks_errored || b?.checks_errored)
		out.push(row("Checks errored", String(p.checks_errored), b ? String(b.checks_errored) : undefined));
	out.push("");

	if (card.gate) {
		const g = card.gate;
		out.push(`**Gate: ${g.verdict}**${g.reason ? ` (${g.reason})` : ""}`);
		if (g.regressions.length) out.push(`- New failures: ${g.regressions.join(", ")}`);
		if (g.known.length) out.push(`- Known failures (accepted): ${g.known.join(", ")}`);
		if (g.fixed.length) out.push(`- Known failures now passing (remove from the list): ${g.fixed.join(", ")}`);
		out.push("");
	}

	for (const c of card.cases) {
		const bs = c.baseline_status ? `, baseline ${c.baseline_status}` : "";
		out.push(`## ${c.id}: ${c.title}`, "");
		out.push(`Product **${c.status}**${bs}`, "");
		out.push(`> ${oneLine(c.task)}`, "");
		if (c.error) out.push(`Error: ${c.error}`, "");
		out.push(
			b
				? "| Check | Expected fact | Source (as of) | Product | Baseline |"
				: "| Check | Expected fact | Source (as of) | Product |",
		);
		out.push(b ? "|---|---|---|---|---|" : "|---|---|---|---|");
		for (const ch of c.checks) {
			const src = `[${host(ch.source.url)}](${ch.source.url}) (${ch.source.as_of}${ch.stale ? ", stale" : ""})`;
			const cols = [ch.id, cell(ch.fact), src, MARK[ch.product.status] ?? ch.product.status];
			if (b) cols.push(ch.baseline ? (MARK[ch.baseline.status] ?? ch.baseline.status) : "");
			out.push(`| ${cols.join(" | ")} |`);
		}
		const notes: string[] = [];
		for (const ch of c.checks) {
			if (ch.product.status === "fail" || ch.product.status === "error")
				notes.push(`- ${ch.id} product: ${oneLine(ch.product.detail)}`);
			if (ch.baseline && (ch.baseline.status === "fail" || ch.baseline.status === "error"))
				notes.push(`- ${ch.id} baseline: ${oneLine(ch.baseline.detail)}`);
		}
		if (notes.length) out.push("", "Why:", ...notes);
		out.push("");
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
