import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AxiosAdapter, AxiosError } from 'axios';
import { BookStackRateLimitError, rateLimitedAdapter, retryDelay } from './rate-limit.js';
import { Semaphore } from './semaphore.js';

const config = { timeout: 30000, headers: {} } as any;

// The request deadline runs on the global setTimeout, backoff waits on
// node:timers/promises' setTimeout, and the budget left before a retry is read from
// Date.now(). The timing tests mock all three with node:test's mock timers, so a
// deadline or backoff ends only on tick(), after the step it must interrupt,
// however busy the host is. Mocked time never runs out by itself, so those tests
// also get a real time limit: a regression fails them instead of hanging the run.
const mockClock = (t: TestContext) => t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
const mocked = { timeout: 45_000 };
/** Waits, without the mocked setTimeout, until `check` holds. */
async function until(check: () => boolean, what: string) {
  const deadline = performance.now() + 30_000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}
/** Silences the retry log and returns a wait for the nth backoff: the adapter logs
 * each retry just before it starts the backoff timer. */
function backoffs(t: TestContext) {
  const log = t.mock.method(console, 'error', () => {});
  return (n: number) => until(() => log.mock.callCount() >= n, `backoff ${n}`);
}

function limited(config: any, retryAfter: string): AxiosError {
  return new AxiosError('429', undefined, config, undefined, {
    status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': retryAfter },
    data: {}, config
  });
}

test('Retry-After seconds and dates are capped; invalid headers use backoff', () => {
  assert.equal(retryDelay('999999', 1), 30000);
  assert.equal(retryDelay(new Date(Date.now() + 3600000).toUTCString(), 1), 30000);
  assert.equal(retryDelay('0', 1), 0);
  assert.equal(retryDelay('-1', 1), 0);
  assert.equal(retryDelay('not a date', 3), 4000);
  assert.equal(retryDelay(undefined, 10), 30000);
});

test('retries can recover and do not hold a concurrency permit during backoff', mocked, async (t) => {
  mockClock(t);
  const backoff = backoffs(t);
  const limiter = new Semaphore(1);
  let attempts = 0;
  const adapter = rateLimitedAdapter(async cfg => {
    if (++attempts === 1) throw limited(cfg, '0.02');
    return { data: 'ok' } as any;
  }, limiter, 1000);
  const request = adapter(config);
  await backoff(1);
  // The 20 ms backoff cannot end before tick(), so another caller gets the permit during it.
  let ran = false;
  const other = limiter.run(async () => { ran = true; });
  await until(() => ran, 'a free permit during backoff');
  await other;
  t.mock.timers.tick(19);
  // Real time goes well past the 20 ms Retry-After. A backoff on the mocked clock still
  // waits; one that escaped the mock, as a named import of setTimeout does, would retry.
  const paused = performance.now();
  await until(() => performance.now() - paused >= 100, 'real time to pass');
  assert.equal(attempts, 1, 'no retry before Retry-After has passed');
  t.mock.timers.tick(1);
  assert.equal((await request).data, 'ok');
  assert.equal(attempts, 2);
});

test('sustained 429s stop after five retries with a distinct caller error', async () => {
  let attempts = 0;
  const adapter = rateLimitedAdapter(async cfg => {
    attempts++;
    throw limited(cfg, '0');
  }, new Semaphore(1), 1000);
  await assert.rejects(adapter(config), error => {
    assert.ok(error instanceof BookStackRateLimitError);
    assert.equal(error.code, 'BOOKSTACK_RATE_LIMITED');
    assert.match(error.message, /HTTP 429.*Try again later/);
    return true;
  });
  assert.equal(attempts, 6);
});

test('does not wait for Retry-After when it cannot fit in the remaining budget', async () => {
  let attempts = 0;
  const adapter = rateLimitedAdapter(async cfg => {
    attempts++;
    throw limited(cfg, '99999');
  }, new Semaphore(1), 100);
  await assert.rejects(adapter(config), BookStackRateLimitError);
  assert.equal(attempts, 1);
});

test('total deadline aborts an in-flight attempt following a 429', mocked, async (t) => {
  mockClock(t);
  const backoff = backoffs(t);
  let attempts = 0;
  const adapter = rateLimitedAdapter(async cfg => {
    if (++attempts === 1) throw limited(cfg, '0');
    return new Promise((_resolve, reject) => {
      cfg.signal!.addEventListener!('abort', () => reject(new Error('aborted')));
    });
  }, new Semaphore(1), 30);
  const request = assert.rejects(adapter(config), BookStackRateLimitError);
  await backoff(1);
  t.mock.timers.tick(0); // ends the zero-length backoff, not the budget
  // The second attempt never answers; only the 30 ms budget can end it.
  await until(() => attempts === 2, 'the attempt after the 429');
  t.mock.timers.tick(30);
  await request;
  assert.equal(attempts, 2);
});

test('deadline removes queued work without sending a late request or leaking permits', mocked, async (t) => {
  mockClock(t);
  const limiter = new Semaphore(1);
  await limiter.acquire();
  let attempts = 0;
  const base: AxiosAdapter = async () => { attempts++; return { data: 'ok' } as any; };
  const queued = assert.rejects(rateLimitedAdapter(base, limiter, 20)(config), { code: 'ETIMEDOUT' });
  t.mock.timers.tick(20);
  await queued;
  limiter.release();
  assert.equal((await rateLimitedAdapter(base, limiter, 1000)(config)).data, 'ok');
  assert.equal(attempts, 1);
});

test('caller cancellation interrupts backoff instead of starting another attempt', mocked, async (t) => {
  mockClock(t);
  const backoff = backoffs(t);
  const controller = new AbortController();
  let attempts = 0;
  const adapter = rateLimitedAdapter(async cfg => {
    attempts++;
    throw limited(cfg, '0.1');
  }, new Semaphore(1), 1000);
  const request = adapter({ ...config, signal: controller.signal });
  await backoff(1);
  // Time does not move, so only the abort can end the 100 ms backoff.
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  assert.equal(attempts, 1);
});

test('retryOn429: false fails the first 429 at once instead of resending the request', mocked, async (t) => {
  mockClock(t);
  let attempts = 0;
  const adapter = rateLimitedAdapter(async cfg => {
    attempts++;
    throw limited(cfg, '0.5');
  }, new Semaphore(1), 10000);
  let settled = false;
  const request = assert.rejects(adapter({ ...config, retryOn429: false }), (error: unknown) =>
    error instanceof BookStackRateLimitError && error.retryAfterMs === 500).finally(() => { settled = true; });
  // Mocked time stands still, so a backoff of any length, even 0 ms, would keep the
  // request pending until tick(). Without one it fails before the event loop's next turn.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, true, 'no backoff before failing');
  await request;
  assert.equal(attempts, 1);
});
