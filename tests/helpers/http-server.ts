/**
 * A Streamable HTTP MCP server for tests: bearer-protected, stateful sessions, a few tools.
 * `echo_auth` deliberately echoes the Authorization header so tests can prove redaction.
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

	const http: HttpServer = createServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${token}`) {
			res.writeHead(401, { "Content-Type": "application/json" }).end('{"error":"unauthorized"}');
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
		await transport.handleRequest(req, res);
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	const { port } = http.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		initializeCount: () => inits,
		close: async () => {
			for (const t of transports.values()) await t.close();
			http.closeAllConnections();
			await new Promise<void>((resolve) => http.close(() => resolve()));
		},
	};
}
