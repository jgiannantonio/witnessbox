/**
 * Loading and validating case files, baseline answer files and suite configs.
 *
 * Validation is hand-written on purpose: the error messages name the file, the case and
 * the field, so a broken case fails loudly at load time instead of scoring as a silent pass.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { SpecError } from "./errors.js";
import { parseJsonPath } from "./jsonpath.js";
import { guard, KeyReport, suggestKey } from "./keys.js";
import { checkPlaceholders } from "./template.js";
import type {
	BaselineFile,
	CallSpec,
	CaseSpec,
	CheckSpec,
	GraderSpec,
	HttpJudgeSpec,
	HttpRequestSpec,
	ServerSpec,
	SourceRef,
	StartSpec,
	TargetSpec,
	VarValue,
} from "./types.js";

export { SpecError };

const CASE_EXTENSIONS = new Set([".yaml", ".yml", ".json"]);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The keys each parsed level accepts, in one place per level. A parser reads its level only through
 * `guard` with one of these lists, so a key the parser reads but the list lacks fails its first test,
 * and a key in a file but not in the list is reported as unknown.
 */
const CASE_KEYS = ["id", "title", "task", "calls", "checks", "tags", "vars"] as const;
const CALL_KEYS = ["id", "tool", "args"] as const;
const CHECK_KEYS = ["id", "fact", "source", "grader"] as const;
const SOURCE_KEYS = ["url", "as_of", "note"] as const;
const BASELINE_KEYS = ["label", "answers", "model", "recorded_at", "notes"] as const;
const KNOWN_FAILURES_KEYS = ["known_failures"] as const;
const KNOWN_FAILURE_KEYS = ["key", "reason"] as const;
const SERVER_KEYS = ["stdio", "http"] as const;
const STDIO_KEYS = ["command", "args", "env", "cwd"] as const;
const SERVER_HTTP_KEYS = ["url", "bearer_env", "headers"] as const;
const HTTP_REQUEST_KEYS = ["url", "method", "headers", "body", "timeout_ms"] as const;
const COMMAND_KEYS = ["argv", "stdin", "env", "cwd", "timeout_ms", "extract"] as const;
const START_KEYS = ["argv", "cwd", "env", "wait_for", "timeout_ms"] as const;
const PROBE_KEYS = ["skip", "max_bytes", "max_tokens"] as const;
const TARGET_KEYS = ["name", "label", "mcp", "http", "command", "file"] as const;
const CONFIG_KEYS = [
	"name",
	"cases",
	"baseline",
	"known_failures",
	"max_source_age_days",
	"retries",
	"concurrency",
	"probe",
	"server",
	"targets",
	"gate",
	"start",
	"http_judge",
	"redact_env",
	"allow_unknown_keys",
] as const;

/** What each grader type accepts; every type also takes `type` and `call`. */
export const GRADER_OPTION_KEYS = {
	contains: ["value", "case_sensitive"],
	not_contains: ["value", "case_sensitive"],
	regex: ["pattern", "flags"],
	json_path: ["path", "equals", "one_of", "matches", "exists", "match"],
	numeric: ["expected", "tolerance", "tolerance_pct", "path", "pattern"],
	tool_ok: [],
	probability: ["path", "expected", "threshold"],
	llm_judge: ["rubric"],
	http_judge: ["question", "expected", "threshold"],
} as const;

/** Parse YAML or JSON text by file extension (YAML is a superset, so unknown extensions use it). */
export function parseDocument(text: string, file: string): unknown {
	try {
		return extname(file).toLowerCase() === ".json" ? JSON.parse(text) : parseYaml(text);
	} catch (err) {
		throw new SpecError(`${file}: not valid ${extname(file) === ".json" ? "JSON" : "YAML"}: ${msg(err)}`);
	}
}

