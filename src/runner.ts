/**
 * Run a suite: for each case open a fresh MCP session (state from one case must not leak into
 * the next), make the case's calls in order, save every response, then grade every check
 * against the product and, when a baseline file is given, against the baseline answer.
 */
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { BlockedError, type CallOutcome, describeServer, McpSession } from "./client.js";
import { type GradeContext, gradeCheck, type Judge, type Subject } from "./graders/index.js";
import { containsSecret, makeRedactor, type Redactor, secretsFromEnv } from "./redact.js";
import { type CallRow, type CaseRow, type CheckRow, type Scorecard, subjectStatus, tally } from "./scorecard.js";
import { Transcript } from "./transcript.js";
import type { BaselineFile, CaseSpec, ServerSpec } from "./types.js";

export const DEFAULT_MAX_SOURCE_AGE_DAYS = 90;

export interface RunOptions {
	suite: string;
	cases: CaseSpec[];
	server: ServerSpec;
	outDir: string;
	baseline?: BaselineFile;
	judge?: Judge | null;
	env?: NodeJS.ProcessEnv;
	now?: Date;
	maxSourceAgeDays?: number;
	timeoutMs?: number;
	/** Extra env var names whose values must be redacted from all output. */
	redactEnv?: string[];
	onCase?: (row: CaseRow) => void;
}

const DAY_MS = 86_400_000;

export function sourceAgeDays(asOf: string, now: Date): number {
	return Math.floor((now.getTime() - Date.parse(`${asOf}T00:00:00Z`)) / DAY_MS);
}

/** Secrets for a run: the bearer env var's value plus any extra names. */
export function runSecrets(server: ServerSpec, extra: string[] = [], env: NodeJS.ProcessEnv = process.env): string[] {
	const names = [...extra];
	if (server.kind === "http" && server.bearerEnv) names.push(server.bearerEnv);
	return secretsFromEnv(names, env);
}

async function collect(
	c: CaseSpec,
	opts: RunOptions,
	transcript: Transcript,
): Promise<{ calls: Record<string, CallOutcome>; rows: CallRow[]; error?: string }> {
	const calls: Record<string, CallOutcome> = {};
	const rows: CallRow[] = [];
	let session: McpSession;
	try {
		session = await McpSession.open(opts.server, {
			...(opts.env ? { env: opts.env } : {}),
			...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
		});
	} catch (err) {
		if (err instanceof BlockedError) throw err;
		return { calls, rows, error: err instanceof Error ? err.message : String(err) };
	}
	try {
		for (const spec of c.calls) {
			const outcome = await session.callTool(spec.tool, spec.args);
			const file = transcript.recordCall(outcome, { caseId: c.id, callId: spec.id });
			calls[spec.id] = outcome;
			rows.push({
				id: spec.id,
				tool: spec.tool,
				ok: outcome.ok,
				is_error: outcome.isError,
				elapsed_ms: outcome.elapsedMs,
				response_file: relative(transcript.dir, file),
				...(outcome.protocolError ? { error: outcome.protocolError.message } : {}),
			});
		}
	} finally {
		await session.close();
	}
	return { calls, rows };
}

export async function runSuite(opts: RunOptions): Promise<Scorecard> {
	const now = opts.now ?? new Date();
	const maxAge = opts.maxSourceAgeDays ?? DEFAULT_MAX_SOURCE_AGE_DAYS;
	const secrets = runSecrets(opts.server, opts.redactEnv, opts.env ?? process.env);
	const redact = makeRedactor(secrets);
	mkdirSync(opts.outDir, { recursive: true });
	const transcript = new Transcript(opts.outDir, redact, "run");
	const cases: CaseRow[] = [];
	const stale: string[] = [];

	for (const c of opts.cases) {
		const { calls, rows, error } = await collect(c, opts, transcript);
		const productSubject: Subject = { kind: "product", calls, order: c.calls.map((x) => x.id) };
		const answer = opts.baseline?.answers[c.id];
		const ctx: GradeContext = { task: c.task, judge: opts.judge ?? null };
		const checks: CheckRow[] = [];
		for (const check of c.checks) {
			const age = sourceAgeDays(check.source.as_of, now);
			const isStale = age > maxAge;
			if (isStale) stale.push(`${c.id}/${check.id}`);
			const product = error
				? { status: "error" as const, detail: `case could not run: ${error}` }
				: await gradeCheck(check, productSubject, ctx);
			const row: CheckRow = {
				id: check.id,
				fact: check.fact,
				source: check.source,
				grader: check.grader.type,
				source_age_days: age,
				stale: isStale,
				product,
			};
			if (opts.baseline)
				row.baseline =
					answer === undefined
						? { status: "skipped", detail: "no baseline answer recorded for this case" }
						: await gradeCheck(check, { kind: "baseline", text: answer }, ctx);
			checks.push(row);
		}
		const caseRow: CaseRow = {
			id: c.id,
			title: c.title,
			task: c.task,
			...(c.file ? { file: c.file } : {}),
			status: error ? "ERROR" : subjectStatus(checks.map((x) => x.product)),
			...(error ? { error } : {}),
			calls: rows,
			checks,
		};
		if (opts.baseline) {
			const s = subjectStatus(checks.map((x) => x.baseline ?? { status: "skipped", detail: "" }));
			caseRow.baseline_status = answer === undefined ? "MISSING" : s === "ERROR" ? "N/A" : s;
		}
		cases.push(caseRow);
		opts.onCase?.(caseRow);
	}

	const card: Scorecard = {
		version: 1,
		generator: "witnessbox",
		suite: opts.suite,
		server: redact(describeServer(opts.server)),
		ran_at: now.toISOString(),
		max_source_age_days: maxAge,
		...(opts.baseline
			? {
					baseline: {
						label: opts.baseline.label,
						...(opts.baseline.model ? { model: opts.baseline.model } : {}),
						...(opts.baseline.recorded_at ? { recorded_at: opts.baseline.recorded_at } : {}),
					},
				}
			: {}),
		totals: {
			product: tally(cases, "product"),
			...(opts.baseline ? { baseline: tally(cases, "baseline") } : {}),
		},
		cases,
		stale_checks: stale,
	};
	return card;
}

/** Refuse to leave a known secret value anywhere under a run directory. */
export function assertNoLeaks(dir: string, secrets: readonly string[]): void {
	if (secrets.length === 0) return;
	const walk = (p: string): void => {
		if (statSync(p).isDirectory()) {
			for (const n of readdirSync(p)) walk(join(p, n));
		} else if (containsSecret(readFileSync(p, "utf8"), secrets)) {
			throw new Error(`a secret value survived redaction in ${p}; delete the run directory`);
		}
	};
	walk(dir);
}

export type { Redactor };
