/**
 * PKCE and `state` for the loopback login (RFC 7636, RFC 8252 §8.1, §8.9). Values stay in memory only —
 * never logged, printed or written to disk (docs/design/17_cli_security_review.md §5).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export interface Pkce {
	/** 32 random bytes, base64url — 43 characters (RFC 7636 §4.1) */
	verifier: string;
	/** base64url(SHA-256(verifier)) — S256 (RFC 7636 §4.2) */
	challenge: string;
}

export function createPkce(): Pkce {
	const verifier = randomBytes(32).toString('base64url');
	return { verifier, challenge: s256(verifier) };
}

export function s256(verifier: string): string {
	return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/** One-time CSRF value carried through the browser and checked on the callback */
export function createState(): string {
	return randomBytes(32).toString('base64url');
}

/** Constant-time comparison, so a forged callback learns nothing from response timing */
export function sameSecret(given: string | null, expected: string): boolean {
	if (given === null) return false;
	const a = Buffer.from(given);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}
