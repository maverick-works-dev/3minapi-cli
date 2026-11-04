/**
 * Device flow token polling — RFC 8628 §3.4, §3.5; docs/design/15_cli.md §7-1.
 *
 *   - Waits `interval` (default 5s) before every request; `slow_down` adds 5s for that and every later request
 *   - A network error, timeout, 5xx or `service_unavailable` is not a verdict: the wait doubles and polling continues (RFC 8628 §3.5)
 *   - Server-chosen waits are capped at DEVICE_POLL_INTERVAL_MAX_S and the whole wait at LOGIN_REQUEST_EXPIRES_S
 *   - Expiry ends the login; it is not restarted without the user running login again
 */
import { setTimeout as sleepFor } from 'node:timers/promises';
import { ApiError } from '../api.ts';
import {
	CliError,
	DEVICE_POLL_INTERVAL_MAX_S,
	DEVICE_POLL_INTERVAL_S,
	DEVICE_SLOW_DOWN_STEP_S,
	ExitCode,
	LOGIN_REQUEST_EXPIRES_S,
	type TokenResponse
} from '../domain/index.ts';

export interface DevicePollOptions {
	/** One `POST /cli/token` with the device code */
	exchange: () => Promise<TokenResponse>;
	/** Server `interval` — DEVICE_POLL_INTERVAL_S when absent or invalid */
	intervalS?: number;
	expiresInS: number;
	signal: AbortSignal;
	now?: () => number;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export const LOGIN_EXPIRED_MESSAGE =
	'the login request expired before it was approved. Run login again.';
export const LOGIN_DENIED_MESSAGE =
	'the login request was denied in the browser. Nothing was changed.';

export async function pollDeviceToken(opts: DevicePollOptions): Promise<TokenResponse> {
	const now = opts.now ?? Date.now;
	const sleep = opts.sleep ?? ((ms, signal) => sleepFor(ms, undefined, { signal }));
	const deadline =
		now() + clampSeconds(opts.expiresInS, LOGIN_REQUEST_EXPIRES_S, LOGIN_REQUEST_EXPIRES_S) * 1000;
	let intervalS = clampSeconds(opts.intervalS, DEVICE_POLL_INTERVAL_S, DEVICE_POLL_INTERVAL_MAX_S);
	let waitS = intervalS;

	for (;;) {
		try {
			await sleep(waitS * 1000, opts.signal);
		} catch {
			throw new CliError('login cancelled.', ExitCode.Interrupted);
		}
		if (now() >= deadline) throw new CliError(LOGIN_EXPIRED_MESSAGE);
		try {
			return await opts.exchange();
		} catch (err) {
			if (opts.signal.aborted) throw new CliError('login cancelled.', ExitCode.Interrupted);
			if (!(err instanceof ApiError)) throw err;
			switch (err.code) {
				case 'authorization_pending':
					waitS = intervalS;
					continue;
				case 'slow_down':
					intervalS = Math.min(intervalS + DEVICE_SLOW_DOWN_STEP_S, DEVICE_POLL_INTERVAL_MAX_S);
					waitS = intervalS;
					continue;
				case 'access_denied':
					throw new CliError(LOGIN_DENIED_MESSAGE);
				case 'expired_token':
					throw new CliError(LOGIN_EXPIRED_MESSAGE);
			}
			const transient =
				err.code === 'service_unavailable' ||
				(err.code === null && (err.status === null || err.status >= 500));
			if (transient) {
				waitS = Math.min(waitS * 2, DEVICE_POLL_INTERVAL_MAX_S);
				continue;
			}
			throw err;
		}
	}
}

/** A positive finite number of seconds, at most `max`; otherwise `fallback` */
function clampSeconds(value: unknown, fallback: number, max: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
	return Math.min(value, max);
}
