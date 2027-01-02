/**
 * A Streamable HTTP MCP server for tests: bearer-protected, stateful sessions, a few tools.
 * `echo_auth` deliberately echoes the Authorization header so tests can prove redaction.
 * `rejectMethod` makes the server refuse one JSON-RPC method by HTTP status, after a good `initialize`.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export interface TestHttpServer {
	url: string;
	initializeCount: () => number;
	/** Answer this JSON-RPC method (or "tools/call <tool>") with an HTTP status; null stops rejecting. */
	rejectMethod: (rule: { method: string; status: number } | null) => void;
	close: () => Promise<void>;
}

const TOOLS = [
	{ name: "get_answer", description: "The answer.", inputSchema: { type: "object", properties: {} } },
	{
		name: "echo_auth",
		description: "Echo the auth header (test only).",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "explode",
		description: "Throws.",
		inputSchema: { type: "object", properties: { why: { type: "string" } }, required: ["why"] },
	},
];

export async function startHttpServer(token: string): Promise<TestHttpServer> {
	const transports = new Map<string, StreamableHTTPServerTransport>();
	let inits = 0;
	let rejected: { method: string; status: number } | null = null;

	const http: HttpServer = createServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${token}`) {
			res.writeHead(401, { "Content-Type": "application/json" }).end('{"error":"unauthorized"}');
			return;
		}
		let text = "";
		for await (const chunk of req) text += chunk;
		const body = text ? (JSON.parse(text) as { method?: string; params?: { name?: string } }) : undefined;
		if (rejected && [body?.method, `${body?.method} ${body?.params?.name}`].includes(rejected.method)) {
			res.writeHead(rejected.status).end(`refused: ${req.headers.authorization}`);
			return;
		}
		const sid = req.headers["mcp-session-id"];
		let transport = typeof sid === "string" ? transports.get(sid) : undefined;
		if (!transport) {
			const auth = req.headers.authorization ?? "";
			const t = new StreamableHTTPServerTransport({
				sessionIdGenerator: () => randomUUID(),
				onsessioninitialized: (id) => {
					inits += 1;
					transports.set(id, t);
				},
			});
			const server = new Server({ name: "test-http", version: "0.0.0" }, { capabilities: { tools: {} } });
			server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
			server.setRequestHandler(CallToolRequestSchema, async (r) => {
				if (r.params.name === "get_answer")
					return { content: [{ type: "text", text: "The answer is 42." }], structuredContent: { answer: 42 } };
				if (r.params.name === "echo_auth") return { content: [{ type: "text", text: `you sent ${auth}` }] };
				throw new Error("kaboom");
			});
			await server.connect(t);
			transport = t;
		}
		await transport.handleRequest(req, res, body);
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	const { port } = http.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		initializeCount: () => inits,
		rejectMethod: (rule) => {
			rejected = rule;
		},
		close: async () => {
			for (const t of transports.values()) await t.close();
			http.closeAllConnections();
			await new Promise<void>((resolve) => http.close(() => resolve()));
		},
	};
}
