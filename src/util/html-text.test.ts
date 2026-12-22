import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeHtmlEntities, htmlSnippetToText } from './html-text.js';

test('character references are decoded once, and unknown or invalid ones are kept', () => {
  // As PHP's htmlspecialchars escapes text for BookStack's previews.
  assert.equal(decodeHtmlEntities('a &amp; b &lt;c&gt; &quot;d&quot; e&#039;s'), 'a & b <c> "d" e\'s');
  // One pass: escaped text that itself looks like a reference stays text.
  assert.equal(decodeHtmlEntities('&amp;lt;tag&amp;gt; &amp;amp;'), '&lt;tag&gt; &amp;');
  assert.equal(decodeHtmlEntities('&#8212;&#x2713;&#X1F600;&apos;&nbsp;'), '\u2014\u2713\u{1F600}\' ');
  for (const kept of ['&copy;', '&AMP;', '&#0;', '&#xD800;', '&#x110000;', '&#99999999;', '& amp;', '&amp']) {
    assert.equal(decodeHtmlEntities(kept), kept);
  }
});

test('an HTML snippet becomes compact plain text', () => {
  assert.equal(htmlSnippetToText('<strong>VPN</strong> setup', 200), 'VPN setup');
  // Highlighting inside a word does not split it.
  assert.equal(htmlSnippetToText('net<strong>work</strong>ing', 200), 'networking');
  assert.equal(htmlSnippetToText('  line one\n\n\tline &lt;two&gt;  ', 200), 'line one line <two>');
  // Decoded angle brackets are text, not tags to strip.
  assert.equal(htmlSnippetToText('&lt;strong&gt;kept&lt;/strong&gt;', 200), '<strong>kept</strong>');
  assert.equal(htmlSnippetToText('', 200), '');
  assert.equal(htmlSnippetToText('<strong></strong>', 200), '');
});

test('long text is cut at a word near the limit and marked', () => {
  assert.equal(htmlSnippetToText('alpha beta gamma delta', 22), 'alpha beta gamma delta');
  assert.equal(htmlSnippetToText('alpha beta gamma delta', 20), 'alpha beta gamma...');
  // With no space near the limit, the text is cut at the limit.
  assert.equal(htmlSnippetToText('a ' + 'x'.repeat(30), 20), 'a ' + 'x'.repeat(18) + '...');
  // A character outside the Basic Multilingual Plane is not split in half.
  const cut = htmlSnippetToText('x'.repeat(19) + '\u{1F600}' + 'y'.repeat(10), 20);
  assert.equal(cut, 'x'.repeat(19) + '...');
});

test('reading a snippet takes time in step with its length', () => {
  for (const html of ['<'.repeat(200_000), '&#'.repeat(100_000), '<a'.repeat(100_000) + '>']) {
    const started = performance.now();
    htmlSnippetToText(html, 200);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `${JSON.stringify(html.slice(0, 6))}... took ${Math.round(elapsed)} ms`);
  }
});
