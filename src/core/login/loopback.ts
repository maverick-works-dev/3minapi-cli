/**
 * Loopback redirect receiver for browser login — docs/design/15_cli.md §7-1, RFC 8252 §7.3, §8.3.
 *
 * Invariants (docs/design/17_cli_security_review.md §5):
 *   - Binds 127.0.0.1 only, on an OS-chosen port; open only while the login waits
 *   - Host header must be exactly `127.0.0.1:<port>` (DNS rebinding)
 *   - Only `GET /callback` with the matching `state` is accepted, once; anything else gets 400 and is ignored
 *   - The listener closes as soon as a callback is accepted; that one response is held until the login finishes
 *     (capped at CALLBACK_HOLD_MS), then redirects to the server's result page or answers with a local page
 *   - Responses carry no external resources or scripts, are not cached and send no referrer, so the code does not leak
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
	CliError,
	ExitCode,
	LOOPBACK_CALLBACK_PATH,
	LOOPBACK_REDIRECT_HOST,
	type LoginOutcome
} from '../domain/index.ts';
import { sameSecret } from './pkce.ts';

export type CallbackResult = { kind: 'code'; code: string } | { kind: 'denied' };

export interface CallbackServer {
	port: number;
	/** Settles once: the first accepted callback, expiry, or abort */
	result: Promise<CallbackResult>;
	/**
	 * Answers the held callback once: a redirect to `resultUrl?result=<outcome>` when both are given, otherwise a local
	 * page for the outcome (null = not known, e.g. interrupted). No-op if it was already answered or the browser left.
	 */
	reply(outcome: LoginOutcome | null, resultUrl: string | null): void;
	/** Stops waiting. A held callback still unanswered gets the "check the terminal" page */
	close(): void;
}

/** The callback server could not listen on 127.0.0.1 — the caller falls back to the device flow */
export class LoopbackUnavailable extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'LoopbackUnavailable';
	}
}

const MIN_PORT = 1024;
const MAX_CODE_LENGTH = 512;
/** How long the accepted callback waits for the login to finish before it answers with the local page */
export const CALLBACK_HOLD_MS = 10_000;

export interface CallbackServerOptions {
	state: string;
	/** Wait cap — the request lifetime */
	timeoutMs: number;
	signal: AbortSignal;
	/** Cap on holding the accepted callback; CALLBACK_HOLD_MS when omitted */
	holdMs?: number;
}

export function startCallbackServer(opts: CallbackServerOptions): Promise<CallbackServer> {
	let settle!: (r: CallbackResult) => void;
	let fail!: (e: Error) => void;
	const result = new Promise<CallbackResult>((resolve, reject) => {
		settle = resolve;
		fail = reject;
	});
	// Rejections are handled by whoever awaits result; this keeps an early abort from being reported as unhandled
	result.catch(() => {});

	let port = 0;
	let done = false;
	let timer: NodeJS.Timeout | undefined;
	/** The accepted callback's response, until it is answered or the browser drops it */
	let held: ServerResponse | null = null;
	let holdTimer: NodeJS.Timeout | undefined;

	const server = createServer((req, res) => {
		const outcome = handle(req, port, opts.state, done);
		if (!outcome.result) {
			send(res, 400, PAGES.bad);
			return;
		}
		// Settle now: the code is already in hand even if the browser drops the connection before the reply
		done = true;
		settle(outcome.result);
		clearTimeout(timer);
		// One callback only: no new connections from here on; the held one stays open until it is answered
		server.close();
		server.closeIdleConnections();
		held = res;
		res.once('close', () => {
			held = null;
			finish();
		});
		holdTimer = setTimeout(() => reply(null, null), opts.holdMs ?? CALLBACK_HOLD_MS);
		holdTimer.unref();
	});
	server.on('clientError', (_err, socket) => socket.destroy());

	function reply(outcome: LoginOutcome | null, resultUrl: string | null): void {
		const res = held;
		held = null;
		clearTimeout(holdTimer);
		if (res === null || res.headersSent) return;
		if (outcome !== null && resultUrl !== null) {
			redirect(res, `${resultUrl}?result=${outcome}`);
		} else {
			send(res, 200, PAGES[outcome ?? 'unknown']);
		}
	}

	const onAbort = () => {
		if (done) {
			reply(null, null);
			return;
		}
		finish();
		fail(new CliError('login cancelled.', ExitCode.Interrupted));
	};
	let finished = false;
	function finish(): void {
		if (finished) return;
		finished = true;
		clearTimeout(timer);
		clearTimeout(holdTimer);
		opts.signal.removeEventListener('abort', onAbort);
		server.close();
		server.closeAllConnections();
	}

	return new Promise((resolve, reject) => {
		const onListenError = (err: Error) => {
			reject(new LoopbackUnavailable(`cannot listen on ${LOOPBACK_REDIRECT_HOST}: ${err.message}`));
		};
		server.once('error', onListenError);
		server.listen(0, LOOPBACK_REDIRECT_HOST, () => {
			// From here on a server error ends the wait instead of being swallowed
			server.off('error', onListenError);
			server.on('error', (err) => {
				finish();
				fail(new CliError(`the login callback server failed: ${err.message}`));
			});
			const address = server.address();
			port = typeof address === 'object' && address !== null ? address.port : 0;
			if (port < MIN_PORT) {
				server.close();
				reject(new LoopbackUnavailable(`unusable callback port ${port}`));
				return;
			}
			if (opts.signal.aborted) {
				onAbort();
			} else {
				opts.signal.addEventListener('abort', onAbort, { once: true });
				timer = setTimeout(() => {
					finish();
					fail(new CliError('the login request expired before it was approved. Run login again.'));
				}, opts.timeoutMs);
			}
			resolve({
				port,
				result,
				reply,
				close: () => {
					if (held !== null) {
						reply(null, null);
					} else if (!done) {
						done = true;
						finish();
					}
					// Once a callback is accepted, its response's own 'close' ends the server, so a reply just sent is not cut off
				}
			});
		});
	});
}

