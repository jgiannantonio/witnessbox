/**
 * A thin MCP client session over stdio or Streamable HTTP, built on the official SDK.
 *
 * Every tool call returns a CallOutcome instead of throwing: a protocol error, a timeout or a
 * dropped connection is evidence to grade, not an exception to lose. The exception is a rejected
 * credential (HTTP 401 or 403), which blocks the run: it says nothing about the product's answers.
 * The bearer token for HTTP servers is read from a named env var and never stored on the outcome.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { BlockedError } from "./errors.js";
import { envRefs, expandEnv } from "./template.js";
import type { ServerSpec } from "./types.js";

export { BlockedError };

export const CLIENT_NAME = "witnessbox";
export const CLIENT_VERSION = "0.3.0";
export const DEFAULT_TIMEOUT_MS = 60_000;

export interface ToolInfo {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
	outputSchema?: Record<string, unknown>;
	annotations?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface ContentBlock {
	type: string;
	text?: string;
	[key: string]: unknown;
}

export interface CallOutcome {
	tool: string;
	args: Record<string, unknown>;
	/** True when the call completed and the tool did not report isError. */
	ok: boolean;
	/** The tool answered with isError: true. */
	isError: boolean;
	/** JSON-RPC error, timeout or transport failure; null when the server answered. */
	protocolError: { code: number | null; message: string } | null;
	content: ContentBlock[];
	structuredContent: unknown;
	elapsedMs: number;
	/** All text blocks joined, plus structuredContent as JSON when present. What text graders read. */
	text: string;
	/** structuredContent, else the first text block parsed as JSON, else null. What path graders read. */
	json: unknown;
	/** Adapter details saved with the response (HTTP status, exit code, stderr tail). */
	meta?: Record<string, unknown>;
}

export interface OpenOptions {
	env?: NodeJS.ProcessEnv;
	/** Resume an existing Streamable HTTP session instead of initializing a new one. */
	sessionId?: string;
	timeoutMs?: number;
}

/** Derive the text and JSON views graders read from a raw tools/call result. */
export function viewsOf(content: ContentBlock[], structured: unknown): { text: string; json: unknown } {
	const texts = content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => c.text as string);
	const parts = [...texts];
	if (structured !== undefined && structured !== null) parts.push(JSON.stringify(structured));
	let json: unknown = structured ?? null;
	if (json === null && texts[0] !== undefined) {
		try {
			json = JSON.parse(texts[0]);
		} catch {
			json = null;
		}
	}
	return { text: parts.join("\n"), json };
}

/** Env var names an MCP server spec reads: the bearer variable and ${NAME} references in headers or env. */
export function serverEnvNames(spec: ServerSpec): string[] {
	if (spec.kind === "stdio") return Object.values(spec.env ?? {}).flatMap(envRefs);
	return [...(spec.bearerEnv ? [spec.bearerEnv] : []), ...Object.values(spec.headers ?? {}).flatMap(envRefs)];
}

export function describeServer(spec: ServerSpec): string {
	return spec.kind === "stdio" ? `stdio: ${[spec.command, ...(spec.args ?? [])].join(" ")}` : `http: ${spec.url}`;
}

/**
 * Throw BlockedError when the server refused a request with HTTP 401 or 403. Many servers accept
 * `initialize` from anyone and check the credential only on later requests, and a token can expire
 * partway through a run. The response body is left out of the message: it may repeat the token.
 */
function blockIfRejected(err: unknown, request: string, server: string): void {
	if (err instanceof StreamableHTTPError && (err.code === 401 || err.code === 403))
		throw new BlockedError(`${request} was rejected with HTTP ${err.code} (${server})`);
}

export class McpSession {
	private closed = false;
	private stderrTail = "";

	private constructor(
		private readonly client: Client,
		private readonly transport: Transport,
		private readonly timeoutMs: number,
		private readonly server: string,
	) {}