function msg(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function str(o: Obj, key: string, where: string, required = true): string | undefined {
	const v = o[key];
	if (v === undefined || v === null) {
		if (required) throw new SpecError(`${where}: "${key}" is required`);
		return undefined;
	}
	if (typeof v !== "string" || v.trim() === "") throw new SpecError(`${where}: "${key}" must be a non-empty string`);
	return v;
}

function num(o: Obj, key: string, where: string, required = true): number | undefined {
	const v = o[key];
	if (v === undefined || v === null) {
		if (required) throw new SpecError(`${where}: "${key}" is required`);
		return undefined;
	}
	if (typeof v !== "number" || !Number.isFinite(v)) throw new SpecError(`${where}: "${key}" must be a number`);
	return v;
}

function optBool(o: Obj, key: string, where: string): boolean | undefined {
	const v = o[key];
	if (v === undefined) return undefined;
	if (typeof v !== "boolean") throw new SpecError(`${where}: "${key}" must be true or false`);
	return v;
}

function validRegex(pattern: string, flags: string | undefined, where: string): void {
	try {
		new RegExp(pattern, flags);
	} catch (err) {
		throw new SpecError(`${where}: invalid regex /${pattern}/${flags ?? ""}: ${msg(err)}`);
	}
}

function checkPath(path: string, where: string): void {
	try {
		parseJsonPath(path);
	} catch (err) {
		throw new SpecError(`${where}: ${msg(err)}`);
	}
}

/** YAML turns an unquoted 2026-12-01 into a Date; accept that and normalise it back. */
function dateString(v: unknown): unknown {
	return v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString().slice(0, 10) : v;
}

/** `Date` rolls 2026-02-30 over to 2 March instead of refusing it, so check that the day survives. */
function isCalendarDate(s: string): boolean {
	if (!DATE_PATTERN.test(s)) return false;
	const d = new Date(`${s}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function parseSource(rawSource: unknown, where: string, keys: KeyReport): SourceRef {
	if (!isObj(rawSource)) throw new SpecError(`${where}: "source" must be an object with url and as_of`);
	const raw = guard(rawSource, SOURCE_KEYS, `${where}.source`, keys);
	const url = str(raw, "url", `${where}.source`) as string;
	if (!/^https?:\/\//.test(url)) throw new SpecError(`${where}.source: url must start with http(s)://`);
	const asOf = dateString(raw["as_of"]);
	if (typeof asOf !== "string" || !isCalendarDate(asOf))
		throw new SpecError(`${where}.source: as_of must be a date written YYYY-MM-DD`);
	// A mistyped year would give the source a negative age, so it would not be flagged as stale until
	// long after it should be. The day of slack covers time zones that are ahead of UTC.
	if (Date.parse(asOf) > Date.now() + DAY_MS)
		throw new SpecError(`${where}.source: as_of ${asOf} is in the future; use the day someone last read the source`);
	const note = str(raw, "note", `${where}.source`, false);
	return { url, as_of: asOf, ...(note ? { note } : {}) };
}

export const GRADER_TYPES = [
	"contains",
	"not_contains",
	"regex",
	"json_path",
	"numeric",
	"tool_ok",
	"probability",
	"llm_judge",
	"http_judge",
] as const;

function threshold(raw: Obj, where: string): number | undefined {
	const t = num(raw, "threshold", where, false);
	if (t !== undefined && (t < 0 || t > 1)) throw new SpecError(`${where}: threshold must be between 0 and 1`);
	return t;
}

export function parseGrader(raw: unknown, where: string, keys?: KeyReport): GraderSpec {
	return KeyReport.scope(keys, (k) => graderSpec(raw, where, k));
}

function graderSpec(rawGrader: unknown, where: string, keys: KeyReport): GraderSpec {
	if (!isObj(rawGrader)) throw new SpecError(`${where}: "grader" must be an object with a type`);
	const type = rawGrader["type"];
	const options = GRADER_OPTION_KEYS[type as keyof typeof GRADER_OPTION_KEYS];
	// An unknown type is reported by the default case below; its other keys mean nothing yet.
	const raw = guard(rawGrader, options ? ["type", "call", ...options] : ["type"], where, keys);
	const call = options ? str(raw, "call", where, false) : undefined;
	const withCall = call ? { call } : {};
	switch (type) {
		case "contains":
		case "not_contains": {
			const value = str(raw, "value", where) as string;
			const cs = optBool(raw, "case_sensitive", where);
			return { type, value, ...(cs !== undefined ? { case_sensitive: cs } : {}), ...withCall };
		}
		case "regex": {
			const pattern = str(raw, "pattern", where) as string;
			const flags = str(raw, "flags", where, false);
			validRegex(pattern, flags, where);
			return { type, pattern, ...(flags ? { flags } : {}), ...withCall };
		}
		case "json_path": {
			const path = str(raw, "path", where) as string;
			checkPath(path, where);
			const expectations = ["equals", "one_of", "matches", "exists"].filter((k) => k in raw);
			if (expectations.length !== 1)
				throw new SpecError(
					`${where}: json_path needs exactly one of equals, one_of, matches, exists (got ${expectations.join(", ") || "none"})`,
				);
			const match = raw["match"];
			if (match !== undefined && match !== "any" && match !== "all")
				throw new SpecError(`${where}: match must be "any" or "all"`);
			const spec: Extract<GraderSpec, { type: "json_path" }> = {
				type,
				path,
				...withCall,
				...(match ? { match } : {}),
			};
			if ("equals" in raw) spec.equals = dateString(raw["equals"]);
			if ("one_of" in raw) {
				if (!Array.isArray(raw["one_of"])) throw new SpecError(`${where}: one_of must be a list`);
				spec.one_of = raw["one_of"].map(dateString);
			}
			if ("matches" in raw) {
				spec.matches = str(raw, "matches", where) as string;
				validRegex(spec.matches, undefined, where);
			}
			if ("exists" in raw) spec.exists = optBool(raw, "exists", where) as boolean;
			return spec;
		}
		case "numeric": {
			const expected = num(raw, "expected", where) as number;
			const tolerance = num(raw, "tolerance", where, false);
			const tolerancePct = num(raw, "tolerance_pct", where, false);
			const path = str(raw, "path", where, false);
			const pattern = str(raw, "pattern", where, false);
			if ((path ? 1 : 0) + (pattern ? 1 : 0) !== 1)
				throw new SpecError(`${where}: numeric needs exactly one of path or pattern`);
			if (pattern) validRegex(pattern, undefined, where);
			if (path) checkPath(path, where);
			if ((tolerance ?? 0) < 0 || (tolerancePct ?? 0) < 0)
				throw new SpecError(`${where}: tolerances cannot be negative`);
			return {
				type,
				expected,
				...(tolerance !== undefined ? { tolerance } : {}),
				...(tolerancePct !== undefined ? { tolerance_pct: tolerancePct } : {}),
				...(path ? { path } : {}),
				...(pattern ? { pattern } : {}),
				...withCall,
			};
		}
		case "tool_ok":
			return { type, ...withCall };
		case "probability": {
			const path = str(raw, "path", where) as string;
			checkPath(path, where);
			const expected = raw["expected"];
			if (typeof expected !== "boolean" && (typeof expected !== "string" || expected === ""))
				throw new SpecError(`${where}: probability needs expected: true, false, or the expected label`);
			const t = threshold(raw, where);
			return { type, path, expected, ...(t !== undefined ? { threshold: t } : {}), ...withCall };
		}
		case "llm_judge":
			return { type, rubric: str(raw, "rubric", where) as string, ...withCall };
		case "http_judge": {
			const question = str(raw, "question", where) as string;
			const expected = optBool(raw, "expected", where);
			const t = threshold(raw, where);
			return {
				type,
				question,
				...(expected !== undefined ? { expected } : {}),
				...(t !== undefined ? { threshold: t } : {}),
				...withCall,
			};
		}
		default:
			throw new SpecError(
				`${where}: unknown grader type ${JSON.stringify(type)} (expected one of ${GRADER_TYPES.join(", ")})`,
			);
	}
}

function parseCall(rawCall: unknown, where: string, keys: KeyReport): CallSpec {
	if (!isObj(rawCall)) throw new SpecError(`${where}: each call must be an object`);
	const raw = guard(rawCall, CALL_KEYS, where, keys);
	const id = str(raw, "id", where) as string;
	if (!ID_PATTERN.test(id)) throw new SpecError(`${where}: call id "${id}" has invalid characters`);
	const tool = str(raw, "tool", where) as string;
	const args = raw["args"] ?? {};
	if (!isObj(args)) throw new SpecError(`${where}: args must be an object`);
	return { id, tool, args };
}

function parseCheck(rawCheck: unknown, where: string, callIds: Set<string>, keys: KeyReport): CheckSpec {
	if (!isObj(rawCheck)) throw new SpecError(`${where}: each check must be an object`);
	const raw = guard(rawCheck, CHECK_KEYS, where, keys);
	const id = str(raw, "id", where) as string;
	const at = `${where} (check ${id})`;
	const fact = str(raw, "fact", at) as string;
	const source = parseSource(raw["source"], at, keys);
	const grader = graderSpec(raw["grader"], `${at}.grader`, keys);
	if ("call" in grader && grader.call && !callIds.has(grader.call))
		throw new SpecError(`${at}.grader: call "${grader.call}" is not one of this case's calls`);
	const isPath =
		grader.type === "json_path" || grader.type === "probability" || (grader.type === "numeric" && grader.path);
	if (isPath && callIds.size > 1 && !grader.call)
		throw new SpecError(`${at}.grader: a path grader must name its call when the case makes several calls`);
	return { id, fact, source, grader };
}

/** Validate one parsed case document. */
export function parseCase(raw: unknown, file = "<case>", keys?: KeyReport): CaseSpec {
	return KeyReport.scope(keys, (k) => caseSpec(raw, file, k));
}

function caseSpec(rawCase: unknown, file: string, keys: KeyReport): CaseSpec {
	if (!isObj(rawCase)) throw new SpecError(`${file}: a case must be a mapping`);
	keys.file = file;
	const raw = guard(rawCase, CASE_KEYS, file, keys);
	const id = str(raw, "id", file) as string;
	if (!ID_PATTERN.test(id)) throw new SpecError(`${file}: case id "${id}" has invalid characters`);
	const where = `${file} (case ${id})`;
	const title = str(raw, "title", where) as string;
	const task = str(raw, "task", where) as string;
	const rawCalls = raw["calls"] ?? [];
	if (!Array.isArray(rawCalls)) throw new SpecError(`${where}: "calls" must be a list`);
	const calls = rawCalls.map((c, i) => parseCall(c, `${where}.calls[${i}]`, keys));
	const callIds = new Set<string>();
	for (const c of calls) {
		if (callIds.has(c.id)) throw new SpecError(`${where}: duplicate call id "${c.id}"`);
		callIds.add(c.id);
	}
	const rawChecks = raw["checks"];
	if (!Array.isArray(rawChecks) || rawChecks.length === 0)
		throw new SpecError(`${where}: "checks" must be a non-empty list`);
	const checks = rawChecks.map((c, i) => parseCheck(c, `${where}.checks[${i}]`, callIds, keys));
	const checkIds = new Set<string>();
	for (const c of checks) {
		if (checkIds.has(c.id)) throw new SpecError(`${where}: duplicate check id "${c.id}"`);
		checkIds.add(c.id);
	}
	const tags = raw["tags"];
	if (tags !== undefined && (!Array.isArray(tags) || tags.some((t) => typeof t !== "string")))
		throw new SpecError(`${where}: tags must be a list of strings`);
	const vars = raw["vars"];
	if (vars !== undefined) {
		if (!isObj(vars)) throw new SpecError(`${where}: vars must be a mapping of name -> value`);
		for (const [k, v] of Object.entries(vars)) {
			if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k)) throw new SpecError(`${where}: var name "${k}" has invalid characters`);
			const dv = dateString(v);
			if (typeof dv !== "string" && typeof dv !== "number" && typeof dv !== "boolean")
				throw new SpecError(`${where}: var "${k}" must be a string, number or boolean`);
			vars[k] = dv;
		}
	}
	return {
		id,
		title,
		task,
		calls,
		checks,
		...(tags ? { tags: tags as string[] } : {}),
		...(vars ? { vars: vars as Record<string, VarValue> } : {}),
		file,
	};
}

