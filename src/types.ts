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
			/** Read the number from this JSON path (JSON responses only). With several matches, any may satisfy it. */
			path?: string;
			/** Or capture it from the answer text: the first capture group of this regex. */
			pattern?: string;
			call?: string;
	  }
	| { type: "tool_ok"; call?: string }
	| {
			type: "probability";
			/** JSON path to a probability (0..1) or to a map of label -> probability. */
			path: string;
			/** true/false for a single probability; the correct label for a map. */
			expected: boolean | string;
			/** Decision threshold for pass/fail and accuracy (default 0.5). */
			threshold?: number;
			call?: string;
	  }
	| { type: "llm_judge"; rubric: string; call?: string }
	| {
			type: "http_judge";
			/** A yes/no question about the answer, sent to the configured HTTP classifier. */
			question: string;
			/** Pass when P(yes) >= threshold (expected true, the default) or below it (expected false). */
			expected?: boolean;
			threshold?: number;
			call?: string;
	  };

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

export type VarValue = string | number | boolean;

export interface CaseSpec {
	id: string;
	title: string;
	/** The user's task, as a real user would phrase it. The input for http and command targets ({{task}}). */
	task: string;
	/** Scripted MCP tool calls. Only MCP targets read them; empty for cases that only run against other targets. */
	calls: CallSpec[];
	/** Named values for request and command templates ({{vars.name}}). */
	vars?: Record<string, VarValue>;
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

/** One probabilistic prediction and what actually happened (1) or did not (0). */
export interface ProbabilityPoint {
	p: number;
	outcome: 0 | 1;
}

export interface GradeResult {
	status: GradeStatus;
	detail: string;
	/** probability checks only: the points this check adds to the calibration metrics. */
	points?: ProbabilityPoint[];
}

/** A template-built HTTP request: used by the http target and the http_judge grader. */
export interface HttpRequestSpec {
	url: string;
	method: string;
	/** Values may reference env vars as ${NAME}; they are read at run time and redacted. */
	headers: Record<string, string>;
	/** An object (sent as JSON, placeholders filled in string values) or a string template. */
	body?: unknown;
	timeoutMs?: number;
}

export type TargetKind = "mcp" | "http" | "command" | "file";

interface TargetBase {
	/** Unique within the suite; the scorecard column name. */
	name: string;
	/** Optional display label, e.g. "Frontier model, recorded 2026-12-07". */
	label?: string;
}

export type TargetSpec =
	| (TargetBase & { kind: "mcp"; server: ServerSpec })
	| (TargetBase & {
			kind: "http";
			request: HttpRequestSpec;
			/** JSON path into the response body that holds the answer; default: the whole body. */
			extract?: string;
	  })
	| (TargetBase & {
			kind: "command";
			/** Argument vector, no shell. Placeholders ({{task}}, {{vars.x}}) are filled per case. */
			argv: string[];
			/** Text written to stdin (placeholders filled). */
			stdin?: string;
			cwd: string;
			/** Extra env for the command; values may reference ${NAME} (read at run time and redacted). */
			env?: Record<string, string>;
			timeoutMs?: number;
			/** Parse stdout as JSON and read the answer at this path; default: all of stdout. */
			extract?: string;
	  })
	| (TargetBase & { kind: "file"; path: string });

/** A process the suite needs running during the run, e.g. a local server under test. */
export interface StartSpec {
	argv: string[];
	cwd: string;
	env?: Record<string, string>;
	/** URL polled until it answers (any HTTP status) before cases run. */
	waitFor?: string;
	timeoutMs?: number;
}

/** The http_judge grader's classifier endpoint. */
export interface HttpJudgeSpec {
	request: HttpRequestSpec;
	/** JSON path to P(yes) in the classifier's response. */
	probability: string;
	threshold?: number;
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
