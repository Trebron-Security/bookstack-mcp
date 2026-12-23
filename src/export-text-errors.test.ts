import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Item 2 exports its content, item 4 exports nothing, and BookStack refuses item 7.
test('book and chapter text exports refuse empty content and report BookStack errors as page exports do', async () => {
  const api = createServer((req, res) => {
    const match = /^\/api\/(pages|chapters|books)\/(\d+)\/export\/(markdown|html|plaintext)$/.exec(req.url!);
    if (!match) {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    if (match[2] === '7') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 403, message: 'SYNTHETIC_REMOTE_BODY' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    // Items 10 and 11 are empty items named 0 and 123: BookStack's plain text export is
    // the name and a blank line.
    const named: Record<string, string> = { '10': '0\n\n', '11': '123\n\n' };
    res.end(match[2] === '4' ? '' : named[match[2]] ?? `Exported ${req.url}`);
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(api.address() as any).port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const client = new Client({ name: 'export-text-errors', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: { ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false', BOOKSTACK_BASE_URL: base, BOOKSTACK_TOKEN_ID: 't', BOOKSTACK_TOKEN_SECRET: 't' },
    stderr: 'pipe'
  });
  const call = async (name: string, id: number, format: string) => {
    const result = await client.callTool({ name, arguments: { id, format } });
    return { isError: result.isError === true, text: (result.content as any)[0].text as string };
  };
  try {
    await client.connect(transport);
    for (const [tool, path] of [['export_page', 'pages'], ['export_chapter', 'chapters'], ['export_book', 'books']]) {
      for (const format of ['markdown', 'html', 'plaintext']) {
        assert.deepEqual(await call(tool, 2, format), { isError: false, text: `Exported /api/${path}/2/export/${format}` });
        assert.deepEqual(await call(tool, 4, format), { isError: true, text: `Empty ${format} content returned from BookStack API` }, `${tool} ${format}`);
        // BookStack's status is kept and its response body is left out.
        assert.deepEqual(await call(tool, 7, format), { isError: true, text: 'BookStack request failed (HTTP 403; ERR_BAD_REQUEST)' });
      }
    }
    // An export that reads as JSON is returned as written, not parsed into 0 and refused
    // as empty, or into the number 123.
    for (const tool of ['export_page', 'export_chapter', 'export_book']) {
      assert.deepEqual(await call(tool, 10, 'plaintext'), { isError: false, text: '0\n\n' }, tool);
      assert.deepEqual(await call(tool, 11, 'plaintext'), { isError: false, text: '123\n\n' }, tool);
    }
  } finally {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