/** Expand files and directories into case files (sorted, non-recursive into hidden dirs). */
export function findCaseFiles(paths: string[]): string[] {
	const out: string[] = [];
	const walk = (p: string): void => {
		const st = statSync(p);
		if (st.isDirectory()) {
			for (const name of readdirSync(p).sort()) {
				if (name.startsWith(".")) continue;
				walk(join(p, name));
			}
		} else if (CASE_EXTENSIONS.has(extname(p).toLowerCase())) out.push(p);
	};
	for (const p of paths) {
		if (!existsSync(p)) throw new SpecError(`${p}: no such file or directory`);
		walk(p);
	}
	return out;
}

/** Load every case under the given paths; case ids must be unique across the suite. */
export function loadCases(paths: string[], keys?: KeyReport): CaseSpec[] {
	return KeyReport.scope(keys, (k) => casesFrom(paths, k));
}

function casesFrom(paths: string[], keys: KeyReport): CaseSpec[] {
	const cases = findCaseFiles(paths).map((f) => caseSpec(parseDocument(readFileSync(f, "utf8"), f), f, keys));
	if (cases.length === 0) throw new SpecError(`no case files found in ${paths.join(", ")}`);
	const seen = new Map<string, string>();
	for (const c of cases) {
		const prev = seen.get(c.id);
		if (prev) throw new SpecError(`duplicate case id "${c.id}" in ${prev} and ${c.file}`);
		seen.set(c.id, c.file ?? "");
	}
	return cases;
}

