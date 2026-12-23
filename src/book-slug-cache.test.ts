import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { BookStackClient } from './bookstack-client.js';

const range = (from: number, length: number) => Array.from({ length }, (_, i) => from + i);

test('the book slug warm reads every book page BookStack serves, up to its cap', async () => {
  // The /books listing as BookStack's ListingResponseBuilder serves it: ordered by
  // id, count lowered to API_MAX_ITEM_COUNT (500 by default), then offset, plus the
  // total. A single-book read and a page listing serve the URL lookups.
  let bookCount = 0;
  let maxItemCount = 500;
  let sendTotal = true;
  let totalAhead = 0;
  let pageBooks: number[] = [];
  const listings: URLSearchParams[] = [];
  const bookReads: string[] = [];
  const api = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/api/books') {
      listings.push(url.searchParams);
      const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0));
      const count = Math.max(Math.min(maxItemCount, Number(url.searchParams.get('count') ?? 100)), 1);
      const ids = range(offset + 1, Math.max(0, Math.min(count, bookCount - offset)));
      const body: Record<string, unknown> = { data: ids.map(id => ({ id, name: `Book ${id}`, slug: `book-${id}` })) };
      if (sendTotal) body.total = bookCount + totalAhead;
      res.end(JSON.stringify(body));
    } else if (/^\/api\/books\/\d+$/.test(url.pathname)) {
      bookReads.push(url.pathname);
      const id = Number(url.pathname.split('/').pop());
      res.end(JSON.stringify({ id, name: `Book ${id}`, slug: `book-${id}`, contents: [] }));
    } else if (url.pathname === '/api/pages') {
      const data = pageBooks.map((bookId, i) => ({ id: i + 1, book_id: bookId, name: `Page ${i + 1}`, slug: `page-${i + 1}` }));
      res.end(JSON.stringify({ data, total: data.length }));
    } else {
      res.writeHead(404).end('{}');
    }
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(api.address() as any).port}`;

  // Lists pages in the given books with a fresh slug cache, so each call warms it.
  const listPages = async (books: number[]) => {
    pageBooks = books;
    listings.length = 0;
    bookReads.length = 0;
    const client = new BookStackClient({ baseUrl, tokenId: 't', tokenSecret: 't', privateSlugCache: true });
    const pages = await client.getPages();
    return pages.data.map((page: any) => new URL(page.url).pathname);
  };
  const offsets = () => listings.map(params => params.get('offset'));

  try {
    // API_MAX_ITEM_COUNT=100: each listing holds 100 books, not the 500 asked for.
    bookCount = 250;
    maxItemCount = 100;
    assert.deepEqual(await listPages([1, 150, 250]), [
      '/books/book-1/page/page-1', '/books/book-150/page/page-2', '/books/book-250/page/page-3'
    ]);
    assert.deepEqual(offsets(), ['0', '100', '200']);
    assert.deepEqual(listings.map(params => params.get('count')), ['500', '500', '500']);
    assert.deepEqual(bookReads, [], 'books past the first listing page must not be read one by one');

    // The default page size: stop at the total, not one empty page after it. A page
    // URL needs a slug, which is what starts the warm.
    maxItemCount = 500;
    for (const [count, expected] of [[0, ['0']], [500, ['0']], [1200, ['0', '500', '1000']]] as const) {
      bookCount = count;
      await listPages([1]);
      assert.deepEqual(offsets(), expected, `${count} books`);
    }

    // The cap: 20 listing requests (10,000 books); later books are read one by one.
    bookCount = 12_000;
    assert.deepEqual(await listPages([10_000, 11_000]), [
      '/books/book-10000/page/page-1', '/books/book-11000/page/page-2'
    ]);
    assert.deepEqual(offsets(), range(0, 20).map(page => String(page * 500)));
    assert.deepEqual(bookReads, ['/api/books/11000']);

    // A total that runs ahead of the books served: the first empty page ends the
    // warm, instead of asking for the same offset again up to the cap.
    bookCount = 300;
    totalAhead = 1000;
    await listPages([1]);
    assert.deepEqual(offsets(), ['0', '300']);
    totalAhead = 0;

    // A listing without a total ends at its first short page.
    sendTotal = false;
    bookCount = 700;
    await listPages([1]);
    assert.deepEqual(offsets(), ['0', '500']);
  } finally {
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
