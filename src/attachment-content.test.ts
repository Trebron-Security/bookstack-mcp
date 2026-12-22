import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { waitFor } from './test-support/http-server.js';

// BookStack's attachment read returns a file attachment's whole file, base64-encoded,
// as `content`, and a link attachment's URL in the same field. get_attachment leaves
// the file out unless include_content is true, and returns a link's URL as `link`.
const MIB = 1024 * 1024;
const CSV = Buffer.from('name,value\nalpha,1\n');
const LINK = 'https://docs.example.com/runbook';
const user = { id: 3, name: 'Editor', slug: 'editor' };

function record(id: number, name: string, external: boolean, content: string) {
  return {
    id, name, extension: external ? '' : 'csv', uploaded_to: 42, external, order: id,
    created_by: user, updated_by: user,
    created_at: '2026-12-01T00:00:00.000000Z', updated_at: '2026-12-02T00:00:00.000000Z',
    links: {
      html: `<a target="_blank" href="https://wiki.example.com/attachments/${id}">${name}</a>`,
      markdown: `[${name}](https://wiki.example.com/attachments/${id})`
    },
    content
  };
}

const attachments: Record<string, any> = {
  '/api/attachments/1': record(1, 'notes.csv', false, CSV.toString('base64')),
  '/api/attachments/2': record(2, 'Runbook', true, LINK),
  '/api/attachments/3': record(3, 'over.bin', false, Buffer.alloc(MIB + 1, 7).toString('base64')),
  '/api/attachments/4': record(4, 'limit.bin', false, Buffer.alloc(MIB, 7).toString('base64')),
  // Every base64 padding case: none, '==' and '='.
  '/api/attachments/10': record(10, 'empty.txt', false, ''),
  '/api/attachments/11': record(11, 'one.txt', false, Buffer.from('a').toString('base64')),
  '/api/attachments/12': record(12, 'two.txt', false, Buffer.from('ab').toString('base64')),
  '/api/attachments/13': record(13, 'three.txt', false, Buffer.from('abc').toString('base64'))
};

// A file far larger than include_content returns, which BookStack streams in full inside
// its read. `huge` records how much of it the mock sent before the server stopped reading.
const HUGE_ID = 5;
const HUGE_BASE64_CHARS = 32 * MIB;
const huge = { sent: 0, finished: false, closed: false };
const hugeListing = {
  id: HUGE_ID, name: 'huge.bin', extension: 'bin', uploaded_to: 42, external: false, order: HUGE_ID,
  created_at: '2026-12-01T00:00:00.000000Z', updated_at: '2026-12-02T00:00:00.000000Z', created_by: 3, updated_by: 3
};

function streamHugeAttachment(res: import('node:http').ServerResponse) {
  const split = 'CONTENT_SPLIT';
  const [head, tail] = JSON.stringify(record(HUGE_ID, 'huge.bin', false, split)).split(split);
  const chunk = 'A'.repeat(64 * 1024);
  res.on('error', () => {});
  res.on('close', () => { huge.closed = true; });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.write(head);
  const pump = () => {
    while (huge.sent < HUGE_BASE64_CHARS) {
      if (res.destroyed) return;
      huge.sent += chunk.length;
      if (!res.write(chunk)) { res.once('drain', pump); return; }
    }
    res.end(tail, () => { huge.finished = true; });
  };
  pump();
}

