/**
 * Loading and validating case files, baseline answer files and suite configs.
 *
 * Validation is hand-written on purpose: the error messages name the file, the case and
 * the field, so a broken case fails loudly at load time instead of scoring as a silent pass.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { parseJsonPath } from "./jsonpath.js";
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

export class SpecError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SpecError";
	}
}

const CASE_EXTENSIONS = new Set([".yaml", ".yml", ".json"]);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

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

function parseSource(raw: unknown, where: string): SourceRef {
	if (!isObj(raw)) throw new SpecError(`${where}: "source" must be an object with url and as_of`);
	const url = str(raw, "url", `${where}.source`) as string;
	if (!/^https?:\/\//.test(url)) throw new SpecError(`${where}.source: url must start with http(s)://`);
	const asOf = dateString(raw["as_of"]);
	if (typeof asOf !== "string" || !DATE_PATTERN.test(asOf) || Number.isNaN(Date.parse(asOf)))
		throw new SpecError(`${where}.source: as_of must be a date written YYYY-MM-DD`);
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

export function parseGrader(raw: unknown, where: string): GraderSpec {
	if (!isObj(raw)) throw new SpecError(`${where}: "grader" must be an object with a type`);
	const type = raw["type"];
	const call = str(raw, "call", where, false);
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

function parseCall(raw: unknown, where: string): CallSpec {
	if (!isObj(raw)) throw new SpecError(`${where}: each call must be an object`);
	const id = str(raw, "id", where) as string;
	if (!ID_PATTERN.test(id)) throw new SpecError(`${where}: call id "${id}" has invalid characters`);
	const tool = str(raw, "tool", where) as string;
	const args = raw["args"] ?? {};
	if (!isObj(args)) throw new SpecError(`${where}: args must be an object`);
	return { id, tool, args };
}

function parseCheck(raw: unknown, where: string, callIds: Set<string>): CheckSpec {
	if (!isObj(raw)) throw new SpecError(`${where}: each check must be an object`);
	const id = str(raw, "id", where) as string;
	const at = `${where} (check ${id})`;
	const fact = str(raw, "fact", at) as string;
	const source = parseSource(raw["source"], at);
	const grader = parseGrader(raw["grader"], `${at}.grader`);
	if ("call" in grader && grader.call && !callIds.has(grader.call))
		throw new SpecError(`${at}.grader: call "${grader.call}" is not one of this case's calls`);
	const isPath =
		grader.type === "json_path" || grader.type === "probability" || (grader.type === "numeric" && grader.path);
	if (isPath && callIds.size > 1 && !grader.call)
		throw new SpecError(`${at}.grader: a path grader must name its call when the case makes several calls`);
	return { id, fact, source, grader };
}

/** Validate one parsed case document. */
export function parseCase(raw: unknown, file = "<case>"): CaseSpec {
	if (!isObj(raw)) throw new SpecError(`${file}: a case must be a mapping`);
	const id = str(raw, "id", file) as string;
	if (!ID_PATTERN.test(id)) throw new SpecError(`${file}: case id "${id}" has invalid characters`);
	const where = `${file} (case ${id})`;
	const title = str(raw, "title", where) as string;
	const task = str(raw, "task", where) as string;
	const rawCalls = raw["calls"] ?? [];
	if (!Array.isArray(rawCalls)) throw new SpecError(`${where}: "calls" must be a list`);
	const calls = rawCalls.map((c, i) => parseCall(c, `${where}.calls[${i}]`));
	const callIds = new Set<string>();
	for (const c of calls) {
		if (callIds.has(c.id)) throw new SpecError(`${where}: duplicate call id "${c.id}"`);
		callIds.add(c.id);
	}
	const rawChecks = raw["checks"];
	if (!Array.isArray(rawChecks) || rawChecks.length === 0)
		throw new SpecError(`${where}: "checks" must be a non-empty list`);
	const checks = rawChecks.map((c, i) => parseCheck(c, `${where}.checks[${i}]`, callIds));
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
export function loadCases(paths: string[]): CaseSpec[] {
	const cases = findCaseFiles(paths).map((f) => parseCase(parseDocument(readFileSync(f, "utf8"), f), f));
	if (cases.length === 0) throw new SpecError(`no case files found in ${paths.join(", ")}`);
	const seen = new Map<string, string>();
	for (const c of cases) {
		const prev = seen.get(c.id);
		if (prev) throw new SpecError(`duplicate case id "${c.id}" in ${prev} and ${c.file}`);
		seen.set(c.id, c.file ?? "");
	}
	return cases;
}

export function parseBaseline(raw: unknown, file = "<baseline>"): BaselineFile {
	if (!isObj(raw)) throw new SpecError(`${file}: a baseline file must be a mapping`);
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

export function loadBaseline(file: string): BaselineFile {
	return parseBaseline(parseDocument(readFileSync(file, "utf8"), file), file);
}

export interface KnownFailure {
	/** `<case id>/<check id>` */
	key: string;
	reason: string;
}

export function parseKnownFailures(raw: unknown, file = "<known failures>"): KnownFailure[] {
	const list = isObj(raw) ? raw["known_failures"] : raw;
	if (!Array.isArray(list)) throw new SpecError(`${file}: expected a known_failures list`);
	const seen = new Set<string>();
	return list.map((k, i) => {
		const where = `${file}: known_failures[${i}]`;
		if (!isObj(k)) throw new SpecError(`${where} must be an object with key and reason`);
		const key = str(k, "key", where) as string;
		if (!/^[^/]+\/[^/]+$/.test(key)) throw new SpecError(`${where}: key must be <case>/<check>`);
		const reason = str(k, "reason", where) as string;
		if (seen.has(key)) throw new SpecError(`${where}: duplicate key ${key}`);
		seen.add(key);
		return { key, reason };
	});
}

export function loadKnownFailures(file: string): KnownFailure[] {
	return parseKnownFailures(parseDocument(readFileSync(file, "utf8"), file), file);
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

export function parseServer(raw: unknown, where: string, baseDir: string): ServerSpec {
	if (!isObj(raw)) throw new SpecError(`${where}: server must have either stdio or http`);
	if (isObj(raw["stdio"])) {
		const s = raw["stdio"];
		const command = str(s, "command", `${where}.stdio`) as string;
		const args = s["args"] ?? [];
		if (!Array.isArray(args) || args.some((a) => typeof a !== "string"))
			throw new SpecError(`${where}.stdio: args must be a list of strings`);
		const env = s["env"];
		if (env !== undefined && !isObj(env)) throw new SpecError(`${where}.stdio: env must be a mapping`);
		const cwd = str(s, "cwd", `${where}.stdio`, false);
		return {
			kind: "stdio",
			command,
			args: args as string[],
			cwd: cwd ? resolve(baseDir, cwd) : baseDir,
			...(env ? { env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v)])) } : {}),
		};
	}
	if (isObj(raw["http"])) {
		const h = raw["http"];
		const url = str(h, "url", `${where}.http`) as string;
		if (!/^https?:\/\//.test(url)) throw new SpecError(`${where}.http: url must start with http(s)://`);
		const bearerEnv = str(h, "bearer_env", `${where}.http`, false);
		const headers = h["headers"];
		if (headers !== undefined && !isObj(headers)) throw new SpecError(`${where}.http: headers must be a mapping`);
		return {
			kind: "http",
			url,
			...(bearerEnv ? { bearerEnv } : {}),
			...(headers ? { headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)])) } : {}),
		};
	}
	throw new SpecError(`${where}: server must have either stdio or http`);
}

