import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const NOTE = "This is a direct link to BookStack's web export. You may need to be logged in to BookStack to access it.";

test('export tools return the same responses and log nothing for a successful export', async (t) => {
  const api = createServer((req, res) => {
    const url = req.url!;
    if (/^\/api\/(pages\/1|chapters\/3|books\/2)\/export\/(markdown|html|plaintext)$/.test(url)) {
      res.setHeader('Content-Type', 'text/plain');
      res.end(`Exported ${url}`);
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (url === '/api/pages/1') {
      res.end(JSON.stringify({ id: 1, book_id: 2, chapter_id: 3, slug: 'runbook', name: 'Runbook', editor: 'markdown', markdown: '# Runbook', html: '<h1>Runbook</h1>' }));
    } else if (url === '/api/chapters/3') {
      res.end(JSON.stringify({ id: 3, book_id: 2, slug: 'operations', name: 'Operations', pages: [] }));
    } else if (url === '/api/books/2') {
      res.end(JSON.stringify({ id: 2, slug: 'handbook', name: 'Handbook', contents: [] }));
    } else if (url.startsWith('/api/books?')) {
      res.end(JSON.stringify({ data: [{ id: 2, slug: 'handbook' }], total: 1 }));
    } else {
      res.writeHead(404).end('{}');
    }
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(api.address() as any).port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const client = new Client({ name: 'export-response', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: { ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false', BOOKSTACK_BASE_URL: base, BOOKSTACK_TOKEN_ID: 't', BOOKSTACK_TOKEN_SECRET: 't' },
    stderr: 'pipe'
  });
  let logs = '';
  transport.stderr?.on('data', chunk => { logs += chunk.toString(); });
  const exportText = async (name: string, id: number, format: string) => {
    const result = await client.callTool({ name, arguments: { id, format } });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return (result.content as any)[0].text as string;
  };
  try {
    await client.connect(transport);

    // The exact text, key order included, that callers received before the three
    // tools shared one builder for these responses.
    await t.test('PDF and ZIP exports return the same download-URL responses', async () => {
      for (const format of ['pdf', 'zip']) {
        const contentType = format === 'pdf' ? 'application/pdf' : 'application/zip';
        assert.equal(await exportText('export_page', 1, format), JSON.stringify({
          format, filename: `runbook.${format}`,
          download_url: `${base}/books/handbook/page/runbook/export/${format}`,
          content_type: contentType, export_success: true,
          page_id: 1, page_name: 'Runbook', book_name: 'Handbook',
          direct_download: true, note: NOTE
        }));
        assert.equal(await exportText('export_chapter', 3, format), JSON.stringify({
          format, filename: `operations.${format}`,
          download_url: `${base}/books/handbook/chapter/operations/export/${format}`,
          content_type: contentType, export_success: true,
          chapter_id: 3, chapter_name: 'Operations', book_name: 'Handbook',
          direct_download: true, note: NOTE
        }));
        assert.equal(await exportText('export_book', 2, format), JSON.stringify({
          format, filename: `handbook.${format}`,
          download_url: `${base}/books/handbook/export/${format}`,
          content_type: contentType, export_success: true,
          book_id: 2, book_name: 'Handbook',
          direct_download: true, note: NOTE
        }));
      }
    });

    await t.test('text exports return the content and log nothing', async () => {
      for (const format of ['markdown', 'html', 'plaintext']) {
        assert.equal(await exportText('export_page', 1, format), `Exported /api/pages/1/export/${format}`);
        assert.equal(await exportText('export_chapter', 3, format), `Exported /api/chapters/3/export/${format}`);
        assert.equal(await exportText('export_book', 2, format), `Exported /api/books/2/export/${format}`);
      }
      // A failed export is still logged. stderr is one ordered stream, so once that
      // line has arrived, anything the exports above logged has arrived too.
      const failed = await client.callTool({ name: 'export_page', arguments: { id: 404, format: 'markdown' } });
      assert.equal(failed.isError, true);
      for (let i = 0; i < 250 && !logs.includes('Export error for page 404'); i++) await sleep(20);
      assert.match(logs, /Export error for page 404/);
      assert.doesNotMatch(logs, /Exporting page|Export response status|Text export length/);
    });
  } finally {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