test('get_attachment returns details without file content unless asked, and caps content size', async () => {
  const requests: string[] = [];
  const api = createServer((req, res) => {
    requests.push(req.url!);
    const url = new URL(req.url!, 'http://bookstack.test');
    if (url.pathname === `/api/attachments/${HUGE_ID}`) return streamHugeAttachment(res);
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/attachments') {
      const listed = url.searchParams.get('filter[id]') === String(HUGE_ID) ? [hugeListing] : [];
      res.end(JSON.stringify({ data: listed, total: listed.length }));
      return;
    }
    const body = attachments[req.url!];
    if (body) res.end(JSON.stringify(body));
    else res.writeHead(404).end('{}');
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as any).port;
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const client = new Client({ name: 'attachment-content', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: {
      ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false',
      BOOKSTACK_BASE_URL: `http://127.0.0.1:${port}`,
      BOOKSTACK_TOKEN_ID: 't', BOOKSTACK_TOKEN_SECRET: 't'
    },
    stderr: 'pipe'
  });
  const call = (args: Record<string, unknown>) => client.callTool({ name: 'get_attachment', arguments: args });
  const get = async (args: Record<string, unknown>) => {
    const result = await call(args);
    assert.notEqual(result.isError, true, JSON.stringify(result).slice(0, 500));
    const text = (result.content as any[])[0].text as string;
    return { text, json: JSON.parse(text) };
  };
  try {
    await client.connect(transport);
    const tool = (await client.listTools()).tools.find(t => t.name === 'get_attachment');
    assert.equal((tool?.inputSchema.properties as any)?.include_content?.type, 'boolean');

    // A file attachment: every field BookStack returns except the file, plus its size.
    const file = await get({ id: 1 });
    assert.deepEqual(file.json, {
      id: 1, name: 'notes.csv', extension: 'csv', uploaded_to: 42, external: false, order: 1,
      created_by: user, updated_by: user,
      created_at: '2026-12-01T00:00:00.000000Z', updated_at: '2026-12-02T00:00:00.000000Z',
      links: attachments['/api/attachments/1'].links,
      download_url: `http://127.0.0.1:${port}/attachments/1`,
      size_bytes: CSV.length
    });
    assert.deepEqual(requests, ['/api/attachments/1'], 'include_content never reaches BookStack');

    // Opting in returns the file as BookStack sent it, labelled as base64.
    const withContent = await get({ id: 1, include_content: true });
    assert.equal(withContent.json.content, CSV.toString('base64'));
    assert.equal(withContent.json.content_encoding, 'base64');
    assert.equal(withContent.json.size_bytes, CSV.length);
    assert.equal(Buffer.from(withContent.json.content, 'base64').toString(), CSV.toString());
    assert.equal(requests.at(-1), '/api/attachments/1');
    assert.equal((await get({ id: 1, include_content: false })).json.content, undefined);

    // A link attachment shows its URL as link whether or not content is asked for.
    for (const args of [{ id: 2 }, { id: '2', include_content: true }]) {
      const link = await get(args);
      assert.equal(link.json.external, true);
      assert.equal(link.json.link, LINK);
      assert.equal('content' in link.json, false);
      assert.equal('size_bytes' in link.json, false);
      assert.equal(link.json.download_url, `http://127.0.0.1:${port}/attachments/2`);
    }

    // A large file costs a short response by default.
    const big = await get({ id: 3 });
    assert.equal(big.json.size_bytes, MIB + 1);
    assert.equal('content' in big.json, false);
    assert.ok(big.text.length < 800, `metadata is ${big.text.length} chars`);

    // Over the limit, include_content is refused with the size and the limit, without the file.
    const refused = await call({ id: 3, include_content: true });
    assert.equal(refused.isError, true);
    const message = (refused.content as any[])[0].text as string;
    assert.match(message, /Attachment 3 is 1\.01 MiB \(1048577 bytes\); include_content returns files up to 1 MiB \(1048576 bytes\)/);
    assert.match(message, /without include_content/);
    assert.ok(message.length < 400, 'the refusal does not carry the file');

    // Exactly at the limit is allowed.
    const atLimit = await get({ id: 4, include_content: true });
    assert.equal(atLimit.json.size_bytes, MIB);
    assert.equal(Buffer.from(atLimit.json.content, 'base64').length, MIB);

    // size_bytes is the decoded size for every padding case.
    for (const [id, size] of [[10, 0], [11, 1], [12, 2], [13, 3]]) {
      assert.equal((await get({ id })).json.size_bytes, size, `attachment ${id}`);
    }

    // A file far over the limit is not downloaded: the read is cut off a little past what a
    // 1 MiB file needs, and the details come from the attachment list instead.
    const sinceHuge = requests.length;
    const large = await get({ id: HUGE_ID });
    assert.deepEqual(large.json, {
      ...hugeListing,
      download_url: `http://127.0.0.1:${port}/attachments/${HUGE_ID}`,
      size_note: 'Larger than 1 MiB (1048576 bytes), so the file was not downloaded and its exact size is not known.'
    });
    const [read, listing] = requests.slice(sinceHuge);
    assert.equal(read, `/api/attachments/${HUGE_ID}`);
    const listed = new URL(listing, 'http://bookstack.test');
    assert.equal(listed.pathname, '/api/attachments');
    assert.equal(listed.searchParams.get('filter[id]'), String(HUGE_ID));
    assert.equal(requests.length, sinceHuge + 2);
    // The mock sees the connection close only once the abort reaches it, which a loaded host
    // can delay past any fixed sleep. 'close' also follows a complete send, so wait for it and
    // then check which of the two it was.
    await waitFor(() => huge.closed, { what: 'the attachment read to be closed' });
    assert.equal(huge.finished, false, 'the whole file was sent');
    assert.equal(huge.closed, true, 'the server is still reading the file');
    assert.ok(huge.sent < 8 * MIB, `${huge.sent} bytes of the file were sent before the read stopped`);

    // With include_content it is refused without the exact size and without the list read.
    huge.sent = 0;
    huge.closed = false;
    const sinceRefusal = requests.length;
    const hugeRefused = await call({ id: HUGE_ID, include_content: true });
    assert.equal(hugeRefused.isError, true);
    assert.match((hugeRefused.content as any[])[0].text, /Attachment 5 is larger than 1 MiB \(1048576 bytes\); include_content returns files up to that size/);
    assert.deepEqual(requests.slice(sinceRefusal), [`/api/attachments/${HUGE_ID}`]);

    // IDs must be whole numbers; a bad one never reaches BookStack.
    const before = requests.length;
    for (const id of [1.5, 0]) assert.equal((await call({ id })).isError, true);
    assert.equal(requests.length, before);
  } finally {
    await client.close();
    await transport.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
