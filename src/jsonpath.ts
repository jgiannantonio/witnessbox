/**
 * A small JSONPath subset, enough for checks on tool responses.
 *
 *   $              the document
 *   .name          child by name          ['name'] / ["name"]  child by quoted name
 *   .*  [*]        every child
 *   [n]            array index (negative counts from the end)
 *   [?(@.a.b OP literal)]  filter the children of an array (or object values), where OP is
 *                  ==  !=  <  <=  >  >=  and literal is a quoted string, number, true, false or null.
 *                  [?(@.a)] keeps children where the member exists and is not null.
 *
 * Anything else (slices, recursive descent, scripts, && / ||) is rejected with an error rather than
 * silently misread: a check that cannot express what it means should fail at load, not pass at run.
 */

export class JsonPathError extends Error {
	constructor(path: string, detail: string) {
		super(`invalid JSONPath "${path}": ${detail}`);
		this.name = "JsonPathError";
	}
}

type Literal = string | number | boolean | null;
type Op = "==" | "!=" | "<" | "<=" | ">" | ">=";

type Segment =
	| { kind: "name"; name: string }
	| { kind: "index"; index: number }
	| { kind: "wildcard" }
	| { kind: "filter"; member: string[]; op: Op | "exists"; literal: Literal };

function parseLiteral(text: string, path: string): Literal {
	const t = text.trim();
	if (t === "true") return true;
	if (t === "false") return false;
	if (t === "null") return null;
	if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
	const q = /^'((?:[^'\\]|\\.)*)'$|^"((?:[^"\\]|\\.)*)"$/.exec(t);
	if (q) return (q[1] ?? q[2] ?? "").replace(/\\(.)/g, "$1");
	throw new JsonPathError(path, `bad literal ${t}`);
}

function parseMember(text: string, path: string): string[] {
	const t = text.trim();
	if (!/^@(\.[A-Za-z0-9_$-]+)+$/.test(t))
		throw new JsonPathError(path, `filter operand must look like @.member, got ${t}`);
	return t.slice(2).split(".");
}

function parseFilter(body: string, path: string): Segment {
	if (/&&|\|\|/.test(body)) throw new JsonPathError(path, "&& and || are not supported in filters");
	const m = /^(.*?)\s*(==|!=|<=|>=|<|>)\s*(.*)$/.exec(body.trim());
	if (!m) return { kind: "filter", member: parseMember(body, path), op: "exists", literal: null };
	return {
		kind: "filter",
		member: parseMember(m[1] ?? "", path),
		op: m[2] as Op,
		literal: parseLiteral(m[3] ?? "", path),
	};
}

export function parseJsonPath(path: string): Segment[] {
	if (!path.startsWith("$")) throw new JsonPathError(path, "must start with $");
	const segs: Segment[] = [];
	let i = 1;
	while (i < path.length) {
		const c = path[i];
		if (c === ".") {
			if (path[i + 1] === ".") throw new JsonPathError(path, "recursive descent (..) is not supported");
			if (path[i + 1] === "*") {
				segs.push({ kind: "wildcard" });
				i += 2;
				continue;
			}
			const m = /^[A-Za-z_$][A-Za-z0-9_$-]*/.exec(path.slice(i + 1));
			if (!m) throw new JsonPathError(path, `expected a member name at position ${i + 1}`);
			segs.push({ kind: "name", name: m[0] });
			i += 1 + m[0].length;
			continue;
		}
		if (c === "[") {
			const rest = path.slice(i);
			if (rest.startsWith("[?(")) {
				const end = rest.indexOf(")]");
				if (end === -1) throw new JsonPathError(path, "unterminated filter");
				segs.push(parseFilter(rest.slice(3, end), path));
				i += end + 2;
				continue;
			}
			const m = /^\[(\*|-?\d+|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\]/.exec(rest);
			if (!m) throw new JsonPathError(path, `unsupported bracket expression at position ${i}`);
			const inner = m[1] as string;
			if (inner === "*") segs.push({ kind: "wildcard" });
			else if (/^-?\d+$/.test(inner)) segs.push({ kind: "index", index: Number(inner) });
			else segs.push({ kind: "name", name: parseLiteral(inner, path) as string });
			i += m[0].length;
			continue;
		}
		throw new JsonPathError(path, `unexpected "${c}" at position ${i}`);
	}
	return segs;
}

function children(v: unknown): unknown[] {
	if (Array.isArray(v)) return v;
	if (v !== null && typeof v === "object") return Object.values(v);
	return [];
}

function readMember(v: unknown, member: string[]): unknown {
	let cur = v;
	for (const k of member) {
		if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return undefined;
		cur = (cur as Record<string, unknown>)[k];
	}
	return cur;
}

function compare(a: unknown, op: Op, b: Literal): boolean {
	switch (op) {
		case "==":
			return a === b;
		case "!=":
			return a !== b;
		default: {
			if (typeof a !== typeof b || (typeof a !== "number" && typeof a !== "string")) return false;
			const x = a as number | string;
			const y = b as number | string;
			return op === "<" ? x < y : op === "<=" ? x <= y : op === ">" ? x > y : x >= y;
		}
	}
}

/** Every value the path selects (an empty list when nothing matches). */
export function queryJsonPath(doc: unknown, path: string): unknown[] {
	let nodes: unknown[] = [doc];
	for (const seg of parseJsonPath(path)) {
		const next: unknown[] = [];
		for (const n of nodes) {
			switch (seg.kind) {
				case "name":
					if (n !== null && typeof n === "object" && !Array.isArray(n) && seg.name in n)
						next.push((n as Record<string, unknown>)[seg.name]);
					break;
				case "index":
					if (Array.isArray(n)) {
						const idx = seg.index < 0 ? n.length + seg.index : seg.index;
						if (idx >= 0 && idx < n.length) next.push(n[idx]);
					}
					break;
				case "wildcard":
					next.push(...children(n));
					break;
				case "filter":
					for (const child of children(n)) {
						const v = readMember(child, seg.member);
						const keep = seg.op === "exists" ? v !== undefined && v !== null : compare(v, seg.op, seg.literal);
						if (keep) next.push(child);
					}
					break;
			}
		}
		nodes = next;
	}
	return nodes;
}
