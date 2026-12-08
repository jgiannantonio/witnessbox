/**
 * One templated HTTP request, shared by the http target and the http_judge grader.
 * Plain fetch: no SDK, so any REST API, RAG service, chatbot or model API works the same way.
 */
import { BlockedError } from "./errors.js";
import { envRefs, expandEnv, fillString, fillValue, type Lookup } from "./template.js";
import type { HttpRequestSpec } from "./types.js";

export const DEFAULT_HTTP_TIMEOUT_MS = 60_000;

export interface HttpResult {
	/** What was sent, without headers (headers may hold credentials). */
	request: { method: string; url: string; body?: unknown };
	/** HTTP status, or null when no response arrived (connection refused, timeout). */
	status: number | null;
	bodyText: string;
	/** The body parsed as JSON, or null when it is not JSON. */
	json: unknown;
	/** Set when no response arrived. */
	error?: string;
	elapsedMs: number;
}

/** Env var names a request reads (URL and headers). */
export function requestEnvNames(spec: HttpRequestSpec): string[] {
	return [...envRefs(spec.url), ...Object.values(spec.headers).flatMap(envRefs)];
}

export function parseJsonOrNull(text: string): unknown {
	const t = text.trim();
	if (!t.startsWith("{") && !t.startsWith("[")) return null;
	try {
		return JSON.parse(t);
	} catch {
		return null;
	}
}

export async function sendRequest(
	spec: HttpRequestSpec,
	lookup: Lookup,
	env: NodeJS.ProcessEnv,
	opts: { timeoutMs?: number; fetchImpl?: typeof fetch; where?: string } = {},
): Promise<HttpResult> {
	const where = opts.where ?? "http request";
	const shownUrl = fillString(spec.url, lookup, encodeURIComponent);
	const url = expandEnv(shownUrl, env, where);
	const headers: Record<string, string> = {};
	for (const [k, v] of Object.entries(spec.headers)) headers[k] = expandEnv(v, env, where);
	const has = (name: string) => Object.keys(headers).some((k) => k.toLowerCase() === name);
	let body: string | undefined;
	let shownBody: unknown;
	if (spec.body !== undefined) {
		if (typeof spec.body === "string") {
			body = fillString(spec.body, lookup);
			shownBody = body;
			if (!has("content-type")) headers["Content-Type"] = "text/plain; charset=utf-8";
		} else {
			shownBody = fillValue(spec.body, lookup);
			body = JSON.stringify(shownBody);
			if (!has("content-type")) headers["Content-Type"] = "application/json";
		}
	}
	if (!has("accept")) headers["Accept"] = "application/json, text/plain;q=0.9, */*;q=0.5";
	const request = { method: spec.method, url: shownUrl, ...(shownBody !== undefined ? { body: shownBody } : {}) };
	const started = performance.now();
	const elapsed = () => Math.round(performance.now() - started);
	let res: Response;
	try {
		res = await (opts.fetchImpl ?? fetch)(url, {
			method: spec.method,
			headers,
			...(body !== undefined ? { body } : {}),
			signal: AbortSignal.timeout(spec.timeoutMs ?? opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS),
		});
	} catch (err) {
		const e = err as Error & { cause?: { message?: string } };
		const message =
			e.name === "TimeoutError" ? "request timed out" : `${e.message}${e.cause?.message ? `: ${e.cause.message}` : ""}`;
		return { request, status: null, bodyText: "", json: null, error: message, elapsedMs: elapsed() };
	}
	const bodyText = await res.text();
	if (res.status === 401 || res.status === 403)
		throw new BlockedError(`${where}: ${spec.method} ${shownUrl} was rejected with HTTP ${res.status}`);
	return { request, status: res.status, bodyText, json: parseJsonOrNull(bodyText), elapsedMs: elapsed() };
}
