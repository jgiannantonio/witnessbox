import type { KeyReport } from "../keys.js";
import type { BaselineFile, TargetSpec } from "../types.js";
import type { Target } from "./adapter.js";
import { CommandTarget } from "./command.js";
import { FileTarget } from "./file.js";
import { HttpTarget } from "./http.js";
import { McpTarget } from "./mcp.js";

export * from "./adapter.js";
export { CommandTarget, execCommand } from "./command.js";
export { FileTarget } from "./file.js";
export { HttpTarget } from "./http.js";
export { McpTarget } from "./mcp.js";

/** Build the adapter for a target spec. File targets load (and validate) their answer file here. */
export function createTarget(
	spec: TargetSpec,
	opts: {
		answers?: BaselineFile;
		fetchImpl?: typeof fetch;
		sleep?: (ms: number) => Promise<void>;
		/** Collects unknown keys in a file target's answer file (default: they throw). */
		keys?: KeyReport;
	} = {},
): Target {
	switch (spec.kind) {
		case "mcp":
			return new McpTarget(spec);
		case "http":
			return new HttpTarget(spec, opts.fetchImpl, opts.sleep);
		case "command":
			return new CommandTarget(spec);
		case "file":
			return new FileTarget(spec, opts.answers, opts.keys);
	}
}
