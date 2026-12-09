/** File target: answers recorded earlier (a plain-model baseline, a previous release, a human). */
import { basename } from "node:path";
import { loadBaseline } from "../case.js";
import type { KeyReport } from "../keys.js";
import type { BaselineFile, CaseSpec, TargetSpec } from "../types.js";
import type { Target, TargetCaseResult, TargetInfo } from "./adapter.js";

type FileSpec = Extract<TargetSpec, { kind: "file" }>;

export class FileTarget implements Target {
	readonly kind = "file" as const;
	readonly answers: BaselineFile;

	constructor(
		readonly spec: FileSpec,
		answers?: BaselineFile,
		keys?: KeyReport,
	) {
		this.answers = answers ?? loadBaseline(spec.path, keys);
	}

	get name(): string {
		return this.spec.name;
	}

	info(): TargetInfo {
		return {
			name: this.name,
			kind: this.kind,
			description: `file: ${basename(this.spec.path)}`,
			label: this.spec.label ?? this.answers.label,
			...(this.answers.model ? { model: this.answers.model } : {}),
			...(this.answers.recorded_at ? { recorded_at: this.answers.recorded_at } : {}),
		};
	}

	envNames(): string[] {
		return [];
	}

	async runCase(c: CaseSpec): Promise<TargetCaseResult> {
		const text = this.answers.answers[c.id];
		if (text === undefined) return { outcomes: [], subject: null, missing: true };
		return { outcomes: [], subject: { kind: "baseline", text } };
	}
}
