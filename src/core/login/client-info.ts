/**
 * What the CLI says about this PC when starting a login (docs/design/14_cli_host.md §3-6) and which flow it uses
 * (docs/design/15_cli.md §7-1).
 */
import type { LoginClient } from '../domain/index.ts';

const NAME_MAX = 50;
const FALLBACK_NAME = '3minapi-host';

/** The server trims and requires 1–50 code points — sent already trimmed and cut so a long host name still logs in */
export function loginClient(
	hostname: string,
	platform: NodeJS.Platform,
	arch: string,
	version: string
): LoginClient {
	const trimmed = [...hostname.trim()].slice(0, NAME_MAX).join('').trim();
	return {
		name: trimmed === '' ? FALLBACK_NAME : trimmed,
		platform: `${platform}-${arch}`,
		cli_version: version
	};
}

export type LoginFlow = 'loopback' | 'device';

/**
 * Device flow when asked, over SSH, or on Linux without a display — a browser on this machine either does not exist
 * or is not the one the user sees. Otherwise loopback: a cross-device flow should not be used on one device (RFC 10027 §5).
 * `loopback` overrides the detection, for remote shells whose callback port reaches the user's browser (port forwarding)
 */
export function chooseFlow(
	choice: { device: boolean; loopback: boolean },
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform
): LoginFlow {
	if (choice.device) return 'device';
	if (choice.loopback) return 'loopback';
	if (env.SSH_CONNECTION) return 'device';
	if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return 'device';
	return 'loopback';
}
