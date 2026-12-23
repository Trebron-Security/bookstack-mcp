import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { freePort, startHttpServer, waitFor } from './http-server.js';

// Regression tests for running HTTP servers in tests without fixed ports, so
// overlapping runs of the suite on one host cannot reach each other's servers.
const env = {
  ...process.env,
  MCP_OAUTH_ENABLE: 'false',
  // Never contacted: these tests only start and probe the server.
  BOOKSTACK_BASE_URL: 'http://127.0.0.1:9/unused',
  BOOKSTACK_TOKEN_ID: 'test',
  BOOKSTACK_TOKEN_SECRET: 'test'
};

test('waitFor returns the first truthy result and gives up at its deadline', async () => {
  let calls = 0;
  assert.equal(await waitFor(() => ++calls >= 3 && 'done', { intervalMs: 1 }), 'done');
  assert.equal(calls, 3);
  await assert.rejects(waitFor(() => false, { timeoutMs: 30, intervalMs: 5, what: 'nothing' }),
    /Timed out after 30 ms waiting for nothing/);
});

// The expiry tests mock Date and the global timers. A deadline read from Date.now()
// never arrives there, so a condition that never held hung the suite instead of failing.
// The test timeout turns a regression into a failure rather than a hang.
test('waitFor still gives up at its deadline while Date and the timers are mocked', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  await assert.rejects(waitFor(() => false, { timeoutMs: 50, intervalMs: 5, what: 'nothing' }),
    /Timed out after 50 ms waiting for nothing/);
});

test('servers started together take OS-assigned ports and report the port actually bound', async () => {
  const servers = await Promise.all([startHttpServer({ env }), startHttpServer({ env })]);
  try {
    const [a, b] = servers;
    assert.notEqual(a.port, b.port);
    for (const server of servers) {
      assert.ok(server.port > 0);
      assert.equal(server.attempts, 1);
      // MCP_HTTP_PORT=0 used to be logged as port 0 rather than the bound port.
      assert.match(server.logs(), new RegExp(`listening on http://127\\.0\\.0\\.1:${server.port}\\r?\\n`));
      assert.doesNotMatch(server.logs(), /listening on http:\/\/127\.0\.0\.1:0\b/);
      const health = await fetch(`${server.base}/health`);
      assert.equal(health.status, 200);
      await health.text();
    }
  } finally {
    await Promise.all(servers.map(server => server.stop()));
  }
  for (const server of servers) assert.notEqual(server.child.exitCode ?? server.child.signalCode, null, 'stop() waits for exit');
});

test('a reserved port taken by another server is retried on a fresh one without trusting that server', async () => {
  // Stands in for another run's server: it answers /health, so polling the port would be fooled.
  let blockerRequests = 0;
  const blocker = createServer((_req, res) => { blockerRequests++; res.end('{}'); });
  await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve));
  const taken = (blocker.address() as any).port as number;
  const reserved = [taken];
  const bases: string[] = [];
  try {
    const server = await startHttpServer({
      reservePort: async () => reserved.shift() ?? freePort(),
      env: base => { bases.push(base); return { ...env, MCP_SERVER_URL: base }; }
    });
    try {
      assert.equal(server.attempts, 2);
      assert.deepEqual(bases, [`http://127.0.0.1:${taken}`, server.base]);
      assert.notEqual(server.port, taken);
      assert.equal(blockerRequests, 0, 'readiness came from the child, not from whatever held the port');
      const health = await fetch(`${server.base}/health`);
      assert.equal(health.status, 200);
      await health.text();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>(resolve => blocker.close(() => resolve()));
  }
});

/** A Node --import argument that runs `code` in the server process before src/index.ts. */
const preload = (code: string) => ['--import', `data:text/javascript,${encodeURIComponent(code)}`];

test('the port comes from the server itself, not from the wording of its startup line', async () => {
  // Rewrites every "listening on" line, so the log names no port, or a wrong one.
  const server = await startHttpServer({
    env,
    nodeArgs: preload(`const error = console.error;
      console.error = (...args) => error(...args.map(arg =>
        typeof arg === 'string' ? arg.replace(/listening on .*/, 'ready on port 1') : arg));`)
  });
  try {
    assert.ok(server.port > 1);
    assert.doesNotMatch(server.logs(), /listening on/);
    assert.match(server.logs(), /ready on port 1/);
    const health = await fetch(`${server.base}/health`);
    assert.equal(health.status, 200);
    await health.text();
  } finally {
    await server.stop();
  }
});

test('a server that never reports a listening port fails with a clear message after the timeout', async () => {
  // listen() does nothing, and a timer keeps the process alive, as for a hung startup.
  const started = Date.now();
  await assert.rejects(startHttpServer({
    env,
    startupTimeoutMs: 3_000,
    nodeArgs: preload(`import { Server } from 'node:net';
      Server.prototype.listen = function () { return this; };
      setInterval(() => {}, 1000);`)
  }), (error: Error) => {
    assert.match(error.message, /did not start \(attempt 1: reported no listening port within 3000 ms; its last output: /);
    assert.doesNotMatch(error.message, /attempt 2/);
    return true;
  });
  assert.ok(Date.now() - started >= 3_000);
});

test('a server that fails to start for another reason is reported, not retried', async () => {
  let reservations = 0;
  await assert.rejects(startHttpServer({
    reservePort: async () => { reservations++; return freePort(); },
    env: () => ({ ...env, BOOKSTACK_ENABLE_WRITE: 'true', MCP_UPLOAD_BASE_URL: 'not a url' })
  }), (error: Error) => {
    // The reason carries the end of the server's own diagnostics.
    assert.match(error.message, /did not start \(attempt 1: exited \(1\) before listening: .*Server startup failed/);
    assert.doesNotMatch(error.message, /attempt 2/);
    return true;
  });
  assert.equal(reservations, 1);
});