	static async open(spec: ServerSpec, opts: OpenOptions = {}): Promise<McpSession> {
		const env = opts.env ?? process.env;
		const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		let transport: Transport;
		let stdio: StdioClientTransport | null = null;
		if (spec.kind === "stdio") {
			stdio = new StdioClientTransport({
				command: spec.command,
				args: spec.args ?? [],
				...(spec.cwd ? { cwd: spec.cwd } : {}),
				env: { ...inheritedEnv(env), ...expandAll(spec.env ?? {}, env, describeServer(spec)) },
				stderr: "pipe",
			});
			transport = stdio;
		} else {
			const headers: Record<string, string> = expandAll(spec.headers ?? {}, env, describeServer(spec));
			if (spec.bearerEnv) {
				const token = env[spec.bearerEnv];
				if (!token) throw new BlockedError(`${spec.bearerEnv} is not set; cannot authenticate to ${spec.url}`);
				headers["Authorization"] = `Bearer ${token}`;
			}
			transport = new StreamableHTTPClientTransport(new URL(spec.url), {
				requestInit: { headers },
				...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
			});
		}
		const client = new Client({ name: CLIENT_NAME, version: CLIENT_VERSION });
		const session = new McpSession(client, transport, timeoutMs, describeServer(spec));
		client.onclose = () => {
			session.closed = true;
		};
		if (stdio) {
			stdio.stderr?.on("data", (chunk: Buffer) => {
				session.stderrTail = (session.stderrTail + chunk.toString("utf8")).slice(-2000);
			});
		}
		try {
			await client.connect(transport, { timeout: timeoutMs });
		} catch (err) {
			const m = err instanceof Error ? err.message : String(err);
			const status = (err as { code?: unknown }).code;
			if (spec.kind === "http" && (status === 401 || status === 403 || /\b40[13]\b|unauthori[sz]ed|forbidden/i.test(m)))
				throw new BlockedError(`initialize rejected (HTTP ${typeof status === "number" ? status : "401/403"}): ${m}`);
			const tail = session.stderrTail.trim();
			throw new Error(`could not connect to ${describeServer(spec)}: ${m}${tail ? `\nserver stderr: ${tail}` : ""}`);
		}
		return session;
	}

	get sessionId(): string | undefined {
		return this.transport.sessionId;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	get serverStderr(): string {
		return this.stderrTail;
	}

	/** The full tools/list result, following pagination cursors. Throws BlockedError on a rejected credential. */
	async listTools(): Promise<{ tools: ToolInfo[] }> {
		const tools: ToolInfo[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 100; page++) {
			const res = await this.client
				.listTools(cursor ? { cursor } : {}, { timeout: this.timeoutMs })
				.catch((err: unknown) => {
					blockIfRejected(err, "tools/list", this.server);
					throw err;
				});
			tools.push(...(res.tools as ToolInfo[]));
			cursor = res.nextCursor;
			if (!cursor) break;
		}
		return { tools };
	}

	/** One tool call. Every failure is an outcome, except a rejected credential, which throws BlockedError. */
	async callTool(tool: string, args: Record<string, unknown>): Promise<CallOutcome> {
		const started = performance.now();
		try {
			const res = await this.client.callTool({ name: tool, arguments: args }, undefined, {
				timeout: this.timeoutMs,
			});
			const content = (Array.isArray(res.content) ? res.content : []) as ContentBlock[];
			const structured = res.structuredContent ?? null;
			const isError = res.isError === true;
			return {
				tool,
				args,
				ok: !isError,
				isError,
				protocolError: null,
				content,
				structuredContent: structured,
				elapsedMs: Math.round(performance.now() - started),
				...viewsOf(content, structured),
			};
		} catch (err) {
			blockIfRejected(err, `tools/call ${tool}`, this.server);
			const code = err instanceof McpError ? err.code : null;
			const message = err instanceof Error ? err.message : String(err);
			return {
				tool,
				args,
				ok: false,
				isError: false,
				protocolError: { code, message },
				content: [],
				structuredContent: null,
				elapsedMs: Math.round(performance.now() - started),
				text: message,
				json: null,
			};
		}
	}

	async close(): Promise<void> {
		try {
			await this.client.close();
		} catch {
			// already gone
		}
	}
}

function expandAll(map: Record<string, string>, env: NodeJS.ProcessEnv, where: string): Record<string, string> {
	return Object.fromEntries(Object.entries(map).map(([k, v]) => [k, expandEnv(v, env, where)]));
}

/** The SDK's stdio transport passes only a safe default env; keep PATH-like basics plus the run's env. */
export function inheritedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const out: Record<string, string> = {};
	for (const k of ["PATH", "HOME", "USER", "LANG", "TMPDIR", "SystemRoot", "APPDATA", "NODE_OPTIONS"]) {
		const v = env[k];
		if (v !== undefined) out[k] = v;
	}
	return out;
}