export function parseBaseline(raw: unknown, file = "<baseline>", keys?: KeyReport): BaselineFile {
	return KeyReport.scope(keys, (k) => baselineFile(raw, file, k));
}

function baselineFile(rawBaseline: unknown, file: string, keys: KeyReport): BaselineFile {
	if (!isObj(rawBaseline)) throw new SpecError(`${file}: a baseline file must be a mapping`);
	keys.file = file;
	const raw = guard(rawBaseline, BASELINE_KEYS, file, keys);
	const label = str(raw, "label", file) as string;
	const answers = raw["answers"];
	if (!isObj(answers)) throw new SpecError(`${file}: "answers" must map case ids to answer text`);
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(answers)) {
		if (typeof v !== "string") throw new SpecError(`${file}: answer for "${k}" must be text`);
		out[k] = v;
	}
	const model = str(raw, "model", file, false);
	const recorded = dateString(raw["recorded_at"]);
	const notes = str(raw, "notes", file, false);
	return {
		label,
		answers: out,
		...(model ? { model } : {}),
		...(typeof recorded === "string" ? { recorded_at: recorded } : {}),
		...(notes ? { notes } : {}),
	};
}

export function loadBaseline(file: string, keys?: KeyReport): BaselineFile {
	return parseBaseline(parseDocument(readFileSync(file, "utf8"), file), file, keys);
}

export interface KnownFailure {
	/** `<case id>/<check id>` */
	key: string;
	reason: string;
}

export function parseKnownFailures(raw: unknown, file = "<known failures>", keys?: KeyReport): KnownFailure[] {
	return KeyReport.scope(keys, (k) => knownFailures(raw, file, k));
}

