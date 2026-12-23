// Test-only helpers for running the server over a real HTTP socket. Excluded from
// the build (tsconfig.json), so nothing here ships in dist/.
//
// Fixed ports let two overlapping runs of the suite on one host (parallel
// worktrees, CI jobs sharing a runner) reach each other's servers. Every server
// started here binds a port the OS hands out, and readiness comes from the child
// itself: a preload (report-address.ts) sends the address its HTTP server bound
// over IPC. It never depends on whichever process happens to answer /health on a
// guessed port, nor on the wording of the startup log line.
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const SERVER_ENTRY = fileURLToPath(new URL('../index.ts', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const REPORT_ADDRESS = new URL('./report-address.ts', import.meta.url).href;
// Sent by report-address.ts once a server in the child is listening.
const LISTENING_MESSAGE = 'bookstack-mcp-test:listening';

/**
 * Polls `check` until it returns a truthy value, which is returned. Use this
 * instead of a fixed sleep for anything that finishes in the background: a
 * concurrent run of the suite can slow every timer and disk operation.
 *
 * The deadline is read from performance.now() and the polls sleep through the
 * named node:timers/promises import, neither of which node:test's mock timers
 * replace, so it still gives up on time in a test that mocks Date.
 */
export async function waitFor<T>(
  check: () => T | Promise<T>,
  { timeoutMs = 30_000, intervalMs = 20, what = 'condition' }: { timeoutMs?: number; intervalMs?: number; what?: string } = {}
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (performance.now() >= deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(intervalMs);
  }
}

/**
 * A loopback port that was free a moment ago. Another process can bind it
 * before the caller does; startHttpServer() retries when that happens.
 */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

export interface HttpServerProcess {
  readonly child: ChildProcess;
  readonly port: number;
  /** `http://127.0.0.1:<port>`, without a trailing slash. */
  readonly base: string;
  /** How many processes were started to get this one listening. */
  readonly attempts: number;
  /** Everything the server has written to stderr so far. */
  logs(): string;
  /** Stops the server and waits for the process and its output to close. */
  stop(): Promise<void>;
}

export interface StartHttpServerOptions {
  /**
   * The child's environment. A plain object lets the server pick any free port
   * itself (MCP_HTTP_PORT=0) and report it, which cannot collide. A function is
   * for servers that must know their own URL at startup (MCP_SERVER_URL,
   * MCP_UPLOAD_BASE_URL): it receives the base URL of a port reserved here.
   * MCP_TRANSPORT, MCP_HTTP_HOST and MCP_HTTP_PORT are always set by the helper.
   */
  env: NodeJS.ProcessEnv | ((base: string) => NodeJS.ProcessEnv);
  /** Extra Node arguments placed after `--import tsx` and the address-reporting preload, such as another `--import`. */
  nodeArgs?: string[];
  /** Per attempt; tsx startup under emulation or on a loaded host takes seconds. */
  startupTimeoutMs?: number;
  /** Attempts when a reserved port was taken before the server could bind it. */
  maxAttempts?: number;
  /** Source of reserved ports; replaceable so the retry can be tested. */
  reservePort?: () => Promise<number>;
}

interface Launched { child: ChildProcess; logs: () => string; stop: () => Promise<void> }

/** Starts `src/index.ts` over HTTP on an OS-assigned loopback port. */
export async function startHttpServer(options: StartHttpServerOptions): Promise<HttpServerProcess> {
  const { env, nodeArgs = [], startupTimeoutMs = 60_000, maxAttempts = 5, reservePort = freePort } = options;
  const failures: string[] = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const requested = typeof env === 'function' ? await reservePort() : 0;
    const childEnv = typeof env === 'function' ? env(`http://${HOST}:${requested}`) : env;
    const server = launch(childEnv, requested, nodeArgs);
    const outcome = await listening(server, requested, startupTimeoutMs);
    if (typeof outcome === 'number') {
      return { ...server, port: outcome, base: `http://${HOST}:${outcome}`, attempts: attempt };
    }
    await server.stop();
    failures.push(`attempt ${attempt}: ${outcome}`);
    // Only a lost race for a reserved port is worth another try.
    if (requested === 0 || !/EADDRINUSE/.test(server.logs())) break;
  }
  throw new Error(`HTTP test server did not start (${failures.join('; ')})`);
}

function launch(env: NodeJS.ProcessEnv, requested: number, nodeArgs: string[]): Launched {
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', REPORT_ADDRESS, ...nodeArgs, SERVER_ENTRY], {
    cwd: REPO_ROOT,
    // The IPC channel carries the bound address. It stays open until the child exits:
    // disconnecting it from this side stops 'close' from ever being emitted.
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...env, MCP_TRANSPORT: 'http', MCP_HTTP_HOST: HOST, MCP_HTTP_PORT: String(requested) }
  });
  let stderr = '';
  // Drain stderr for the whole run so the child never blocks on a full pipe.
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
  // 'close' follows the exit once stderr is fully read, so the logs are complete.
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.on('error', () => {});
  const stop = async () => {
    if (child.pid === undefined) return;
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    // SIGTERM runs the server's graceful shutdown; do not let a stuck one hang the suite.
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try { await closed; } finally { clearTimeout(timer); }
  };
  return { child, logs: () => stderr, stop };
}

/** Resolves with the port the child reports, or with why it never listened. */
async function listening({ child, logs }: Launched, requested: number, timeoutMs: number): Promise<number | string> {
  const tail = () => logs().trim().split(/\r?\n/).slice(-5).join(' | ') || 'no output';
  const reported = await new Promise<number | string>(resolve => {
    const finish = (value: number | string) => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('close', onClose);
      child.off('error', onError);
      resolve(value);
    };
    // Only a server on the test host counts; the HTTP listener is the only one the
    // server starts, but nothing else in the child is taken for it.
    const onMessage = (message: unknown) => {
      const { type, host, port } = (message ?? {}) as { type?: unknown; host?: unknown; port?: unknown };
      if (type === LISTENING_MESSAGE && host === HOST && Number.isInteger(port)) finish(port as number);
    };
    const onClose = (code: number | null, signal: string | null) =>
      finish(`exited (${signal ?? code}) before listening: ${tail()}`);
    const onError = (error: Error) => finish(`could not be started: ${error.message}`);
    const timer = setTimeout(() => finish(`reported no listening port within ${timeoutMs} ms; its last output: ${tail()}`), timeoutMs);
    child.on('message', onMessage);
    child.once('close', onClose);
    child.once('error', onError);
  });
  if (typeof reported === 'string') return reported;
  if (reported === 0 || (requested !== 0 && reported !== requested)) {
    return `reported port ${reported}, expected ${requested || 'a free port'}`;
  }
  // The port is bound by this child, so /health is answered by it and nothing else.
  try {
    const health = await fetch(`http://${HOST}:${reported}/health`);
    await health.text();
    return health.ok ? reported : `/health answered ${health.status}`;
  } catch (error) {
    return `/health failed: ${(error as Error).message}`;
  }
}
