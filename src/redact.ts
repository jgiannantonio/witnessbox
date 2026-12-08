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

export function makeRedactor(secrets: readonly string[]): Redactor {
	// Longest first so a secret that contains another is masked whole.
	const known = [...new Set(secrets.filter((s) => s && s.length >= 4))].sort((a, b) => b.length - a.length);
	return (text: string): string => {
		let out = text;
		for (const s of known) out = out.split(s).join(maskSecret(s));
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

/** True when any known secret survives verbatim in the text. */
export function containsSecret(text: string, secrets: readonly string[]): boolean {
	return secrets.some((s) => s.length >= 4 && text.includes(s));
}
