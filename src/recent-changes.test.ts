import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

type Item = { type: string; id: number; name: string; slug: string; book_id: number; updated_at: string };

// Items in storage (id) order. Higher ids are newer, so the newest items sit on
// the last search page, as they would in a wiki where old pages were edited
// less recently than new ones.
function items(count: number, type = 'page', firstId = 1): Item[] {
  return Array.from({ length: count }, (_, i) => {
    const id = firstId + i;
    return {
      type, id, name: `${type} ${id}`, slug: `${type}-${id}`, book_id: 2,
      updated_at: new Date(Date.UTC(2026, 0, 1) + id * 60_000).toISOString()
    };
  });
}

const utcDate = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

test('get_recent_changes validates its numbers, filters by date and returns the newest matches', async (t) => {
  // Emulates BookStack's /api/search: `count` must be an integer 1..100 (422
  // otherwise), paging is by `page`, `offset` is ignored, and a filter-only
  // search comes back in storage order.
  let dataset: Item[] = [];
  let mode: 'single' | 'perType' | 'overlap' = 'single';
  const searches: URLSearchParams[] = [];
  const api = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/api/books') {
      res.end(JSON.stringify({ data: [{ id: 2, slug: 'book' }], total: 1 }));
      return;
    }
    if (url.pathname !== '/api/search') {
      res.writeHead(404).end('{}');
      return;
    }
    searches.push(url.searchParams);
    const count = Number(url.searchParams.get('count') ?? 20);
    const page = Number(url.searchParams.get('page') ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > 100 || !Number.isInteger(page) || page < 1) {
      res.writeHead(422).end(JSON.stringify({ error: { code: 422, message: 'The given data was invalid.' } }));
      return;
    }
    let data: Item[];
    if (mode === 'perType') {
      // Older BookStack versions page each entity type separately for an
      // unfiltered search and merge them, so a page can exceed `count`.
      const types = [...new Set(dataset.map(item => item.type))];
      data = types.flatMap(type =>
        dataset.filter(item => item.type === type).slice((page - 1) * count, page * count));
    } else if (mode === 'overlap') {
      // Without an ORDER BY, pages are not guaranteed to be disjoint.
      data = dataset.slice(0, count);
    } else {
      data = dataset.slice((page - 1) * count, page * count);
    }
    res.end(JSON.stringify({ data, total: dataset.length }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const client = new Client({ name: 'recent-changes', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: {
      ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false',
      BOOKSTACK_BASE_URL: `http://127.0.0.1:${(api.address() as any).port}`,
      BOOKSTACK_TOKEN_ID: 't', BOOKSTACK_TOKEN_SECRET: 't'
    },
    stderr: 'pipe'
  });
  const recent = async (args: Record<string, unknown>) => {
    searches.length = 0;
    const result = await client.callTool({ name: 'get_recent_changes', arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse((result.content as any[])[0].text);
  };
  try {
    await client.connect(transport);

    await t.test('rejects out-of-range or fractional limit and days before calling BookStack', async () => {
      const tool = (await client.listTools()).tools.find(tool => tool.name === 'get_recent_changes')!;
      const props = tool.inputSchema.properties as any;
      assert.equal(props.limit.minimum, 1);
      assert.equal(props.limit.maximum, 100);
      assert.equal(props.days.minimum, 1);
      assert.equal(props.days.maximum, 3650);

      searches.length = 0;
      for (const args of [
        { limit: -1 }, { limit: 0 }, { limit: 1.5 }, { limit: 101 }, { limit: 'abc' },
        { days: -1 }, { days: 0 }, { days: 2.5 }, { days: 3651 }, { days: 1e9 }, { days: 'abc' }
      ]) {
        const result = await client.callTool({ name: 'get_recent_changes', arguments: args });
        assert.equal(result.isError, true, `${JSON.stringify(args)} must be rejected`);
      }
      assert.equal(searches.length, 0, 'invalid arguments must not reach BookStack');
    });

    await t.test('sends a valid updated_after date and type filter', async () => {
      dataset = items(3);
      mode = 'single';
      for (const [args, days, prefix] of [
        [{}, 30, ''],
        [{ type: 'page', days: '7', limit: '2' }, 7, '{type:page} '],
        [{ type: 'chapter', days: 3650 }, 3650, '{type:chapter} '],
        [{ days: 1, limit: 100 }, 1, '']
      ] as const) {
        const before = utcDate(days);
        const out = await recent(args);
        const after = utcDate(days);
        assert.match(out.date_threshold, /^\d{4}-\d{2}-\d{2}$/);
        assert.ok([before, after].includes(out.date_threshold), `${out.date_threshold} is not ${days} days ago`);
        assert.equal(searches[0].get('query'), `${prefix}{updated_after:${out.date_threshold}}`);
      }
    });

    await t.test('pages by page number and returns the newest limit across the window', async () => {
      dataset = items(250);
      mode = 'single';
      const out = await recent({ limit: 5 });
      assert.deepEqual(searches.map(params => params.get('page')).sort(), ['1', '2', '3']);
      for (const params of searches) {
        assert.equal(params.get('count'), '100');
        assert.equal(params.has('offset'), false);
      }
      assert.deepEqual(out.results.map((r: Item) => r.id), [250, 249, 248, 247, 246]);
      assert.equal(out.total, 250);
      assert.equal(out.returned, 5);
      assert.equal(out.results[0].url.endsWith('/books/book/page/page-250'), true);
      assert.equal(out.complete, undefined);
      assert.equal(out.scanned, undefined);

      dataset = items(40);
      const small = await recent({ limit: 100 });
      assert.equal(searches.length, 1, 'a window that fits in one page needs one request');
      assert.equal(small.returned, 40);
      assert.equal(small.results[0].id, 40);
    });

    await t.test('keeps returned within limit when BookStack pages each type separately', async () => {
      dataset = [...items(120, 'page', 1), ...items(90, 'chapter', 1000)];
      mode = 'perType';
      const out = await recent({ limit: 3 });
      assert.equal(out.returned, 3);
      assert.deepEqual(out.results.map((r: Item) => `${r.type}:${r.id}`), ['chapter:1089', 'chapter:1088', 'chapter:1087']);
      assert.equal(out.total, 210);
      assert.equal(out.complete, undefined);
    });

    await t.test('bounds the pages read and says when the window was not fully read', async () => {
      dataset = items(1500);
      mode = 'single';
      const out = await recent({ limit: 2 });
      assert.equal(searches.length, 10);
      assert.equal(out.total, 1500);
      assert.equal(out.returned, 2);
      assert.equal(out.complete, false);
      assert.equal(out.scanned, 1000);
      assert.match(out.note, /smaller days/);

      dataset = items(150);
      mode = 'overlap';
      const overlapped = await recent({});
      assert.equal(overlapped.complete, false);
      assert.equal(overlapped.scanned, 100);
    });
  } finally {
    await client.close();
    await transport.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