function knownFailures(raw: unknown, file: string, keys: KeyReport): KnownFailure[] {
	keys.file = file;
	const list = isObj(raw) ? guard(raw, KNOWN_FAILURES_KEYS, file, keys)["known_failures"] : raw;
	if (!Array.isArray(list)) throw new SpecError(`${file}: expected a known_failures list`);
	const seen = new Set<string>();
	return list.map((entry, i) => {
		const where = `${file}: known_failures[${i}]`;
		if (!isObj(entry)) throw new SpecError(`${where} must be an object with key and reason`);
		const k = guard(entry, KNOWN_FAILURE_KEYS, where, keys);
		const key = str(k, "key", where) as string;
		if (!/^[^/]+\/[^/]+$/.test(key)) throw new SpecError(`${where}: key must be <case>/<check>`);
		const reason = str(k, "reason", where) as string;
		if (seen.has(key)) throw new SpecError(`${where}: duplicate key ${key}`);
		seen.add(key);
		return { key, reason };
	});
}

export function loadKnownFailures(file: string, keys?: KeyReport): KnownFailure[] {
	return parseKnownFailures(parseDocument(readFileSync(file, "utf8"), file), file, keys);
}

/**
 * Throw when a known-failures entry names no check in the suite: it was misspelled, or its case or check
 * was renamed or removed. Such an entry accepts nothing, though the list says a failure is accepted.
 * Pass every case of the suite; with only some of them, good entries would look wrong.
 */
export function assertKnownFailuresMatch(known: KnownFailure[], cases: CaseSpec[], file = "<known failures>"): void {
	const keys = cases.flatMap((c) => c.checks.map((ch) => `${c.id}/${ch.id}`));
	const stray = known.filter((k) => !keys.includes(k.key));
	if (stray.length === 0) return;
	const lines = stray.map((k) => {
		const near = suggestKey(k.key, keys);
		return `  ${k.key}${near ? `; did you mean \`${near}\`?` : ""}`;
	});
	throw new SpecError(
		`${file}: ${stray.length} known failure(s) name no check in the suite, so they accept nothing. Fix the key or remove the entry:\n${lines.join("\n")}`,
	);
}

export interface SuiteConfig {
	name: string;
	/** Directory the config lives in; relative paths resolve against it. */
	dir: string;
	/** What gets put on the stand, in scorecard column order. */
	targets: TargetSpec[];
	/** The target the CI gate judges (default: the first). */
	gate?: string;
	/** Processes started before the run and stopped after it. */
	start: StartSpec[];
	httpJudge?: HttpJudgeSpec;
	/** Extra env var names whose values are redacted from every output. */
	redactEnv?: string[];
	/** Shorthand form: the MCP server (also present in targets as "product"). */
	server?: ServerSpec;
	cases: string[];
	/** Shorthand form: the baseline file (also present in targets as "baseline"). */
	baseline?: string;
	knownFailures?: string;
	maxSourceAgeDays?: number;
	/** Extra attempts after a transient HTTP failure (default 2; 0 turns retries off). */
	retries?: number;
	/** Cases put to the targets at once (default 1). */
	concurrency?: number;
	/** Unknown keys in suite files are warnings, not errors (`allow_unknown_keys: true`). */
	allowUnknownKeys?: boolean;
	probe?: {
		skip?: string[];
		maxBytes?: number;
		maxTokens?: number;
	};
}

export const CONFIG_NAMES = ["witnessbox.yaml", "witnessbox.yml", "witnessbox.json"];

/** Find a suite config: the path itself if it is a file, or a witnessbox.{yaml,yml,json} inside it. */
export function findConfig(path: string): string | null {
	if (!existsSync(path)) return null;
	if (statSync(path).isFile()) return CONFIG_NAMES.some((n) => path.endsWith(n)) ? path : null;
	for (const n of CONFIG_NAMES) {
		const p = join(path, n);
		if (existsSync(p)) return p;
	}
	return null;
}

export function parseServer(raw: unknown, where: string, baseDir: string, keys?: KeyReport): ServerSpec {
	return KeyReport.scope(keys, (k) => serverSpec(raw, where, baseDir, k));
}

function serverSpec(rawServer: unknown, where: string, baseDir: string, keys: KeyReport): ServerSpec {
	if (!isObj(rawServer)) throw new SpecError(`${where}: server must have either stdio or http`);
	const raw = guard(rawServer, SERVER_KEYS, where, keys);
	if (isObj(raw["stdio"])) {
		const s = guard(raw["stdio"], STDIO_KEYS, `${where}.stdio`, keys);
		const command = str(s, "command", `${where}.stdio`) as string;
		const args = s["args"] ?? [];
		if (!Array.isArray(args) || args.some((a) => typeof a !== "string"))
			throw new SpecError(`${where}.stdio: args must be a list of strings`);
		const env = strMap(s["env"], `${where}.stdio.env`);
		const cwd = str(s, "cwd", `${where}.stdio`, false);
		return {
			kind: "stdio",
			command,
			args: args as string[],
			cwd: cwd ? resolve(baseDir, cwd) : baseDir,
			...(env ? { env } : {}),
		};
	}
	if (isObj(raw["http"])) {
		const h = guard(raw["http"], SERVER_HTTP_KEYS, `${where}.http`, keys);
		const url = str(h, "url", `${where}.http`) as string;
		if (!/^https?:\/\//.test(url)) throw new SpecError(`${where}.http: url must start with http(s)://`);
		const bearerEnv = str(h, "bearer_env", `${where}.http`, false);
		const headers = strMap(h["headers"], `${where}.http.headers`);
		return {
			kind: "http",
			url,
			...(bearerEnv ? { bearerEnv } : {}),
			...(headers ? { headers } : {}),
		};
	}
	throw new SpecError(`${where}: server must have either stdio or http`);
}

