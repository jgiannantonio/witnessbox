/**
 * Unknown-key detection for suite files.
 *
 * The parsers read named keys and used to ignore the rest, so a typo (`gat:`, `timeot_ms:`) was a
 * silent false green. Every parsed level now declares the keys it accepts in ONE constant, and the
 * parser reads the level only through `guard`, which refuses to read a key outside that constant.
 * A key cannot be added to a parser without also being allowed, and a stray key is an error that
 * names the file, the path and the likely intended key, for every unknown key in one pass.
 */
import { SpecError } from "./errors.js";

type Obj = Record<string, unknown>;

export interface UnknownKey {
	/** The file the key is in (empty when the parser was called without one). */
	file: string;
	/** Where in the file, ending with the key, e.g. `targets[1].command.timeot_ms`. */
	path: string;
	key: string;
	/** An allowed key within edit distance 2. */
	suggestion?: string;
}

const EDIT_LIMIT = 2;

function editDistance(a: string, b: string): number {
	let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const cur = [i];
		for (let j = 1; j <= b.length; j++)
			cur[j] = Math.min(
				(prev[j] as number) + 1,
				(cur[j - 1] as number) + 1,
				(prev[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		prev = cur;
	}
	return prev[b.length] as number;
}

/** The allowed key closest to `key`, if it is within edit distance 2 (and not a rewrite of a tiny key). */
export function suggestKey(key: string, allowed: readonly string[]): string | undefined {
	let best: string | undefined;
	let bestD = Number.POSITIVE_INFINITY;
	for (const a of allowed) {
		const d = editDistance(key.toLowerCase(), a.toLowerCase());
		if (d < bestD) {
			bestD = d;
			best = a;
		}
	}
	return best !== undefined && bestD <= EDIT_LIMIT && bestD < key.length ? best : undefined;
}

export function describeUnknownKey(u: UnknownKey): string {
	const hint = u.suggestion ? `; did you mean \`${u.suggestion}\`?` : "";
	return `${u.file ? `${u.file}: ` : ""}${u.path}: unknown key${hint}`;
}

/** Every unknown key found in a suite file set; fatal unless `allow` is set. */
export class UnknownKeysError extends SpecError {
	constructor(
		readonly unknown: readonly UnknownKey[],
		also?: string,
	) {
		super(
			[
				`${unknown.length} unknown key(s) found. A misspelled key is ignored, which can pass a run that never checked what you meant, so this is an error:`,
				...unknown.map((u) => `  ${describeUnknownKey(u)}`),
				"Fix the key, or pass --allow-unknown-keys (or set allow_unknown_keys: true in witnessbox.yaml) to continue with warnings.",
				...(also ? [`Also: ${also}`] : []),
			].join("\n"),
		);
		this.name = "UnknownKeysError";
	}
}

/** Collects the unknown keys of one load. Strict unless `allow` is set. */
export class KeyReport {
	readonly found: UnknownKey[] = [];
	/** The file being parsed; the paths in the report are relative to it. */
	file = "";
	private seen = new Set<string>();

	constructor(public allow = false) {}

	add(where: string, key: string, allowed: readonly string[]): void {
		let rel = where.replace(/ \((?:case|check|target) [^)]*\)/g, "");
		if (this.file && rel.startsWith(this.file)) rel = rel.slice(this.file.length);
		rel = rel.replace(/^[\s:.]+/, "");
		const suggestion = suggestKey(key, allowed);
		const u: UnknownKey = {
			file: this.file,
			path: rel ? `${rel}.${key}` : key,
			key,
			...(suggestion ? { suggestion } : {}),
		};
		const id = `${u.file}\0${u.path}`;
		if (this.seen.has(id)) return;
		this.seen.add(id);
		this.found.push(u);
	}

	/** Throw if there are unknown keys and they are not allowed; otherwise return them as warning lines. */
	settle(): string[] {
		if (this.found.length === 0) return [];
		if (!this.allow) throw new UnknownKeysError(this.found);
		return this.found.map(describeUnknownKey);
	}

	/** What to throw for an error raised while parsing: unknown keys found so far come first. */
	explain(err: unknown): unknown {
		if (err instanceof UnknownKeysError || this.allow || this.found.length === 0) return err;
		return new UnknownKeysError(this.found, err instanceof Error ? err.message : String(err));
	}

	/** Run one parse. Without a shared report the call is strict on its own: unknown keys throw at the end. */
	static scope<T>(shared: KeyReport | undefined, fn: (k: KeyReport) => T): T {
		const k = shared ?? new KeyReport(false);
		try {
			const out = fn(k);
			// Alone, a parse has no caller to report to: unknown keys throw, or (allowed by the file) warn.
			if (!shared) for (const w of k.settle()) process.stderr.write(`witnessbox: warning: ${w}\n`);
			return out;
		} catch (err) {
			throw k.explain(err);
		}
	}
}

/**
 * The only way a parser reads a mapping: record every key not in `allowed`, and hand back a view
 * that throws if the parser itself reads a key outside `allowed` (a parser/allow-list mismatch is a
 * bug in witnessbox, caught by the first test that parses that level).
 */
export function guard(raw: Obj, allowed: readonly string[], where: string, keys: KeyReport): Obj {
	const ok = new Set(allowed);
	for (const k of Object.keys(raw)) if (!ok.has(k)) keys.add(where, k, allowed);
	const check = (p: string | symbol): void => {
		if (typeof p === "string" && !ok.has(p))
			throw new Error(
				`witnessbox bug: ${where} reads "${p}", which is not in its allowed keys (${allowed.join(", ")})`,
			);
	};
	return new Proxy(raw, {
		get(t, p, r) {
			check(p);
			return Reflect.get(t, p, r);
		},
		has(t, p) {
			check(p);
			return Reflect.has(t, p);
		},
	});
}
