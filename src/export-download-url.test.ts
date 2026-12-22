import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const NOTE = "This is a direct link to BookStack's web export. You may need to be logged in to BookStack to access it.";

// PDF and ZIP exports return a BookStack web download URL built from slugs. Only the
// item's and its book's metadata are needed, so no API export endpoint may be called:
// a WYSIWYG page has no stored Markdown, and reading it as Markdown used to request
// /export/markdown on every call, which an account without Export Content is refused.
test('PDF and ZIP exports read only metadata and return the same download URLs', async () => {
  const requests: string[] = [];
  const api = createServer((req, res) => {
    requests.push(req.url!);
    res.setHeader('Content-Type', 'application/json');
    if (req.url!.includes('/export/')) {
      // An API account without the Export Content permission.
      res.writeHead(403).end(JSON.stringify({ error: { code: 403, message: 'You do not have permission to perform the requested action.' } }));
    } else if (req.url === '/api/pages/1') {
      res.end(JSON.stringify({
        id: 1, book_id: 2, chapter_id: 3, slug: 'runbook', name: 'Runbook', editor: 'wysiwyg',
        html: '<p>Rendered</p>', raw_html: '<p>Stored</p>', markdown: ''
      }));
    } else if (req.url === '/api/chapters/3') {
      res.end(JSON.stringify({ id: 3, book_id: 2, slug: 'operations', name: 'Operations', pages: [] }));
    } else if (req.url === '/api/books/2') {
      res.end(JSON.stringify({ id: 2, slug: 'handbook', name: 'Handbook', contents: [] }));
    } else if (req.url!.startsWith('/api/books')) {
      res.end(JSON.stringify({ data: [{ id: 2, slug: 'handbook' }], total: 1 }));
    } else {
      res.writeHead(404).end('{}');
    }
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(api.address() as any).port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const client = new Client({ name: 'export-download-url', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: { ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false', BOOKSTACK_BASE_URL: base, BOOKSTACK_TOKEN_ID: 't', BOOKSTACK_TOKEN_SECRET: 't' },
    stderr: 'pipe'
  });
  let logs = '';
  transport.stderr?.on('data', chunk => { logs += chunk.toString(); });
  const exportAs = async (name: string, id: number, format: string) => {
    requests.length = 0;
    const result = await client.callTool({ name, arguments: { id, format } });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse((result.content as any)[0].text);
  };
  try {
    await client.connect(transport);

    for (const format of ['pdf', 'zip']) {
      const contentType = format === 'pdf' ? 'application/pdf' : 'application/zip';

      assert.deepEqual(await exportAs('export_page', 1, format), {
        format, filename: `runbook.${format}`,
        download_url: `${base}/books/handbook/page/runbook/export/${format}`,
        content_type: contentType, export_success: true,
        page_id: 1, page_name: 'Runbook', book_name: 'Handbook',
        direct_download: true, note: NOTE
      });
      assert.deepEqual(requests, ['/api/pages/1', '/api/books/2'], `export_page ${format}`);

      assert.deepEqual(await exportAs('export_chapter', 3, format), {
        format, filename: `operations.${format}`,
        download_url: `${base}/books/handbook/chapter/operations/export/${format}`,
        content_type: contentType, export_success: true,
        chapter_id: 3, chapter_name: 'Operations', book_name: 'Handbook',
        direct_download: true, note: NOTE
      });
      assert.deepEqual(requests, ['/api/chapters/3', '/api/books/2'], `export_chapter ${format}`);

      assert.deepEqual(await exportAs('export_book', 2, format), {
        format, filename: `handbook.${format}`,
        download_url: `${base}/books/handbook/export/${format}`,
        content_type: contentType, export_success: true,
        book_id: 2, book_name: 'Handbook',
        direct_download: true, note: NOTE
      });
      assert.deepEqual(requests, ['/api/books/2'], `export_book ${format}`);
    }

    // No refused export was attempted, so nothing was logged as a failure.
    assert.doesNotMatch(logs, /export fallback failed|Export error/i);

    // Text formats still use BookStack's export API, and a refusal is reported.
    requests.length = 0;
    const refused = await client.callTool({ name: 'export_page', arguments: { id: 1, format: 'markdown' } });
    assert.equal(refused.isError, true);
    assert.deepEqual(requests, ['/api/pages/1/export/markdown']);
  } finally {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