/**
 * Header or env values as text. String() turns any value into something, so a blank would be sent as
 * "null", a mapping as "[object Object]" and a long numeric id with its last digits rounded off.
 */
function strMap(v: unknown, where: string): Record<string, string> | undefined {
	if (v === undefined) return undefined;
	if (!isObj(v)) throw new SpecError(`${where} must be a mapping`);
	const out: Record<string, string> = {};
	for (const [k, x] of Object.entries(v)) {
		if (x === null) throw new SpecError(`${where}.${k} is blank; give it a value, or write "" to send an empty one`);
		if (typeof x === "object") throw new SpecError(`${where}.${k} must be text, not a list or a mapping`);
		if (typeof x === "number" && Number.isInteger(x) && !Number.isSafeInteger(x))
			throw new SpecError(`${where}.${k} is too long to read as a number without losing digits; put it in quotes`);
		out[k] = String(x);
	}
	return out;
}

function strList(v: unknown, where: string): string[] {
	if (!Array.isArray(v) || v.length === 0 || v.some((a) => typeof a !== "string" || a === ""))
		throw new SpecError(`${where} must be a non-empty list of strings`);
	return v as string[];
}

function wrap<T>(where: string, fn: () => T): T {
	try {
		return fn();
	} catch (err) {
		if (err instanceof SpecError) throw err;
		throw new SpecError(`${where}: ${msg(err)}`);
	}
}

const CASE_PLACEHOLDERS = ["task", "id", "title", "vars"];

export function parseHttpRequest(
	rawRequest: Obj,
	where: string,
	placeholders: readonly string[],
	extraKeys: readonly string[] = [],
	keys?: KeyReport,
): HttpRequestSpec {
	return KeyReport.scope(keys, (k) => {
		const raw = guard(rawRequest, [...HTTP_REQUEST_KEYS, ...extraKeys], where, k);
		return httpRequest(raw, where, placeholders);
	});
}

