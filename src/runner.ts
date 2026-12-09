/**
 * Run a suite: for each case, put every target on the stand (MCP targets get a fresh session per
 * case, so state cannot leak between cases), save every request and response, then grade every
 * check against every target with the same graders.
 */
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { calibrate } from "./calibration.js";
import { BlockedError, serverEnvNames } from "./client.js";
import type { HttpJudge } from "./graders/http-judge.js";
import { type GradeContext, gradeCheck, type Judge } from "./graders/index.js";
import { containsSecret, makeRedactor, type Redactor, secretsFromEnv } from "./redact.js";
import {
	type CallRow,
	type CaseRow,
	type CaseStatus,
	type CheckRow,
	type Scorecard,
	type ScorecardTarget,
	subjectStatus,
	type TargetCaseRow,
	type TargetCaseStatus,
	tally,
} from "./scorecard.js";
import { startAll, startEnvNames } from "./start.js";
import { attemptsOf, type Target, type TargetCaseResult } from "./targets/adapter.js";
import { createTarget } from "./targets/index.js";
import { Transcript } from "./transcript.js";
import type { BaselineFile, CaseSpec, GradeResult, ServerSpec, StartSpec, TargetSpec } from "./types.js";

export const DEFAULT_MAX_SOURCE_AGE_DAYS = 90;
export const JUDGE_KEY_ENV = "WITNESSBOX_JUDGE_API_KEY";

export interface RunOptions {
	suite: string;
	cases: CaseSpec[];
	outDir: string;
	/** What to put on the stand, in column order. Specs are turned into adapters with createTarget. */
	targets?: Array<Target | TargetSpec>;
	/** The target the gate judges (default: the first). */
	gate?: string;
	/** Shorthand: an MCP server, run as a target named "product" (before any `targets`). */
	server?: ServerSpec;
	/** Shorthand: recorded answers, run as a file target named "baseline" (after any `targets`). */
	baseline?: BaselineFile;
	/** Processes to start before the first case and stop after the last. */
	start?: StartSpec[];
	judge?: Judge | null;
	httpJudge?: HttpJudge | null;
	env?: NodeJS.ProcessEnv;
	now?: Date;
	maxSourceAgeDays?: number;
	timeoutMs?: number;
	/** Extra attempts after a transient HTTP failure (default 2; 0 turns retries off). */
	retries?: number;
	/** Extra env var names whose values must be redacted from all output. */
	redactEnv?: string[];
	onCase?: (row: CaseRow) => void;
}

const DAY_MS = 86_400_000;

export function sourceAgeDays(asOf: string, now: Date): number {
	return Math.floor((now.getTime() - Date.parse(`${asOf}T00:00:00Z`)) / DAY_MS);
}

/** Secrets for an MCP server spec: the bearer env var's value plus any extra names (0.1.0 API). */
export function runSecrets(server: ServerSpec, extra: string[] = [], env: NodeJS.ProcessEnv = process.env): string[] {
	return secretsFromEnv([...extra, ...serverEnvNames(server)], env);
}

/** The adapters a run uses, in column order. */
export function resolveTargets(opts: Pick<RunOptions, "targets" | "server" | "baseline">): Target[] {
	const out: Target[] = [];
	if (opts.server) out.push(createTarget({ name: "product", kind: "mcp", server: opts.server }));
	for (const t of opts.targets ?? []) out.push("runCase" in t ? t : createTarget(t));
	if (opts.baseline)
		out.push(createTarget({ name: "baseline", kind: "file", path: "<recorded answers>" }, { answers: opts.baseline }));
	const seen = new Set<string>();
	for (const t of out) {
		if (seen.has(t.name)) throw new Error(`duplicate target name "${t.name}"`);
		seen.add(t.name);
	}
	return out;
}

/** Every env var name a run reads: its values are redacted, and an unset one blocks the run. */
export function runEnvNames(
	targets: readonly Target[],
	start: readonly StartSpec[] = [],
	extra: string[] = [],
): string[] {
	return [...new Set([...targets.flatMap((t) => t.envNames()), ...startEnvNames(start), ...extra])];
}

/** Fail fast with BLOCKED when a credential a target needs is not set. */
export function preflight(targets: readonly Target[], env: NodeJS.ProcessEnv): void {
	for (const t of targets)
		for (const name of t.envNames())
			if (!env[name]) throw new BlockedError(`${name} is not set (target ${t.name} needs it)`);
}

function targetStatus(res: TargetCaseResult, results: GradeResult[], gated: boolean): TargetCaseStatus {
	if (res.error) return "ERROR";
	if (res.missing) return gated ? "ERROR" : "MISSING";
	const s = subjectStatus(results);
	return s === "ERROR" && !gated ? "N/A" : s;
}

