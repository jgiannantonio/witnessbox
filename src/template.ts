/**
 * Templates for requests and commands.
 *
 *   {{name}}   a value from the run: for targets {{task}}, {{id}}, {{title}} and {{vars.<name>}} (the
 *              case's vars); for the http_judge grader {{answer}}, {{question}}, {{task}}, {{fact}}.
 *   ${NAME}    an environment variable, read at run time. Every referenced variable is treated as a
 *              secret: its value is redacted from all output, and an unset one blocks the run (exit 3).
 *
 * Env references are allowed only in URLs, headers and command env, never in bodies or case files,
 * so a token cannot end up in a saved request.
 */
import { BlockedError } from "./errors.js";

const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;

export type Lookup = (name: string) => unknown;

/** Names of the env vars a string references. */
export function envRefs(text: string): string[] {
	return [...text.matchAll(ENV_REF)].map((m) => m[1] as string);
}

/** Replace ${NAME} with the env value; an unset or empty variable blocks the run. */
export function expandEnv(text: string, env: NodeJS.ProcessEnv, where: string): string {
	return text.replace(ENV_REF, (_m, name: string) => {
		const v = env[name];
		if (!v) throw new BlockedError(`${name} is not set (needed by ${where})`);
		return v;
	});
}

/** Placeholder names used anywhere in a string or a nested object/array. */
export function placeholders(tpl: unknown): string[] {
	if (typeof tpl === "string") return [...tpl.matchAll(PLACEHOLDER)].map((m) => m[1] as string);
	if (Array.isArray(tpl)) return tpl.flatMap(placeholders);
	if (typeof tpl === "object" && tpl !== null) return Object.values(tpl).flatMap(placeholders);
	return [];
}

/** Throw unless every placeholder is one of the allowed names (or vars.<name> when "vars" is allowed). */
export function checkPlaceholders(tpl: unknown, allowed: readonly string[], where: string): void {
	for (const name of placeholders(tpl)) {
		const ok = allowed.includes(name) || (allowed.includes("vars") && /^vars\.[A-Za-z_][A-Za-z0-9_-]*$/.test(name));
		if (!ok)
			throw new Error(
				`${where}: unknown placeholder {{${name}}} (allowed: ${allowed.map((a) => (a === "vars" ? "vars.<name>" : a)).join(", ")})`,
			);
	}
}

function placeholderValue(name: string, lookup: Lookup): unknown {
	const v = lookup(name);
	if (v === undefined) throw new Error(`no value for {{${name}}}`);
	return v;
}

/** Fill placeholders in a string. `encode` is applied to each inserted value (e.g. encodeURIComponent). */
export function fillString(tpl: string, lookup: Lookup, encode: (s: string) => string = (s) => s): string {
	return tpl.replace(PLACEHOLDER, (_m, name: string) => {
		const v = placeholderValue(name, lookup);
		return encode(typeof v === "string" ? v : JSON.stringify(v));
	});
}

/**
 * Fill placeholders in a JSON-like value. A string that is exactly one placeholder takes the value
 * as is (so {{vars.days}} can stay a number); other strings are filled as text.
 */
export function fillValue(tpl: unknown, lookup: Lookup): unknown {
	if (typeof tpl === "string") {
		const whole = /^\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}$/.exec(tpl);
		return whole ? placeholderValue(whole[1] as string, lookup) : fillString(tpl, lookup);
	}
	if (Array.isArray(tpl)) return tpl.map((v) => fillValue(v, lookup));
	if (typeof tpl === "object" && tpl !== null)
		return Object.fromEntries(Object.entries(tpl).map(([k, v]) => [k, fillValue(v, lookup)]));
	return tpl;
}

/** A lookup over a flat record, with "vars.x" reading record.vars.x. */
export function lookupFrom(values: Record<string, unknown>): Lookup {
	return (name) => {
		if (name.startsWith("vars.")) {
			const vars = values["vars"];
			return typeof vars === "object" && vars !== null ? (vars as Record<string, unknown>)[name.slice(5)] : undefined;
		}
		return values[name];
	};
}
