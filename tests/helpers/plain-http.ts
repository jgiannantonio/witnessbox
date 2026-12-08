/** A plain JSON HTTP server on 127.0.0.1 for http-target and http_judge tests. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface SeenRequest {
	method: string;
	url: string;
	headers: IncomingMessage["headers"];
	body: string;
}

export interface PlainServer {
	url: string;
	seen: SeenRequest[];
	close: () => Promise<void>;
}

export type Handler = (req: SeenRequest, res: ServerResponse) => void;

export async function startPlainServer(handler: Handler): Promise<PlainServer> {
	const seen: SeenRequest[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (d: Buffer) => {
			body += d.toString("utf8");
		});
		req.on("end", () => {
			const r = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
			seen.push(r);
			handler(r, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		seen,
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

export const json = (res: ServerResponse, status: number, body: unknown): void => {
	res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
};
