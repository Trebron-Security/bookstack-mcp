import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const BOOKS = [{ id: 2, slug: 'manual' }];

/** A mock BookStack API and an MCP client talking to this server over stdio. */
async function connect(handler: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void) {
  const api = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const url = new URL(req.url!, 'http://bookstack.test');
    if (req.method === 'GET' && url.pathname === '/api/books') {
      res.end(JSON.stringify({ data: BOOKS, total: BOOKS.length }));
      return;
    }
    await handler(req, res, url);
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as any).port;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const client = new Client({ name: 'bookstack-get-book', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: {
      ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false',
      BOOKSTACK_BASE_URL: `http://127.0.0.1:${port}`,
      BOOKSTACK_TOKEN_ID: 'test', BOOKSTACK_TOKEN_SECRET: 'test',
      BOOKSTACK_ENABLE_WRITE: 'false', BOOKSTACK_RETRY_TIMEOUT_MS: '1000'
    },
    stderr: 'pipe'
  }));
  const close = async () => {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  };
  return { client, port, close };
}

test('get_book can leave out the contents tree and keeps metadata and tags', async () => {
  const contents = [
    { id: 10, name: 'Setup', slug: 'setup', book_id: 2, type: 'chapter', priority: 1,
      pages: [{ id: 20, name: 'Install', slug: 'install', book_id: 2, chapter_id: 10, draft: false, template: false, priority: 1 }] },
    { id: 21, name: 'Overview', slug: 'overview', book_id: 2, chapter_id: 0, type: 'page', draft: false, template: false, priority: 2 }
  ];
  const book = {
    id: 2, name: 'Manual', slug: 'manual', description: 'How we work',
    description_html: '<p>How we work, see <a href="https://example.com/docs">docs</a></p>',
    created_at: '2026-12-01T00:00:00.000000Z', updated_at: '2026-12-02T00:00:00.000000Z',
    created_by: { id: 1, name: 'Admin', slug: 'admin' }, updated_by: { id: 1, name: 'Admin', slug: 'admin' },
    owned_by: { id: 1, name: 'Admin', slug: 'admin' }, default_template_id: null, cover: null,
    tags: [{ name: 'Type', value: 'Manual', order: 0 }, { name: 'Reviewed', value: '', order: 1 }],
    contents
  };
  const reads: string[] = [];
  const { client, port, close } = await connect((req, res, url) => {
    if (req.method === 'GET' && url.pathname === '/api/books/2') {
      reads.push(url.search);
      res.end(JSON.stringify(book));
      return;
    }
    res.writeHead(404).end('{}');
  });
  const read = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'get_book', arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const text = (result.content as any[])[0].text as string;
    return { text, json: JSON.parse(text) };
  };

  try {
    const tool = (await client.listTools()).tools.find(t => t.name === 'get_book');
    assert.equal((tool?.inputSchema.properties as any)?.include_contents?.type, 'boolean');
    assert.equal(tool?.annotations?.readOnlyHint, true);

    // Omitting the option, or passing true, keeps the previous response.
    const { url: _url, ...rest } = (await read({ id: 2 })).json;
    assert.deepEqual(rest, book);
    assert.deepEqual((await read({ id: '2', include_contents: true })).json.contents, contents);

    const meta = await read({ id: 2, include_contents: false });
    assert.equal('contents' in meta.json, false);
    const { contents: _contents, ...withoutContents } = book;
    assert.deepEqual(meta.json, { ...withoutContents, url: `http://127.0.0.1:${port}/books/manual` });
    assert.ok(meta.text.length < JSON.stringify(book).length);

    // The option is the server's own; BookStack's book read is unchanged.
    assert.deepEqual(reads, ['', '', '']);

    const invalid = await client.callTool({ name: 'get_book', arguments: { id: 2, include_contents: 'no' } });
    assert.equal(invalid.isError, true);
    assert.equal(reads.length, 3);

    // get_page's spelling, include_content, works here too: tool input is not strict, so
    // without it the key would be dropped silently and the whole tree returned.
    assert.equal((tool?.inputSchema.properties as any)?.include_content?.type, 'boolean');
    assert.deepEqual((await read({ id: 2, include_content: false })).json, meta.json);
    assert.deepEqual((await read({ id: 2, include_content: true })).json.contents, contents);
    assert.deepEqual((await read({ id: 2, include_content: false, include_contents: false })).json, meta.json);
    // Both spellings with different values are refused before BookStack is called.
    const before = reads.length;
    const conflicting = await client.callTool({ name: 'get_book', arguments: { id: 2, include_content: false, include_contents: true } });
    assert.equal(conflicting.isError, true);
    assert.match((conflicting.content as any[])[0].text, /include_content and include_contents .* different values/);
    assert.equal(reads.length, before);
  } finally {
    await close();
  }
});