interface Outcome {
	result?: CallbackResult;
}

function handle(req: IncomingMessage, port: number, state: string, done: boolean): Outcome {
	const bad: Outcome = {};
	if ((req.headers.host ?? '').toLowerCase() !== `${LOOPBACK_REDIRECT_HOST}:${port}`) return bad;
	if (req.method !== 'GET') return bad;
	const url = new URL(req.url ?? '/', `http://${LOOPBACK_REDIRECT_HOST}:${port}`);
	if (url.pathname !== LOOPBACK_CALLBACK_PATH) return bad;
	if (done) return bad;
	if (!sameSecret(url.searchParams.get('state'), state)) return bad;

	const error = url.searchParams.get('error');
	if (error !== null) {
		// access_denied is the only error the approval page sends (docs/design/14_cli_host.md §3-6 A)
		return error === 'access_denied' ? { result: { kind: 'denied' } } : bad;
	}
	const code = url.searchParams.get('code');
	if (code === null || code === '' || code.length > MAX_CODE_LENGTH) return bad;
	return { result: { kind: 'code', code } };
}

interface Page {
	title: string;
	body: string;
}

const PAGES: Record<LoginOutcome | 'unknown' | 'bad', Page> = {
	ok: {
		title: 'Logged in',
		body: 'This PC is connected to 3Min API. You can close this tab — the terminal shows the details.'
	},
	denied: { title: 'Login denied', body: 'Nothing was changed. You can close this tab.' },
	failed: {
		title: 'Login failed',
		body: 'The approval could not be completed. Check the terminal, then run login again.'
	},
	unknown: {
		title: 'Check the terminal',
		body: 'The approval reached this PC. The terminal shows whether logging in finished. You can close this tab.'
	},
	bad: {
		title: 'Link not valid',
		body: 'This login link is not valid here. Return to the terminal.'
	}
};

const STYLE =
	':root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;' +
	'font:16px/1.5 system-ui,sans-serif;background:#fafafa;color:#18181b}' +
	'main{max-width:28rem;margin:1rem;padding:2rem;border:1px solid #e4e4e7;border-radius:12px;background:#fff}' +
	'h1{margin:0 0 .5rem;font-size:1.25rem}p{margin:0;color:#52525b}' +
	'@media (prefers-color-scheme:dark){body{background:#09090b;color:#fafafa}' +
	'main{background:#18181b;border-color:#27272a}p{color:#a1a1aa}}';
/** The inline style is allowed by hash, so the page still loads nothing and runs nothing */
const STYLE_HASH = createHash('sha256').update(STYLE).digest('base64');

const BASE_HEADERS = {
	'cache-control': 'no-store',
	'referrer-policy': 'no-referrer',
	'x-content-type-options': 'nosniff',
	connection: 'close'
} as const;

function send(res: ServerResponse, status: number, page: Page): void {
	const html =
		'<!doctype html><html lang="en"><meta charset="utf-8">' +
		'<meta name="viewport" content="width=device-width,initial-scale=1">' +
		`<title>3Min API CLI — ${page.title}</title><style>${STYLE}</style>` +
		`<main><h1>${page.title}</h1><p>${page.body}</p></main>\n`;
	res.writeHead(status, {
		...BASE_HEADERS,
		'content-type': 'text/html; charset=utf-8',
		'content-security-policy': `default-src 'none'; style-src 'sha256-${STYLE_HASH}'`
	});
	res.end(html);
}

/** `no-referrer` here also governs the redirected request, so the approval page's URL is not sent onward */
function redirect(res: ServerResponse, location: string): void {
	res.writeHead(302, {
		...BASE_HEADERS,
		location,
		'content-security-policy': "default-src 'none'",
		'content-length': '0'
	});
	res.end();
}
