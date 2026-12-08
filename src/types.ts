/** Shared types for cases, graders, runs and scorecards. */

/** Where an expected fact comes from, and the day someone last read it there. */
export interface SourceRef {
	url: string;
	/** ISO date (YYYY-MM-DD) the source was last checked. */
	as_of: string;
	note?: string;
}

export type GraderSpec =
	| { type: "contains"; value: string; case_sensitive?: boolean; call?: string }
	| { type: "not_contains"; value: string; case_sensitive?: boolean; call?: string }
	| { type: "regex"; pattern: string; flags?: string; call?: string }
	| {
			type: "json_path";
			path: string;
			call?: string;
			equals?: unknown;
			one_of?: unknown[];
			matches?: string;
			exists?: boolean;
			/** With several matches: pass when any (default) or all of them satisfy the expectation. */
			match?: "any" | "all";
	  }
	| {
			type: "numeric";
			expected: number;
			tolerance?: number;
			tolerance_pct?: number;
			/** Read the number from this JSON path (tool responses only). */
			path?: string;
			/** Or capture it from the answer text: the first capture group of this regex. */
			pattern?: string;
			call?: string;
	  }
	| { type: "tool_ok"; call?: string }
	| { type: "llm_judge"; rubric: string; call?: string };

export type GraderType = GraderSpec["type"];

export interface CheckSpec {
	id: string;
	/** The expected fact, in words a reviewer can verify against the source. */
	fact: string;
	source: SourceRef;
	grader: GraderSpec;
}

export interface CallSpec {
	id: string;
	tool: string;
	args: Record<string, unknown>;
}

export interface CaseSpec {
	id: string;
	title: string;
	/** The user's task, as a real user would phrase it. Also the prompt for a baseline model. */
	task: string;
	calls: CallSpec[];
	checks: CheckSpec[];
	tags?: string[];
	/** File the case was loaded from (set by the loader). */
	file?: string;
}

export type ServerSpec =
	| {
			kind: "stdio";
			command: string;
			args?: string[];
			cwd?: string;
			env?: Record<string, string>;
	  }
	| {
			kind: "http";
			url: string;
			/** Name of the env var holding a bearer token. The value is never written anywhere. */
			bearerEnv?: string;
			headers?: Record<string, string>;
	  };

export type GradeStatus = "pass" | "fail" | "skipped" | "error";

export interface GradeResult {
	status: GradeStatus;
	detail: string;
}

export interface BaselineFile {
	/** Who or what produced the answers, e.g. "frontier model + web search". */
	label: string;
	model?: string;
	recorded_at?: string;
	notes?: string;
	/** Case id -> the baseline's full answer text. */
	answers: Record<string, string>;
}
