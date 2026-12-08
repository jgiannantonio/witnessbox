/**
 * Saved evidence for every call: one row per call in transcript.jsonl and the full (redacted)
 * response in responses/NNNN-<label>.json. A verdict without a saved payload is not evidence.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { CallOutcome } from "./client.js";
import type { Redactor } from "./redact.js";

export interface TranscriptRow {
	ts: string;
	session: string;
	kind: "list" | "call";
	target?: string;
	case?: string;
	call_id?: string;
	tool: string | null;
	args: Record<string, unknown> | null;
	ok: boolean;
	is_error: boolean;
	protocol_error: { code: number | null; message: string } | null;
	elapsed_ms: number | null;
	response_chars: number;
	/** Path of the saved response, relative to the transcript directory. */
	response_file: string | null;
}

const slug = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);

export class Transcript {
	private count: number;

	constructor(
		readonly dir: string,
		private readonly redact: Redactor,
		private readonly session = "default",
	) {
		mkdirSync(join(dir, "responses"), { recursive: true });
		const file = join(dir, "transcript.jsonl");
		// Continue numbering across processes that share a transcript directory.
		this.count = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
	}

	private append(row: TranscriptRow): void {
		appendFileSync(join(this.dir, "transcript.jsonl"), `${this.redact(JSON.stringify(row))}\n`);
	}

	/** Save one call's full response and append its transcript row. Returns the saved file path. */
	recordCall(outcome: CallOutcome, meta: { target?: string; caseId?: string; callId?: string } = {}): string {
		this.count += 1;
		const label = [meta.target, meta.caseId, meta.callId ?? outcome.tool].filter(Boolean).join("-");
		const file = join(this.dir, "responses", `${String(this.count).padStart(4, "0")}-${slug(label)}.json`);
		const saved = {
			tool: outcome.tool,
			args: outcome.args,
			ok: outcome.ok,
			isError: outcome.isError,
			protocolError: outcome.protocolError,
			elapsedMs: outcome.elapsedMs,
			content: outcome.content,
			structuredContent: outcome.structuredContent,
			...(outcome.meta ? { meta: outcome.meta } : {}),
		};
		const body = this.redact(JSON.stringify(saved, null, 2));
		writeFileSync(file, `${body}\n`);
		this.append({
			ts: new Date().toISOString(),
			session: this.session,
			kind: "call",
			...(meta.target ? { target: meta.target } : {}),
			...(meta.caseId ? { case: meta.caseId } : {}),
			...(meta.callId ? { call_id: meta.callId } : {}),
			tool: outcome.tool,
			args: outcome.args,
			ok: outcome.ok,
			is_error: outcome.isError,
			protocol_error: outcome.protocolError,
			elapsed_ms: outcome.elapsedMs,
			response_chars: outcome.text.length,
			response_file: relative(this.dir, file),
		});
		return file;
	}

	/** Record a tools/list read; the roster is saved like any other response. */
	recordList(roster: unknown): string {
		this.count += 1;
		const file = join(this.dir, "responses", `${String(this.count).padStart(4, "0")}-tools-list.json`);
		const body = this.redact(JSON.stringify(roster, null, 2));
		writeFileSync(file, `${body}\n`);
		this.append({
			ts: new Date().toISOString(),
			session: this.session,
			kind: "list",
			tool: null,
			args: null,
			ok: true,
			is_error: false,
			protocol_error: null,
			elapsed_ms: null,
			response_chars: body.length,
			response_file: relative(this.dir, file),
		});
		return file;
	}
}
