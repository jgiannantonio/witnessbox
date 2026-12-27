/**
 * witnessbox library API. The CLI (witnessbox run / probe / call / gate / validate) is built on these.
 */
export {
	brierScore,
	type Calibration,
	calibrate,
	DEFAULT_BINS,
	expectedCalibrationError,
	type ReliabilityBucket,
	reliability,
} from "./calibration.js";
export {
	assertKnownFailuresMatch,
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
	parseHttpJudge,
	parseHttpRequest,
	parseKnownFailures,
	parseTarget,
	SpecError,
	type SuiteConfig,
} from "./case.js";
export {
	BlockedError,
	type CallOutcome,
	describeServer,
	McpSession,
	type OpenOptions,
	serverEnvNames,
	type ToolInfo,
	viewsOf,
} from "./client.js";
export { evaluateGate, exitCodeFor, type GateOptions, type GateResult, type Verdict } from "./gate.js";
export {
	createHttpJudge,
	type HttpJudge,
	type HttpJudgeInput,
	httpJudgeFromConfig,
} from "./graders/http-judge.js";
export {
	type GradeContext,
	gradeCheck,
	gradeProbability,
	type Judge,
	type JudgeInput,
	type JudgeVerdict,
	type Subject,
} from "./graders/index.js";
export { createJudge, JUDGE_ENV, judgeFromEnv, judgePrompt, parseVerdict } from "./graders/llm-judge.js";
export { renderHtml } from "./html.js";
export { type HttpResult, requestEnvNames, sendRequest } from "./http-request.js";
export { JsonPathError, parseJsonPath, queryJsonPath } from "./jsonpath.js";
export {
	describeUnknownKey,
	KeyReport,
	type UnknownKey,
	UnknownKeysError,
} from "./keys.js";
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
export {
	assertNoLeaks,
	DEFAULT_MAX_SOURCE_AGE_DAYS,
	preflight,
	type RunOptions,
	resolveTargets,
	runEnvNames,
	runSuite,
} from "./runner.js";
export {
	type CaseRow,
	type CheckRow,
	gatedTarget,
	ratio,
	renderMarkdown,
	type Scorecard,
	type ScorecardTarget,
	type Tally,
	type TargetCaseRow,
	upgradeScorecard,
	writeScorecard,
} from "./scorecard.js";
export { type Started, startAll } from "./start.js";
export {
	CommandTarget,
	createTarget,
	FileTarget,
	HttpTarget,
	McpTarget,
	type Target,
	type TargetCaseResult,
	type TargetContext,
	type TargetInfo,
} from "./targets/index.js";
export { checkPlaceholders, envRefs, expandEnv, fillString, fillValue } from "./template.js";
export { Transcript, type TranscriptRow } from "./transcript.js";
export type * from "./types.js";