export async function runSuite(opts: RunOptions): Promise<Scorecard> {
	const now = opts.now ?? new Date();
	const env = opts.env ?? process.env;
	const maxAge = opts.maxSourceAgeDays ?? DEFAULT_MAX_SOURCE_AGE_DAYS;
	const targets = resolveTargets(opts);
	if (targets.length === 0) throw new Error("no targets: give a server, targets or a baseline");
	const gated = opts.gate ?? (targets[0] as Target).name;
	if (!targets.some((t) => t.name === gated)) throw new Error(`gate target "${gated}" is not one of the targets`);
	preflight(targets, env);
	const redact = makeRedactor(
		secretsFromEnv(runEnvNames(targets, opts.start, [...(opts.redactEnv ?? []), JUDGE_KEY_ENV]), env),
	);
	mkdirSync(opts.outDir, { recursive: true });
	const transcript = new Transcript(opts.outDir, redact, "run");
	const cases: CaseRow[] = [];
	const stale: string[] = [];
	const ctx = {
		env,
		...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
		...(opts.retries !== undefined ? { retries: opts.retries } : {}),
	};

	const started = await startAll(opts.start ?? [], env);
	try {
		for (const c of opts.cases) {
			const runs = new Map<string, { res: TargetCaseResult; rows: CallRow[] }>();
			for (const t of targets) {
				let res: TargetCaseResult;
				try {
					res = await t.runCase(c, ctx);
				} catch (err) {
					if (err instanceof BlockedError) throw err;
					res = { outcomes: [], subject: null, error: err instanceof Error ? err.message : String(err) };
				}
				const rows = res.outcomes.map(({ id, outcome }): CallRow => {
					const file = transcript.recordCall(outcome, { target: t.name, caseId: c.id, callId: id });
					return {
						id,
						tool: outcome.tool,
						ok: outcome.ok,
						is_error: outcome.isError,
						elapsed_ms: outcome.elapsedMs,
						response_file: relative(transcript.dir, file),
						...(outcome.protocolError ? { error: outcome.protocolError.message } : {}),
					};
				});
				runs.set(t.name, { res, rows });
			}

			const gctx: GradeContext = { task: c.task, judge: opts.judge ?? null, httpJudge: opts.httpJudge ?? null };
			const checks: CheckRow[] = [];
			for (const check of c.checks) {
				const age = sourceAgeDays(check.source.as_of, now);
				const isStale = age > maxAge;
				if (isStale) stale.push(`${c.id}/${check.id}`);
				const results: Record<string, GradeResult> = {};
				for (const t of targets) {
					const { res } = runs.get(t.name) as { res: TargetCaseResult };
					results[t.name] = res.error
						? { status: "error", detail: `case could not run: ${res.error}` }
						: res.missing || !res.subject
							? { status: "skipped", detail: "no answer recorded for this case" }
							: await gradeCheck(check, res.subject, gctx);
				}
				checks.push({
					id: check.id,
					fact: check.fact,
					source: check.source,
					grader: check.grader.type,
					source_age_days: age,
					stale: isStale,
					results,
				});
			}

			const rows: Record<string, TargetCaseRow> = {};
			for (const t of targets) {
				const { res, rows: calls } = runs.get(t.name) as { res: TargetCaseResult; rows: CallRow[] };
				const status = targetStatus(
					res,
					checks.map((x) => x.results[t.name] as GradeResult),
					t.name === gated,
				);
				const attempts = attemptsOf(res.outcomes);
				rows[t.name] = {
					status,
					...(attempts > 1 ? { attempts } : {}),
					...(res.error ? { error: res.error } : {}),
					calls,
				};
			}
			const g = rows[gated] as TargetCaseRow;
			const caseRow: CaseRow = {
				id: c.id,
				title: c.title,
				task: c.task,
				...(c.file ? { file: c.file } : {}),
				status: (g.status === "MISSING" || g.status === "N/A" ? "ERROR" : g.status) as CaseStatus,
				...(g.error ? { error: g.error } : {}),
				targets: rows,
				checks,
			};
			cases.push(caseRow);
			opts.onCase?.(caseRow);
		}
	} finally {
		await started.stop();
	}

	const info: ScorecardTarget[] = targets.map((t) => {
		const i = t.info();
		return { ...i, description: redact(i.description), gated: t.name === gated };
	});
	const calibration = Object.fromEntries(
		targets
			.map((t) => [t.name, calibrate(cases.flatMap((c) => c.checks.map((ch) => ch.results[t.name] as GradeResult)))])
			.filter(([, v]) => v !== null),
	);
	return {
		version: 2,
		generator: "witnessbox",
		suite: opts.suite,
		ran_at: now.toISOString(),
		max_source_age_days: maxAge,
		targets: info,
		totals: Object.fromEntries(targets.map((t) => [t.name, tally(cases, t.name)])),
		...(Object.keys(calibration).length ? { calibration } : {}),
		cases,
		stale_checks: stale,
	};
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