function strMap(v: unknown, where: string): Record<string, string> | undefined {
	if (v === undefined) return undefined;
	if (!isObj(v)) throw new SpecError(`${where} must be a mapping`);
	return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]));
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

export function parseHttpRequest(raw: Obj, where: string, placeholders: readonly string[]): HttpRequestSpec {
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

export function parseTarget(raw: unknown, where: string, baseDir: string): TargetSpec {
	if (!isObj(raw))
		throw new SpecError(`${where}: a target must be a mapping with a name and one of ${TARGET_KINDS.join(", ")}`);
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
			return { ...base, kind, server: parseServer(body, `${at}.mcp`, baseDir) };
		case "http": {
			if (!isObj(body)) throw new SpecError(`${at}.http must be a mapping`);
			const request = parseHttpRequest(body, `${at}.http`, CASE_PLACEHOLDERS);
			const extract = str(body, "extract", `${at}.http`, false);
			if (extract) checkPath(extract, `${at}.http.extract`);
			return { ...base, kind, request, ...(extract ? { extract } : {}) };
		}
		case "command": {
			if (!isObj(body)) throw new SpecError(`${at}.command must be a mapping with argv`);
			const w = `${at}.command`;
			const argv = strList(body["argv"], `${w}.argv`);
			const stdin = body["stdin"];
			if (stdin !== undefined && typeof stdin !== "string") throw new SpecError(`${w}.stdin must be a string`);
			wrap(w, () => checkPlaceholders([argv, stdin], CASE_PLACEHOLDERS, w));
			if (/\{\{/.test(argv[0] as string))
				throw new SpecError(`${w}.argv: the program (argv[0]) cannot be a placeholder`);
			const env = strMap(body["env"], `${w}.env`);
			const cwd = str(body, "cwd", w, false);
			const timeoutMs = num(body, "timeout_ms", w, false);
			const extract = str(body, "extract", w, false);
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

function parseStart(raw: unknown, where: string, baseDir: string): StartSpec {
	if (!isObj(raw)) throw new SpecError(`${where} must be a mapping with argv`);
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

export function parseHttpJudge(raw: unknown, where: string): HttpJudgeSpec {
	if (!isObj(raw)) throw new SpecError(`${where} must be a mapping`);
	const request = parseHttpRequest(raw, where, ["answer", "question", "task", "fact"]);
	const probability = str(raw, "probability", where) as string;
	checkPath(probability, `${where}.probability`);
	const t = threshold(raw, where);
	return { request, probability, ...(t !== undefined ? { threshold: t } : {}) };
}

export function loadConfig(file: string): SuiteConfig {
	const raw = parseDocument(readFileSync(file, "utf8"), file);
	if (!isObj(raw)) throw new SpecError(`${file}: config must be a mapping`);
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
		const skip = probeRaw["skip"];
		if (skip !== undefined && (!Array.isArray(skip) || skip.some((s) => typeof s !== "string")))
			throw new SpecError(`${file}: probe.skip must be a list of tool names`);
		const maxBytes = num(probeRaw, "max_bytes", `${file}: probe`, false);
		const maxTokens = num(probeRaw, "max_tokens", `${file}: probe`, false);
		probe = {
			...(skip ? { skip: skip as string[] } : {}),
			...(maxBytes !== undefined ? { maxBytes } : {}),
			...(maxTokens !== undefined ? { maxTokens } : {}),
		};
	}
	const server = raw["server"] !== undefined ? parseServer(raw["server"], `${file}: server`, dir) : undefined;
	const targets: TargetSpec[] = [];
	if (raw["targets"] !== undefined) {
		if (server || baseline)
			throw new SpecError(`${file}: use either targets, or the server/baseline shorthand, not both`);
		const list = raw["targets"];
		if (!Array.isArray(list) || list.length === 0) throw new SpecError(`${file}: targets must be a non-empty list`);
		list.forEach((t, i) => {
			targets.push(parseTarget(t, `${file}: targets[${i}]`, dir));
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
	const start = startRaw.map((s, i) => parseStart(s, `${file}: start[${i}]`, dir));
	const httpJudge =
		raw["http_judge"] !== undefined ? parseHttpJudge(raw["http_judge"], `${file}: http_judge`) : undefined;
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
		...(probe ? { probe } : {}),
	};
}
