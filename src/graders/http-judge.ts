/**
 * Optional http_judge grader. OFF by default.
 *
 * It asks any HTTP classifier a yes/no question about the answer under test and reads P(yes) from the
 * response with a JSON path. Built only when the run asks for it (--http-judge) and the suite config
 * has an http_judge section; credentials come from env vars referenced as ${NAME} in its headers.
 * Placeholders in the request: {{answer}}, {{question}}, {{task}}, {{fact}}.
 */
import { requestEnvNames, sendRequest } from "../http-request.js";
import { queryJsonPath } from "../jsonpath.js";
import { expandEnv, lookupFrom } from "../template.js";
import type { HttpJudgeSpec } from "../types.js";

export const HTTP_JUDGE_PLACEHOLDERS = ["answer", "question", "task", "fact"] as const;

export interface HttpJudgeInput {
	task: string;
	fact: string;
	question: string;
	answer: string;
}

export interface HttpJudge {
	threshold: number;
	/** P(yes) for the question about the answer. Throws when the classifier cannot be read. */
	ask(input: HttpJudgeInput): Promise<number>;
}

export function createHttpJudge(
	spec: HttpJudgeSpec,
	env: NodeJS.ProcessEnv,
	fetchImpl?: typeof fetch,
	retry: { retries?: number; sleep?: (ms: number) => Promise<void> } = {},
): HttpJudge {
	return {
		threshold: spec.threshold ?? 0.5,
		async ask(input) {
			const r = await sendRequest(spec.request, lookupFrom({ ...input }), env, {
				where: "http_judge",
				...(retry.retries !== undefined ? { retries: retry.retries } : {}),
				...(retry.sleep ? { sleep: retry.sleep } : {}),
				...(fetchImpl ? { fetchImpl } : {}),
			});
			if (r.error) throw new Error(`http_judge request failed: ${r.error}`);
			if (r.status === null || r.status < 200 || r.status > 299)
				throw new Error(`http_judge HTTP ${r.status}: ${r.bodyText.slice(0, 160)}`);
			if (r.json === null) throw new Error(`http_judge response is not JSON: ${r.bodyText.slice(0, 160)}`);
			const v = queryJsonPath(r.json, spec.probability)[0];
			const p = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
			if (!Number.isFinite(p) || p < 0 || p > 1)
				throw new Error(`http_judge: ${spec.probability} is ${JSON.stringify(v)}, not a probability`);
			return p;
		},
	};
}

/**
 * The judge for a run, or null when --http-judge was not passed. Throws when it was requested but the
 * suite has no http_judge section; blocks (BlockedError) when a referenced env var is unset.
 */
export function httpJudgeFromConfig(
	requested: boolean,
	spec: HttpJudgeSpec | undefined,
	env: NodeJS.ProcessEnv = process.env,
	retries?: number,
): HttpJudge | null {
	if (!requested) return null;
	if (!spec) throw new Error("--http-judge needs an http_judge section in witnessbox.yaml");
	for (const name of requestEnvNames(spec.request)) expandEnv(`\${${name}}`, env, "http_judge");
	return createHttpJudge(spec, env, undefined, retries !== undefined ? { retries } : {});
}
