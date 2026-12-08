/**
 * witnessbox library API. The CLI (witnessbox run / probe / call / gate / validate) is built on these.
 */
export {
	findCaseFiles,
	findConfig,
	type KnownFailure,
	loadBaseline,
	loadCases,
	loadConfig,
	loadKnownFailures,
	parseBaseline,
	parseCase,
	parseGrader,
	parseKnownFailures,
	SpecError,
	type SuiteConfig,
} from "./case.js";
export {
	BlockedError,
	type CallOutcome,
	describeServer,
	McpSession,
	type OpenOptions,
	type ToolInfo,
	viewsOf,
} from "./client.js";
export { evaluateGate, exitCodeFor, type GateOptions, type GateResult, type Verdict } from "./gate.js";
export {
	type GradeContext,
	gradeCheck,
	type Judge,
	type JudgeInput,
	type JudgeVerdict,
	type Subject,
} from "./graders/index.js";
export { createJudge, JUDGE_ENV, judgeFromEnv, judgePrompt, parseVerdict } from "./graders/llm-judge.js";
export { JsonPathError, parseJsonPath, queryJsonPath } from "./jsonpath.js";
export {
	classifyEmptyArgs,
	type EmptyArgsResult,
	type EmptyArgsVerdict,
	errorShapeIssues,
	estimateTokens,
	measureToolsList,
	type ProbeOptions,
	type ProbeReport,
	renderProbeMarkdown,
	runProbes,
} from "./probes.js";
export { makeRedactor, maskSecret, type Redactor } from "./redact.js";
export { assertNoLeaks, DEFAULT_MAX_SOURCE_AGE_DAYS, type RunOptions, runSuite } from "./runner.js";
export {
	type CaseRow,
	type CheckRow,
	ratio,
	renderMarkdown,
	type Scorecard,
	type Tally,
	writeScorecard,
} from "./scorecard.js";
export { Transcript, type TranscriptRow } from "./transcript.js";
export type * from "./types.js";
