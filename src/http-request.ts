/**
 * One templated HTTP request, shared by the http target and the http_judge grader.
 * Plain fetch: no SDK, so any REST API, RAG service, chatbot or model API works the same way.
 */
import { BlockedError } from "./errors.js";
import { envRefs, expandEnv, fillString, fillValue, type Lookup } from "./template.js";
import type { HttpRequestSpec } from "./types.js";

export const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
/** Extra attempts after a transient failure. 0 turns retries off. */
export const DEFAULT_RETRIES = 2;
/** The longest a retry waits, whether the delay is our backoff or the server's Retry-After. */
export const MAX_RETRY_DELAY_MS = 10_000;
const BASE_RETRY_DELAY_MS = 500;

/** Statuses that mean "try again": the request timed out upstream, or the service is busy or restarting. */
const RETRY_STATUSES: ReadonlySet<number> = new Set([408, 425, 429, 502, 503, 504]);
/** Statuses that mean the credential is missing or wrong: the run is blocked, and nothing is retried. */
const isRejected = (status: number): boolean => status === 401 || status === 403;
/** Connection-level failures: no complete response arrived. */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"EPIPE",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_SOCKET",
]);

export const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How long to wait before retry number `retry` (0 for the first retry): 500 ms x 2^retry, or the
 * server's Retry-After (seconds or an HTTP date) when it sent one. Never more than 10 s.
 */
export function retryDelayMs(retry: number, retryAfter?: string | null, nowMs: number = Date.now()): number {
	const raw = retryAfter?.trim();
	let wanted = BASE_RETRY_DELAY_MS * 2 ** retry;
	if (raw) {
		if (/^\d+(\.\d+)?$/.test(raw)) wanted = Number(raw) * 1000;
		else {
			const at = Date.parse(raw);
			if (Number.isFinite(at)) wanted = Math.max(0, at - nowMs);
		}
	}
	return Math.min(MAX_RETRY_DELAY_MS, Math.round(wanted));
}

/**
 * True for a failure that is a dropped or refused connection (reset, refused, broken pipe, DNS or
 * connect timeout, "socket hang up"). A request that hit its own timeout_ms is not transient: a slow
 * model call is not a flaky network, and retrying it multiplies run time and cost.
 */
export function isTransientTransportError(err: unknown): boolean {
	if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) return false;
	const seen = new Set<unknown>();
	const walk = (e: unknown, depth: number): boolean => {
		if (typeof e !== "object" || e === null || seen.has(e) || depth > 4) return false;
		seen.add(e);
		const x = e as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
		if (typeof x.code === "string" && TRANSIENT_CODES.has(x.code)) return true;
		if (typeof x.message === "string" && /socket hang up|other side closed/i.test(x.message)) return true;
		if (Array.isArray(x.errors) && x.errors.some((c) => walk(c, depth + 1))) return true;
		return walk(x.cause, depth + 1);
	};
	return walk(err, 0);
}

export interface HttpResult {
	/** What was sent, without headers (headers may hold credentials). */
	request: { method: string; url: string; body?: unknown };
	/** HTTP status, or null when no complete response arrived (connection refused or cut off, timeout). */
	status: number | null;
	bodyText: string;
	/** The body parsed as JSON, or null when it is not JSON. */
	json: unknown;
	/** Set when no complete response arrived. */
	error?: string;
	/** Requests made: 1, plus one per retry. */
	attempts: number;
	/** Total time, backoff waits included. */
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
	opts: {
		timeoutMs?: number;
		fetchImpl?: typeof fetch;
		where?: string;
		/** Extra attempts after a transient failure (default 2; 0 sends the request once). */
		retries?: number;
		/** Waits between attempts; tests inject one so they stay fast. */
		sleep?: (ms: number) => Promise<void>;
	} = {},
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
	const retries = Math.max(0, Math.floor(opts.retries ?? DEFAULT_RETRIES));
	const sleep = opts.sleep ?? sleepMs;
	for (let attempt = 1; ; attempt += 1) {
		let res: Response;
		let bodyText = "";
		try {
			res = await (opts.fetchImpl ?? fetch)(url, {
				method: spec.method,
				headers,
				...(body !== undefined ? { body } : {}),
				signal: AbortSignal.timeout(spec.timeoutMs ?? opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS),
			});
			// fetch resolves once the headers arrive. The body can still stall or be cut off, and that is the
			// same failure as no response, so it is read inside this try. A rejected credential needs no body.
			if (isRejected(res.status)) await res.body?.cancel().catch(() => undefined);
			else bodyText = await res.text();
		} catch (err) {
			if (attempt <= retries && isTransientTransportError(err)) {
				await sleep(retryDelayMs(attempt - 1));
				continue;
			}
			const e = err as Error & { cause?: { message?: string } };
			const message =
				e.name === "TimeoutError"
					? "request timed out"
					: `${e.message}${e.cause?.message ? `: ${e.cause.message}` : ""}`;
			return {
				request,
				status: null,
				bodyText: "",
				json: null,
				error: message,
				attempts: attempt,
				elapsedMs: elapsed(),
			};
		}
		if (isRejected(res.status))
			throw new BlockedError(`${where}: ${spec.method} ${shownUrl} was rejected with HTTP ${res.status}`);
		if (attempt <= retries && RETRY_STATUSES.has(res.status)) {
			await sleep(retryDelayMs(attempt - 1, res.headers.get("retry-after")));
			continue;
		}
		return {
			request,
			status: res.status,
			bodyText,
			json: parseJsonOrNull(bodyText),
			attempts: attempt,
			elapsedMs: elapsed(),
		};
	}
}
