/**
 * Optional LLM-judge grader. OFF by default.
 *
 * It is built only when the caller asks for it (--judge) AND an API key is present in
 * WITNESSBOX_JUDGE_API_KEY. It speaks the OpenAI-compatible chat completions API, so it works
 * with any provider or local server exposing that shape (set WITNESSBOX_JUDGE_BASE_URL).
 * Prefer deterministic graders: a judge costs money, varies run to run and can be wrong.
 */
import type { Judge, JudgeInput, JudgeVerdict } from "./index.js";

export const JUDGE_ENV = {
	apiKey: "WITNESSBOX_JUDGE_API_KEY",
	model: "WITNESSBOX_JUDGE_MODEL",
	baseUrl: "WITNESSBOX_JUDGE_BASE_URL",
} as const;

export const DEFAULT_JUDGE_BASE_URL = "https://api.openai.com/v1";

export interface JudgeConfig {
	apiKey: string;
	model: string;
	baseUrl?: string;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
}

export function judgePrompt(input: JudgeInput): string {
	return [
		"You are grading one factual check against an answer. Judge only the check, nothing else.",
		"",
		`User task: ${input.task}`,
		`Expected fact: ${input.fact}`,
		`Rubric: ${input.rubric}`,
		"",
		"Answer to grade:",
		"<<<",
		input.answer.slice(0, 20_000),
		">>>",
		"",
		'Reply with JSON only: {"pass": true|false, "reason": "<one sentence>"}',
	].join("\n");
}

/** Read a verdict out of a model reply; anything unparseable is a fail, never a pass. */
export function parseVerdict(reply: string): JudgeVerdict {
	const m = /\{[\s\S]*\}/.exec(reply);
	if (m) {
		try {
			const o = JSON.parse(m[0]) as { pass?: unknown; reason?: unknown };
			if (typeof o.pass === "boolean")
				return { pass: o.pass, reason: typeof o.reason === "string" ? o.reason : "(no reason given)" };
		} catch {
			// fall through
		}
	}
	return { pass: false, reason: `unparseable judge reply: ${reply.slice(0, 120)}` };
}

export function createJudge(cfg: JudgeConfig): Judge {
	const base = (cfg.baseUrl ?? DEFAULT_JUDGE_BASE_URL).replace(/\/$/, "");
	const doFetch = cfg.fetchImpl ?? fetch;
	return async (input) => {
		const res = await doFetch(`${base}/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
			body: JSON.stringify({
				model: cfg.model,
				temperature: 0,
				messages: [{ role: "user", content: judgePrompt(input) }],
			}),
			signal: AbortSignal.timeout(cfg.timeoutMs ?? 60_000),
		});
		if (!res.ok) throw new Error(`judge HTTP ${res.status}`);
		const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
		return parseVerdict(body.choices?.[0]?.message?.content ?? "");
	};
}

/**
 * Build a judge from the environment, or explain why not. Returns null when --judge was not
 * requested; throws when it was requested but the key or model is missing.
 */
export function judgeFromEnv(requested: boolean, env: NodeJS.ProcessEnv = process.env): Judge | null {
	if (!requested) return null;
	const apiKey = env[JUDGE_ENV.apiKey];
	const model = env[JUDGE_ENV.model];
	if (!apiKey) throw new Error(`--judge needs ${JUDGE_ENV.apiKey} set`);
	if (!model) throw new Error(`--judge needs ${JUDGE_ENV.model} set (the judge model name)`);
	const baseUrl = env[JUDGE_ENV.baseUrl];
	return createJudge({ apiKey, model, ...(baseUrl ? { baseUrl } : {}) });
}
