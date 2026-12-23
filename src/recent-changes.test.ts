import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

type Row = { id: number; name: string; slug: string; book_id?: number; updated_at: string; [key: string]: unknown };
type Listing = '/api/pages' | '/api/chapters' | '/api/books' | '/api/shelves';

const MINUTE = 60_000;
const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const utcDate = (days: number) => new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
const row = (id: number, prefix: string, updated: number, extra: Partial<Row> = {}): Row =>
  ({ id, name: `${prefix} ${id}`, slug: `${prefix}-${id}`, updated_at: ago(updated), ...extra });

// Every page belongs to book 2, which is older than any window used here, so
// the slug warm finds it but a filtered /books listing does not.
const HANDBOOK = row(2, 'handbook', 400 * DAY, { slug: 'handbook' });

test('get_recent_changes validates its numbers and returns the newest items from the listing endpoints', async (t) => {
  // Emulates BookStack's ListingResponseBuilder: `filter[field:op]` only on
  // listed fields (others are silently ignored), `sort` with a +/- prefix
  // (unknown names fall back to id), count clamped to 1..500, then offset. Rows
  // are stored in id order, which is not date order.
  const fields = new Set(['id', 'name', 'slug', 'book_id', 'updated_at']);
  const ops: Record<string, (a: number, b: number) => boolean> = {
    eq: (a, b) => a === b, gt: (a, b) => a > b, gte: (a, b) => a >= b, lt: (a, b) => a < b, lte: (a, b) => a <= b
  };
  const value = (field: string, raw: unknown) =>
    field.endsWith('_at') ? Date.parse(String(raw)) : Number(raw);
  const data: Record<Listing, Row[]> = { '/api/pages': [], '/api/chapters': [], '/api/books': [HANDBOOK], '/api/shelves': [] };
  const requests: { path: string; params: URLSearchParams }[] = [];
  const api = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const url = new URL(req.url!, 'http://localhost');
    requests.push({ path: url.pathname, params: url.searchParams });
    const rows = data[url.pathname as Listing];
    if (!rows) {
      res.writeHead(404).end('{}');
      return;
    }
    let matched = [...rows];
    for (const [key, raw] of url.searchParams) {
      const filter = /^filter\[([^:\]]+)(?::([a-z]+))?\]$/.exec(key);
      if (!filter || !fields.has(filter[1])) continue;
      const field = filter[1];
      const op = ops[filter[2] ?? 'eq'] ?? ops.eq;
      matched = matched.filter(item => op(value(field, item[field]), value(field, raw)));
    }
    const sort = url.searchParams.get('sort') ?? '';
    const sortField = fields.has(sort.replace(/^[+\- ]+/, '')) ? sort.replace(/^[+\- ]+/, '') : 'id';
    const direction = sort.startsWith('-') ? -1 : 1;
    matched.sort((a, b) => direction * (value(sortField, a[sortField]) - value(sortField, b[sortField])));
    const count = Math.max(Math.min(Number(url.searchParams.get('count') ?? 100), 500), 1);
    const offset = Math.max(Number(url.searchParams.get('offset') ?? 0), 0);
    res.end(JSON.stringify({ data: matched.slice(offset, offset + count), total: matched.length }));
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
  // The date-filtered listing requests of the last call (the book-slug warm
  // is an unfiltered /books listing and is not counted).
  const listed = () => requests.filter(r => r.params.has('filter[updated_at:gte]'));
  const recent = async (args: Record<string, unknown>) => {
    requests.length = 0;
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

      requests.length = 0;
      for (const args of [
        { limit: -1 }, { limit: 0 }, { limit: 1.5 }, { limit: 101 }, { limit: 'abc' },
        { days: -1 }, { days: 0 }, { days: 2.5 }, { days: 3651 }, { days: 1e9 }, { days: 'abc' }
      ]) {
        const result = await client.callTool({ name: 'get_recent_changes', arguments: args });
        assert.equal(result.isError, true, `${JSON.stringify(args)} must be rejected`);
      }
      assert.equal(requests.length, 0, 'invalid arguments must not reach BookStack');
    });

    await t.test('states the accepted ranges in the tool and prompt argument descriptions', async () => {
      const tool = (await client.listTools()).tools.find(tool => tool.name === 'get_recent_changes')!;
      const props = tool.inputSchema.properties as any;
      assert.match(props.limit.description, /whole number from 1 to 100 \(default 20\)/);
      assert.match(props.days.description, /whole number from 1 to 3650 \(default 30\)/);
      const prompt = (await client.listPrompts()).prompts.find(prompt => prompt.name === 'recent_changes')!;
      const days = prompt.arguments?.find(argument => argument.name === 'days');
      assert.match(days?.description ?? '', /whole number from 1 to 3650 \(default 30\)/);
    });

    await t.test('sends one sorted, date-filtered listing request per type and never searches', async () => {
      for (const [args, days, count, paths] of [
        [{}, 30, '20', ['/api/books', '/api/chapters', '/api/pages', '/api/shelves']],
        [{ type: 'page', days: '7', limit: '2' }, 7, '2', ['/api/pages']],
        [{ type: 'chapter', days: 3650 }, 3650, '20', ['/api/chapters']],
        [{ type: 'book', days: 1, limit: 100 }, 1, '100', ['/api/books']]
      ] as const) {
        const before = utcDate(days);
        const out = await recent(args);
        const after = utcDate(days);
        assert.match(out.date_threshold, /^\d{4}-\d{2}-\d{2}$/);
        assert.ok([before, after].includes(out.date_threshold), `${out.date_threshold} is not ${days} days ago`);
        assert.deepEqual(listed().map(r => r.path).sort(), [...paths]);
        for (const { params } of listed()) {
          assert.deepEqual([...params.keys()].sort(), ['count', 'filter[updated_at:gte]', 'sort']);
          assert.equal(params.get('filter[updated_at:gte]'), out.date_threshold);
          assert.equal(params.get('sort'), '-updated_at');
          assert.equal(params.get('count'), count);
        }
        assert.equal(requests.some(r => r.path === '/api/search'), false);
      }
    });

    await t.test('returns the exact newest items of a large window in one request per type', async () => {
      // 1,500 pages in the window, stored so date order is scattered across
      // storage order, plus older pages outside it.
      data['/api/pages'] = [
        ...Array.from({ length: 1500 }, (_, i) =>
          row(i + 1, 'page', (((i + 1) * 37) % 1500 + 1) * 10 * MINUTE, { book_id: 2 })),
        ...Array.from({ length: 10 }, (_, i) => row(1501 + i, 'page', (40 + i) * DAY, { book_id: 2 }))
      ];
      data['/api/chapters'] = [];
      data['/api/shelves'] = [];
      const newest = [...data['/api/pages']]
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .slice(0, 5)
        .map(item => item.id);
      assert.ok(newest.some(id => id > 100), 'the newest are not all in the first stored rows');

      const out = await recent({ type: 'page', limit: 5 });
      assert.equal(listed().length, 1);
      assert.deepEqual(out.results.map((r: Row) => r.id), newest);
      assert.equal(out.total, 1500, 'pages older than the window are not counted');
      assert.equal(out.returned, 5);
      assert.equal(out.results[0].type, 'page');
      assert.equal(out.results[0].url.endsWith(`/books/handbook/page/page-${newest[0]}`), true);
      for (const key of ['complete', 'scanned', 'note', 'totals']) assert.equal(key in out, false, key);

      const all = await recent({ limit: 2 });
      assert.equal(listed().length, 4);
      assert.deepEqual(all.results.map((r: Row) => r.id), newest.slice(0, 2));
      assert.equal(all.total, 1500);
      assert.deepEqual(all.totals, { page: 1500, chapter: 0, book: 0, bookshelf: 0 });

      data['/api/pages'] = data['/api/pages'].filter(item => item.id <= 3 || item.id > 1500);
      const few = await recent({ type: 'page', limit: 100 });
      assert.deepEqual(few.results.map((r: Row) => r.id).sort(), [1, 2, 3]);
      assert.equal(few.total, 3);
    });

    await t.test('merges the types newest first, keeps limit and returns compact rows with URLs', async () => {
      data['/api/pages'] = [
        row(10, 'page', 1 * DAY, { book_id: 2, text: 'body text', html: '<p>body</p>' }),
        row(11, 'page', 5 * DAY, { book_id: 2 })
      ];
      data['/api/chapters'] = [row(20, 'chapter', 2 * MINUTE, { book_id: 2 }), row(21, 'chapter', 45 * DAY, { book_id: 2 })];
      data['/api/books'] = [HANDBOOK, row(30, 'book', 3 * DAY)];
      data['/api/shelves'] = [row(40, 'shelf', 2 * DAY)];

      const out = await recent({ limit: 4 });
      assert.deepEqual(out.results.map((r: Row) => `${r.type}:${r.id}`), ['chapter:20', 'page:10', 'bookshelf:40', 'book:30']);
      assert.deepEqual(out.results.map((r: Row) => new URL(r.url as string).pathname), [
        '/books/handbook/chapter/chapter-20', '/books/handbook/page/page-10', '/shelves/shelf-40', '/books/book-30'
      ]);
      assert.equal(out.returned, 4);
      assert.equal(out.total, 5);
      assert.deepEqual(out.totals, { page: 2, chapter: 1, book: 1, bookshelf: 1 });
      assert.equal('text' in out.results[1], false);
      assert.equal('html' in out.results[1], false);

      const books = await recent({ type: 'book', days: 500 });
      assert.deepEqual(books.results.map((r: Row) => r.id), [30, 2]);
    });
  } finally {
    await client.close();
    await transport.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
