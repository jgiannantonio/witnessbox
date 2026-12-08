#!/usr/bin/env node
/**
 * http-faq: a tiny, fictional FAQ bot for the witnessbox example. No dependencies, no network.
 *
 *   node bot.mjs serve          HTTP on 127.0.0.1:4319: POST /ask {"question": "..."} -> {"answer": "..."}
 *   node bot.mjs ask [--next]   read a question on stdin, print the answer
 *
 * "Example City Library" does not exist. The live bot (serve) has one deliberate defect: it still
 * quotes last year's DVD late fee ($0.50 a day; the published fee is $1.00). `ask --next` is the
 * next release with the corrected fee table, run as a CLI so the example can compare an HTTP
 * product, a command-line product and recorded answers side by side.
 */
import { createServer } from "node:http";

const PORT = 4319;

function faq(question, { next = false } = {}) {
	const q = question.toLowerCase();
	// DELIBERATE DEFECT in the live edition: the DVD fee went up to $1.00 a day this year.
	const dvdPerDay = next ? 1 : 0.5;
	if (/\b(dvd|film|movie)s?\b/.test(q) && /\blate\b/.test(q)) {
		const days = /\b(\d+|one|two|three|four|five|six|seven)\s+days?\b/.exec(q);
		const words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 };
		const n = days ? (words[days[1]] ?? Number(days[1])) : null;
		const total = n === null ? "" : ` For ${n} day(s) that is $${(dvdPerDay * n).toFixed(2)}.`;
		return `DVDs are charged $${dvdPerDay.toFixed(2)} per day late, capped at $10.00.${total}`;
	}
	if (/\bborrow\b|\bhow many items\b|\bloan period\b/.test(q))
		return "With an adult card you can borrow up to 30 items at a time. Most loans last 21 days and can be renewed twice online.";
	return "Sorry, I don't know that one. Please ask a librarian at any branch.";
}

const [mode, ...rest] = process.argv.slice(2);

if (mode === "serve") {
	createServer((req, res) => {
		if (req.method === "GET" && req.url === "/health") return res.writeHead(200).end("ok");
		if (req.method !== "POST" || req.url !== "/ask") return res.writeHead(404).end();
		let body = "";
		req.on("data", (d) => {
			body += d;
		});
		req.on("end", () => {
			let question = "";
			try {
				question = String(JSON.parse(body).question ?? "");
			} catch {
				return res.writeHead(400, { "Content-Type": "application/json" }).end('{"error":"body must be JSON"}');
			}
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ answer: faq(question) }));
		});
	}).listen(PORT, "127.0.0.1", () => process.stdout.write(`faq bot listening on http://127.0.0.1:${PORT}\n`));
} else if (mode === "ask") {
	const chunks = [];
	for await (const c of process.stdin) chunks.push(c);
	process.stdout.write(`${faq(Buffer.concat(chunks).toString("utf8"), { next: rest.includes("--next") })}\n`);
} else {
	process.stderr.write("usage: node bot.mjs serve | node bot.mjs ask [--next] < question\n");
	process.exit(2);
}
