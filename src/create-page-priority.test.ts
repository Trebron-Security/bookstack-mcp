import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// create_page sends priority with the page (BookStack v23.08+ applies it on create), so
// a page that must sort first needs no second update_page call. When the saved page has
// another priority (an older BookStack, or a book whose sort rule renumbers its pages),
// the caller is told, and no follow-up write is attempted because it would not stick.
test('create_page sets priority in the create request and reports when BookStack does not keep it', async () => {
  const requests: { method: string; path: string; body?: any }[] = [];
  // How the mock BookStack stores priority on create: apply it as asked, return it as a
  // numeric string, ignore it and append the page last, or leave it out of the response.
  let mode: 'apply' | 'string' | 'ignore' | 'missing' = 'apply';
  const api = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const path = req.url!.split('?')[0];
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    if (path.startsWith('/api/pages')) requests.push({ method: req.method!, path, body });
    if (req.method === 'POST' && path === '/api/pages') {
      const asked = body.priority;
      const priority = mode === 'ignore' || asked === undefined ? 7 : mode === 'string' ? String(asked) : asked;
      const { priority: _p, ...rest } = body;
      res.end(JSON.stringify({
        id: 5, book_id: 2, chapter_id: body.chapter_id ?? 0, slug: 'entry', draft: false, editor: 'wysiwyg',
        revision_count: 1, updated_at: '2026-12-04T00:00:00.000000Z', tags: [], ...rest,
        ...(mode === 'missing' ? {} : { priority }),
        raw_html: body.html, html: body.html, markdown: '', text: 'entry'
      }));
    } else if (path.startsWith('/api/pages')) {
      res.statusCode = 500;
      res.end('{}');
    } else {
      res.end(JSON.stringify({ data: [{ id: 2, slug: 'book' }], total: 1 }));
    }
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as any).port;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const client = new Client({ name: 'bookstack-create-priority', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: {
      ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false',
      BOOKSTACK_BASE_URL: `http://127.0.0.1:${port}`,
      BOOKSTACK_TOKEN_ID: 'test', BOOKSTACK_TOKEN_SECRET: 'test', BOOKSTACK_ENABLE_WRITE: 'true'
    },
    stderr: 'pipe'
  });
  const create = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'create_page', arguments: { name: 'Entry', book_id: 2, chapter_id: 3, html: '<p>entry</p>', ...args } });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const text = (result.content as any[])[0].text as string;
    return { text, json: JSON.parse(text) };
  };
  try {
    await client.connect(transport);
    const tool = (await client.listTools()).tools.find(t => t.name === 'create_page');
    assert.equal((tool?.inputSchema.properties as any)?.priority?.type, 'integer');

    // Applied on create: the value travels in the one POST, coerced from a string.
    const first = await create({ priority: '0' });
    assert.deepEqual(requests, [{
      method: 'POST', path: '/api/pages',
      body: { name: 'Entry', book_id: 2, chapter_id: 3, html: '<p>entry</p>', priority: 0 }
    }]);
    assert.equal(first.json.priority, 0);
    // An HTML page's write echo is its stored HTML (the content fallback change).
    assert.equal(first.json.content_format, 'raw');
    assert.equal(first.json.content, '<p>entry</p>');
    assert.equal('warning' in first.json, false);

    // Omitting priority leaves the request as it was, and BookStack picks the position.
    requests.length = 0;
    const plain = await create({});
    assert.equal('priority' in requests[0].body, false);
    assert.equal(plain.json.priority, 7);
    assert.equal('warning' in plain.json, false);

    // A numeric string from BookStack is the same priority.
    mode = 'string';
    requests.length = 0;
    const stringy = await create({ priority: 4, include_content: false });
    assert.equal(requests.length, 1);
    assert.equal('warning' in stringy.json, false);

    // Not kept: the page exists, the response says so first, and nothing else is written.
    mode = 'ignore';
    requests.length = 0;
    const ignored = await create({ priority: 0 });
    assert.equal(Object.keys(ignored.json)[0], 'warning');
    assert.match(ignored.json.warning, /page was created \(do not create it again\), but BookStack saved priority 7, not 0\./);
    assert.match(ignored.json.warning, /automatic sort rule.*update_page cannot change it/);
    assert.equal(ignored.json.id, 5);
    assert.equal(ignored.json.priority, 7);
    assert.equal(ignored.json.url, `http://127.0.0.1:${port}/books/book/page/entry`);
    assert.deepEqual(requests.map(r => r.method), ['POST']);

    requests.length = 0;
    const receipt = await create({ priority: 0, include_content: false });
    assert.equal(Object.keys(receipt.json)[0], 'warning');
    assert.equal(receipt.json.priority, 7);
    assert.equal('content' in receipt.json, false);
    assert.deepEqual(requests.map(r => r.method), ['POST']);

    // A response without a priority cannot confirm the request, so it is reported too.
    mode = 'missing';
    const unconfirmed = await create({ priority: 0, include_content: false });
    assert.match(unconfirmed.json.warning, /saved priority none, not 0/);

    // Invalid values are refused before BookStack sees a request.
    requests.length = 0;
    for (const priority of [-1, 1.5, 'first']) {
      const invalid = await client.callTool({ name: 'create_page', arguments: { name: 'Entry', book_id: 2, html: '<p>x</p>', priority } });
      assert.equal(invalid.isError, true, `priority ${priority} should be rejected`);
    }
    assert.equal(requests.length, 0, 'invalid priority must not reach BookStack');
  } finally {
    await client.close();
    await transport.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
