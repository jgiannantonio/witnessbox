/**
 * HTTP target: one templated request per case (REST APIs, RAG services, chatbots, OpenAI-compatible
 * chat endpoints, decision models). The answer is the response body, or the value at `extract`.
 */
import { DEFAULT_HTTP_TIMEOUT_MS, requestEnvNames, sendRequest } from "../http-request.js";
import type { CaseSpec, TargetSpec } from "../types.js";
import {
	answerSubject,
	caseLookup,
	extractAnswer,
	requestOutcome,
	type Target,
	type TargetCaseResult,
	type TargetContext,
	type TargetInfo,
} from "./adapter.js";

type HttpSpec = Extract<TargetSpec, { kind: "http" }>;

export class HttpTarget implements Target {
	readonly kind = "http" as const;
	constructor(
		readonly spec: HttpSpec,
		private readonly fetchImpl?: typeof fetch,
		private readonly sleep?: (ms: number) => Promise<void>,
	) {}

	get name(): string {
		return this.spec.name;
	}

	info(): TargetInfo {
		return {
			name: this.name,
			kind: this.kind,
			description: `http: ${this.spec.request.method} ${this.spec.request.url}`,
			...(this.spec.label ? { label: this.spec.label } : {}),
		};
	}

	envNames(): string[] {
		return requestEnvNames(this.spec.request);
	}

	async runCase(c: CaseSpec, ctx: TargetContext): Promise<TargetCaseResult> {
		let r: Awaited<ReturnType<typeof sendRequest>>;
		try {
			r = await sendRequest(this.spec.request, caseLookup(c), ctx.env, {
				timeoutMs: ctx.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
				where: `target ${this.name}`,
				...(ctx.retries !== undefined ? { retries: ctx.retries } : {}),
				...(this.sleep ? { sleep: this.sleep } : {}),
				...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
			});
		} catch (err) {
			if (err instanceof Error && err.name === "BlockedError") throw err;
			return { outcomes: [], subject: null, error: err instanceof Error ? err.message : String(err) };
		}
		const after = r.attempts > 1 ? ` (after ${r.attempts} attempts)` : "";
		const common = {
			tool: `${r.request.method} ${r.request.url}`,
			args: r.request.body !== undefined ? { body: r.request.body } : {},
			rawText: r.bodyText,
			rawJson: r.json,
			elapsedMs: r.elapsedMs,
			meta: { http_status: r.status, ...(r.attempts > 1 ? { attempts: r.attempts } : {}) },
		};
		let outcome: ReturnType<typeof requestOutcome>;
		if (r.error) outcome = requestOutcome({ ...common, transportError: `request failed: ${r.error}${after}` });
		else if (r.status === null || r.status < 200 || r.status > 299)
			outcome = requestOutcome({ ...common, failure: `HTTP ${r.status}: ${r.bodyText.slice(0, 300)}${after}` });
		else {
			const view = extractAnswer(r.bodyText, r.json, this.spec.extract);
			outcome =
				"failure" in view ? requestOutcome({ ...common, failure: view.failure }) : requestOutcome({ ...common, view });
		}
		return { outcomes: [{ id: "answer", outcome }], subject: answerSubject(outcome) };
	}
}
