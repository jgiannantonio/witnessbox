/**
 * Credential redaction for everything witnessbox prints or writes.
 *
 * Callers build output without raw tokens; this is the second line of defence. Known secret
 * values (read from the env vars the run was told about) are reduced to their first 4 characters,
 * and any residual `Bearer <token>` text is masked by pattern.
 */

/** Reduce a secret to its first 4 characters. */
export function maskSecret(value: string): string {
	return value.length <= 4 ? "****" : `${value.slice(0, 4)}…`;
}

export type Redactor = (text: string) => string;

const HTML: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (ch) => HTML[ch] as string);
const escapeJson = (s: string): string => JSON.stringify(s).slice(1, -1);
const ENCODINGS: ((s: string) => string)[] = [(s) => s, escapeJson, escapeHtml, (s) => escapeHtml(escapeJson(s))];

/**
 * The ways a secret can appear in what witnessbox writes, each with its masked form. Transcripts and
 * `scorecard.json` hold JSON strings and the HTML scorecard holds escaped text, so a secret containing
 * `"`, `\`, `&`, `<`, `>` or `'` is written escaped, not verbatim. Each escaped form is masked with the
 * same escaping applied to its first 4 characters, so the output stays valid JSON or HTML.
 */
function secretForms(secret: string): [form: string, masked: string][] {
	const forms: [string, string][] = [];
	for (const enc of ENCODINGS) {
		const form = enc(secret);
		const masked = secret.length <= 4 ? "****" : `${enc(secret.slice(0, 4))}…`;
		if (!forms.some(([f]) => f === form)) forms.push([form, masked]);
	}
	return forms;
}

/**
 * Secrets as they can come back. An env value pasted or read from a file often ends in a newline, and
 * `fetch` drops whitespace around a header value, so the server sees and may repeat the trimmed secret.
 * Masking that also covers the untrimmed one. Under 4 characters there is too little to match on.
 */
function trimmedSecrets(secrets: readonly string[]): string[] {
	return [...new Set(secrets.map((s) => s.trim()).filter((s) => s.length >= 4))];
}

export function makeRedactor(secrets: readonly string[]): Redactor {
	// Longest first so a secret that contains another is masked whole.
	const known = trimmedSecrets(secrets)
		.flatMap(secretForms)
		.sort((a, b) => b[0].length - a[0].length);
	return (text: string): string => {
		let out = text;
		for (const [form, masked] of known) out = out.split(form).join(masked);
		return out.replace(
			/([Bb]earer)\s+([A-Za-z0-9._~+/=-]{8,})/g,
			(_m, label: string, tok: string) => `${label} ${maskSecret(tok)}`,
		);
	};
}

/** Secret values to redact: the values of the named env vars that are set. */
export function secretsFromEnv(names: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
	return names.map((n) => env[n]).filter((v): v is string => typeof v === "string" && v.length >= 4);
}

/** True when any known secret survives in the text, verbatim or JSON- or HTML-escaped. */
export function containsSecret(text: string, secrets: readonly string[]): boolean {
	return trimmedSecrets(secrets).some((s) => secretForms(s).some(([form]) => text.includes(form)));
}