function httpRequest(raw: Obj, where: string, placeholders: readonly string[]): HttpRequestSpec {
	const url = str(raw, "url", where) as string;
	if (!/^https?:\/\//.test(url)) throw new SpecError(`${where}: url must start with http(s)://`);
	const body = raw["body"];
	const method = (str(raw, "method", where, false) ?? (body !== undefined ? "POST" : "GET")).toUpperCase();
	if (body !== undefined && (method === "GET" || method === "HEAD"))
		throw new SpecError(`${where}: a ${method} request cannot have a body`);
	const headers = strMap(raw["headers"], `${where}.headers`) ?? {};
	for (const [k, v] of Object.entries(headers))
		if (/\{\{/.test(v))
			throw new SpecError(`${where}.headers.${k}: placeholders are not allowed in headers (use \${ENV})`);
	if (typeof body === "string" && /\$\{[A-Za-z_]/.test(body))
		throw new SpecError(`${where}.body: \${ENV} references are only allowed in url and headers`);
	if (body !== undefined && typeof body !== "string" && !isObj(body) && !Array.isArray(body))
		throw new SpecError(`${where}.body must be a mapping, a list or a string`);
	wrap(where, () => checkPlaceholders([url, body], placeholders, where));
	const timeoutMs = num(raw, "timeout_ms", where, false);
	return {
		url,
		method,
		headers,
		...(body !== undefined ? { body } : {}),
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
	};
}

const TARGET_KINDS = ["mcp", "http", "command", "file"] as const;

export function parseTarget(raw: unknown, where: string, baseDir: string, keys?: KeyReport): TargetSpec {
	return KeyReport.scope(keys, (k) => targetSpec(raw, where, baseDir, k));
}

function targetSpec(rawTarget: unknown, where: string, baseDir: string, keys: KeyReport): TargetSpec {
	if (!isObj(rawTarget))
		throw new SpecError(`${where}: a target must be a mapping with a name and one of ${TARGET_KINDS.join(", ")}`);
	const raw = guard(rawTarget, TARGET_KEYS, where, keys);
	const name = str(raw, "name", where) as string;
	if (!ID_PATTERN.test(name)) throw new SpecError(`${where}: target name "${name}" has invalid characters`);
	const at = `${where} (target ${name})`;
	const kinds = TARGET_KINDS.filter((k) => raw[k] !== undefined);
	if (kinds.length !== 1)
		throw new SpecError(`${at}: needs exactly one of ${TARGET_KINDS.join(", ")} (got ${kinds.join(", ") || "none"})`);
	const label = str(raw, "label", at, false);
	const base = { name, ...(label ? { label } : {}) };
	const kind = kinds[0] as (typeof TARGET_KINDS)[number];
	const body = raw[kind];
	switch (kind) {
		case "mcp":
			return { ...base, kind, server: serverSpec(body, `${at}.mcp`, baseDir, keys) };
		case "http": {
			if (!isObj(body)) throw new SpecError(`${at}.http must be a mapping`);
			const http = guard(body, [...HTTP_REQUEST_KEYS, "extract"], `${at}.http`, keys);
			const request = httpRequest(http, `${at}.http`, CASE_PLACEHOLDERS);
			const extract = str(http, "extract", `${at}.http`, false);
			if (extract) checkPath(extract, `${at}.http.extract`);
			return { ...base, kind, request, ...(extract ? { extract } : {}) };
		}
		case "command": {
			if (!isObj(body)) throw new SpecError(`${at}.command must be a mapping with argv`);
			const w = `${at}.command`;
			const cmd = guard(body, COMMAND_KEYS, w, keys);
			const argv = strList(cmd["argv"], `${w}.argv`);
			const stdin = cmd["stdin"];
			if (stdin !== undefined && typeof stdin !== "string") throw new SpecError(`${w}.stdin must be a string`);
			wrap(w, () => checkPlaceholders([argv, stdin], CASE_PLACEHOLDERS, w));
			if (/\{\{/.test(argv[0] as string))
				throw new SpecError(`${w}.argv: the program (argv[0]) cannot be a placeholder`);
			const env = strMap(cmd["env"], `${w}.env`);
			const cwd = str(cmd, "cwd", w, false);
			const timeoutMs = num(cmd, "timeout_ms", w, false);
			const extract = str(cmd, "extract", w, false);
			if (extract) checkPath(extract, `${w}.extract`);
			return {
				...base,
				kind,
				argv,
				...(stdin !== undefined ? { stdin } : {}),
				cwd: cwd ? resolve(baseDir, cwd) : baseDir,
				...(env ? { env } : {}),
				...(timeoutMs !== undefined ? { timeoutMs } : {}),
				...(extract ? { extract } : {}),
			};
		}
		case "file": {
			if (typeof body !== "string" || body === "")
				throw new SpecError(`${at}.file must be the path of an answers file`);
			return { ...base, kind, path: isAbsolute(body) ? body : resolve(baseDir, body) };
		}
	}
}

function parseStart(rawStart: unknown, where: string, baseDir: string, keys: KeyReport): StartSpec {
	if (!isObj(rawStart)) throw new SpecError(`${where} must be a mapping with argv`);
	const raw = guard(rawStart, START_KEYS, where, keys);
	const argv = strList(raw["argv"], `${where}.argv`);
	const cwd = str(raw, "cwd", where, false);
	const env = strMap(raw["env"], `${where}.env`);
	const waitFor = str(raw, "wait_for", where, false);
	if (waitFor && !/^https?:\/\//.test(waitFor)) throw new SpecError(`${where}: wait_for must be an http(s) URL`);
	const timeoutMs = num(raw, "timeout_ms", where, false);
	return {
		argv,
		cwd: cwd ? resolve(baseDir, cwd) : baseDir,
		...(env ? { env } : {}),
		...(waitFor ? { waitFor } : {}),
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
	};
}

export function parseHttpJudge(raw: unknown, where: string, keys?: KeyReport): HttpJudgeSpec {
	return KeyReport.scope(keys, (k) => httpJudgeSpec(raw, where, k));
}

function httpJudgeSpec(rawJudge: unknown, where: string, keys: KeyReport): HttpJudgeSpec {
	if (!isObj(rawJudge)) throw new SpecError(`${where} must be a mapping`);
	const raw = guard(rawJudge, [...HTTP_REQUEST_KEYS, "probability", "threshold"], where, keys);
	const request = httpRequest(raw, where, ["answer", "question", "task", "fact"]);
	const probability = str(raw, "probability", where) as string;
	checkPath(probability, `${where}.probability`);
	const t = threshold(raw, where);
	return { request, probability, ...(t !== undefined ? { threshold: t } : {}) };
}

/**
 * Load a suite config. Unknown keys are an error unless `allow_unknown_keys: true` is set in the
 * file (or `keys` already allows them, as `--allow-unknown-keys` does): then they are warnings.
 * Pass one `KeyReport` through every loader of a command to get all unknown keys in one pass.
 */
export function loadConfig(file: string, keys?: KeyReport): SuiteConfig {
	return KeyReport.scope(keys, (k) => configFrom(file, k));
}

function configFrom(file: string, keys: KeyReport): SuiteConfig {
	const rawConfig = parseDocument(readFileSync(file, "utf8"), file);
	if (!isObj(rawConfig)) throw new SpecError(`${file}: config must be a mapping`);
	keys.file = file;
	const raw = guard(rawConfig, CONFIG_KEYS, file, keys);
	const allowUnknownKeys = optBool(raw, "allow_unknown_keys", file);
	if (allowUnknownKeys) keys.allow = true;
	const dir = dirname(resolve(file));
	const abs = (p: string): string => (isAbsolute(p) ? p : resolve(dir, p));
	const casesRaw = raw["cases"] ?? "cases";
	const casesList = Array.isArray(casesRaw) ? casesRaw : [casesRaw];
	if (casesList.some((c) => typeof c !== "string"))
		throw new SpecError(`${file}: cases must be a path or a list of paths`);
	const name = str(raw, "name", file, false) ?? dir.split(/[\\/]/).pop() ?? "suite";
	const baseline = str(raw, "baseline", file, false);
	const known = str(raw, "known_failures", file, false);
	const maxAge = num(raw, "max_source_age_days", file, false);
	const retries = num(raw, "retries", file, false);
	if (retries !== undefined && (!Number.isInteger(retries) || retries < 0))
		throw new SpecError(`${file}: "retries" must be a whole number, 0 or more`);
	const concurrency = num(raw, "concurrency", file, false);
	if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1))
		throw new SpecError(`${file}: "concurrency" must be a whole number, 1 or more`);
	const probeRaw = raw["probe"];
	let probe: SuiteConfig["probe"];
	if (probeRaw !== undefined) {
		if (!isObj(probeRaw)) throw new SpecError(`${file}: probe must be a mapping`);
		const pr = guard(probeRaw, PROBE_KEYS, `${file}: probe`, keys);
		const skip = pr["skip"];
		if (skip !== undefined && (!Array.isArray(skip) || skip.some((s) => typeof s !== "string")))
			throw new SpecError(`${file}: probe.skip must be a list of tool names`);
		const maxBytes = num(pr, "max_bytes", `${file}: probe`, false);
		const maxTokens = num(pr, "max_tokens", `${file}: probe`, false);
		probe = {
			...(skip ? { skip: skip as string[] } : {}),
			...(maxBytes !== undefined ? { maxBytes } : {}),
			...(maxTokens !== undefined ? { maxTokens } : {}),
		};
	}
	const server = raw["server"] !== undefined ? serverSpec(raw["server"], `${file}: server`, dir, keys) : undefined;
	const targets: TargetSpec[] = [];
	if (raw["targets"] !== undefined) {
		if (server || baseline)
			throw new SpecError(`${file}: use either targets, or the server/baseline shorthand, not both`);
		const list = raw["targets"];
		if (!Array.isArray(list) || list.length === 0) throw new SpecError(`${file}: targets must be a non-empty list`);
		list.forEach((t, i) => {
			targets.push(targetSpec(t, `${file}: targets[${i}]`, dir, keys));
		});
		const seen = new Set<string>();
		for (const t of targets) {
			if (seen.has(t.name)) throw new SpecError(`${file}: duplicate target name "${t.name}"`);
			seen.add(t.name);
		}
	} else {
		if (server) targets.push({ name: "product", kind: "mcp", server });
		if (baseline) targets.push({ name: "baseline", kind: "file", path: abs(baseline) });
	}
	const gate = str(raw, "gate", file, false);
	if (gate && !targets.some((t) => t.name === gate))
		throw new SpecError(`${file}: gate "${gate}" is not one of the targets (${targets.map((t) => t.name).join(", ")})`);
	const startRaw = raw["start"] ?? [];
	if (!Array.isArray(startRaw)) throw new SpecError(`${file}: start must be a list of processes`);
	const start = startRaw.map((s, i) => parseStart(s, `${file}: start[${i}]`, dir, keys));
	const httpJudge =
		raw["http_judge"] !== undefined ? httpJudgeSpec(raw["http_judge"], `${file}: http_judge`, keys) : undefined;
	const redactEnv = raw["redact_env"];
	if (redactEnv !== undefined && (!Array.isArray(redactEnv) || redactEnv.some((r) => typeof r !== "string")))
		throw new SpecError(`${file}: redact_env must be a list of env var names`);
	return {
		name,
		dir,
		targets,
		...(gate ? { gate } : {}),
		start,
		...(httpJudge ? { httpJudge } : {}),
		...(redactEnv ? { redactEnv: redactEnv as string[] } : {}),
		...(server ? { server } : {}),
		cases: (casesList as string[]).map(abs),
		...(baseline ? { baseline: abs(baseline) } : {}),
		...(known ? { knownFailures: abs(known) } : {}),
		...(maxAge !== undefined ? { maxSourceAgeDays: maxAge } : {}),
		...(retries !== undefined ? { retries } : {}),
		...(concurrency !== undefined ? { concurrency } : {}),
		...(allowUnknownKeys !== undefined ? { allowUnknownKeys } : {}),
		...(probe ? { probe } : {}),
	};
}
