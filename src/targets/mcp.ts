/** MCP target: a fresh session per case, the case's scripted tool calls in order. */
import { BlockedError, type CallOutcome, describeServer, McpSession, serverEnvNames } from "../client.js";
import type { CaseSpec, TargetSpec } from "../types.js";
import type { Target, TargetCaseResult, TargetContext, TargetInfo } from "./adapter.js";

type McpSpec = Extract<TargetSpec, { kind: "mcp" }>;

export class McpTarget implements Target {
	readonly kind = "mcp" as const;
	constructor(readonly spec: McpSpec) {}

	get name(): string {
		return this.spec.name;
	}

	info(): TargetInfo {
		return {
			name: this.name,
			kind: this.kind,
			description: describeServer(this.spec.server),
			...(this.spec.label ? { label: this.spec.label } : {}),
		};
	}

	envNames(): string[] {
		return serverEnvNames(this.spec.server);
	}

	async runCase(c: CaseSpec, ctx: TargetContext): Promise<TargetCaseResult> {
		const outcomes: TargetCaseResult["outcomes"] = [];
		if (c.calls.length === 0)
			return {
				outcomes,
				subject: null,
				error: "this case scripts no MCP calls (add calls: to run it on an MCP target)",
			};
		let session: McpSession;
		try {
			session = await McpSession.open(this.spec.server, {
				env: ctx.env,
				...(ctx.timeoutMs ? { timeoutMs: ctx.timeoutMs } : {}),
			});
		} catch (err) {
			if (err instanceof BlockedError) throw err;
			return { outcomes, subject: null, error: err instanceof Error ? err.message : String(err) };
		}
		const calls: Record<string, CallOutcome> = {};
		try {
			for (const spec of c.calls) {
				const outcome = await session.callTool(spec.tool, spec.args);
				calls[spec.id] = outcome;
				outcomes.push({ id: spec.id, outcome });
			}
		} finally {
			await session.close();
		}
		return { outcomes, subject: { kind: "product", calls, order: c.calls.map((x) => x.id) } };
	}
}
