import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

test('HTTP start-up on a port in use exits with code 1 and one line, no stack trace', async () => {
  const holder = createServer();
  await new Promise<void>((resolve, reject) => {
    holder.once('error', reject);
    holder.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = holder.address() as AddressInfo;
  try {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        MCP_TRANSPORT: 'http',
        MCP_HTTP_HOST: '127.0.0.1',
        MCP_HTTP_PORT: String(port),
        MCP_OAUTH_ENABLE: 'false',
        // Never contacted: the server stops before it handles a request.
        BOOKSTACK_BASE_URL: 'http://127.0.0.1:9/unused',
        BOOKSTACK_TOKEN_ID: 'test',
        BOOKSTACK_TOKEN_SECRET: 'test'
      }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 60_000);
    const code = await new Promise<number | null>(resolve => child.once('close', resolve));
    clearTimeout(timer);

    assert.equal(code, 1, stderr);
    assert.deepEqual(stderr.split(/\r?\n/).filter(line => line.includes('EADDRINUSE')), [
      `BookStack MCP server could not listen on http://127.0.0.1:${port}: ` +
        'the port is already in use (EADDRINUSE). Stop the other process or set MCP_HTTP_PORT to a free port.'
    ], stderr);
    assert.doesNotMatch(stderr, /^\s+at /m, 'no stack trace');
    assert.equal(stdout, '', 'stdout stays clear');
  } finally {
    await new Promise<void>(resolve => holder.close(() => resolve()));
  }
});
