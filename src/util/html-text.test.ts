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

test('a cut keeps the first highlighted term and the text after it', () => {
  const steps = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `step${from + i}`).join(' ');
  // BookStack's preview of a long page whose only match is in its last sentence. With little
  // text after the match, BookStack pads the preview before it, so the match ends it.
  const page = `...0 ${steps(171, 196)}. Then connect with the <strong>VPN</strong> client and test it.`;
  assert.equal(htmlSnippetToText(page, 200), `...${steps(178, 196)}. Then connect with the VPN client and test it.`);
  // A short description matched near its end: BookStack pads it from the start.
  const items = Array.from({ length: 34 }, (_, i) => `item${i}`).join(' ');
  const description = `${items} it <strong>vpn</strong> ${'z'.repeat(20)}`;
  assert.equal(htmlSnippetToText(description, 200), `...${items.slice(items.indexOf('item10'))} it vpn ${'z'.repeat(20)}`);

  // With more text after the match, the cut keeps 32 characters after it, at a word.
  const middle = htmlSnippetToText(`${'a '.repeat(150)}<strong>vpn</strong>${' b'.repeat(150)}`, 200);
  assert.equal(middle, `...${'a '.repeat(82)}vpn${' b'.repeat(16)}...`);
  // A match near the start keeps the start, as text without a match does.
  assert.equal(htmlSnippetToText(`the <strong>vpn</strong> ${'word '.repeat(80)}`, 200), `the vpn ${'word '.repeat(37)}word...`);
  // Only the first match counts, and an empty span is none.
  assert.equal(htmlSnippetToText(`<strong></strong>${'word '.repeat(60)}<strong>vpn</strong> <strong>x</strong>`, 200),
    `...${'word '.repeat(39)}vpn x`);
  // A match longer than the limit is cut inside.
  assert.equal(htmlSnippetToText(`a <strong>${'x'.repeat(300)}</strong>`, 200), `...${'x'.repeat(200)}...`);
  // The kept text does not start inside a character outside the Basic Multilingual Plane.
  assert.equal(htmlSnippetToText(`${'\u{1F600}'.repeat(150)}<strong>vpn</strong>`, 20), `...${'\u{1F600}'.repeat(8)}vpn`);
});

test('reading a snippet takes time in step with its length', () => {
  const tags = ['<'.repeat(200_000), '&#'.repeat(100_000), '<a'.repeat(100_000) + '>', '<strong>a</strong> '.repeat(100_000)];
  for (const html of tags) {
    const started = performance.now();
    htmlSnippetToText(html, 200);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `${JSON.stringify(html.slice(0, 6))}... took ${Math.round(elapsed)} ms`);
  }
});

test('a cut never splits a character outside the Basic Multilingual Plane', () => {
  const emoji = '\u{1F600}';
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const snippets: string[] = [];
  for (let n = 0; n < 4; n++) {
    // Cut at the limit, with no space near, and at a space between emoji words.
    snippets.push('x'.repeat(n) + emoji.repeat(150), 'x'.repeat(n) + `${emoji}${emoji} `.repeat(60));
    // Cut ahead of a match near the end, and inside a match longer than the limit.
    snippets.push(`${'x'.repeat(n)}${emoji.repeat(150)}<strong>vpn</strong>${emoji.repeat(n * 5)}`);
    snippets.push(`${'x'.repeat(n)} <strong>${emoji.repeat(150)}</strong>`);
  }
  for (const html of snippets) {
    for (let maxChars = 5; maxChars <= 205; maxChars += 1) {
      const out = htmlSnippetToText(html, maxChars);
      assert.doesNotMatch(out, loneSurrogate, `${JSON.stringify(html.slice(0, 12))}... cut to ${maxChars}`);
    }
  }
});

test('a cut never splits a grapheme: an emoji joined by U+200D, a flag or an accented letter', () => {
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
  const flag = '\u{1F1F3}\u{1F1F1}';
  const accented = 'e\u0301';
  // The limit of 20 falls inside each one, so the text kept ends before it.
  assert.equal(htmlSnippetToText('x'.repeat(16) + family + 'y'.repeat(10), 20), 'x'.repeat(16) + '...');
  assert.equal(htmlSnippetToText('x'.repeat(18) + flag + 'y'.repeat(10), 20), 'x'.repeat(18) + '...');
  assert.equal(htmlSnippetToText('x'.repeat(19) + accented + 'y'.repeat(10), 20), 'x'.repeat(19) + '...');
  // Text kept ahead of a match near the end would start inside each one, so it starts after it.
  const ahead = (grapheme: string, filler: number) => `${'a'.repeat(30)}${grapheme}${'b'.repeat(filler)}<strong>vpn</strong>`;
  assert.equal(htmlSnippetToText(ahead(family, 10), 20), `...${'b'.repeat(10)}vpn`);
  assert.equal(htmlSnippetToText(ahead(flag, 15), 20), `...${'b'.repeat(15)}vpn`);
  assert.equal(htmlSnippetToText(ahead(accented, 16), 20), `...${'b'.repeat(16)}vpn`);
  // A grapheme longer than the limit is cut between code points, so some text is kept.
  assert.equal(htmlSnippetToText('e' + '\u0301'.repeat(50), 20), 'e' + '\u0301'.repeat(19) + '...');
});

test('a cut next to an ellipsis already in the text is not marked twice', () => {
  // The text kept ends with its own "..." or "\u2026".
  assert.equal(htmlSnippetToText('alpha beta gamma... delta epsilon', 20), 'alpha beta gamma...');
  assert.equal(htmlSnippetToText('alpha beta gamma\u2026 delta epsilon', 20), 'alpha beta gamma\u2026');
  // BookStack puts " ..." where its preview skips text, so the text kept can start there.
  const skipped = `${'x'.repeat(20)} ...then connect with the <strong>VPN</strong> client`;
  assert.equal(htmlSnippetToText(skipped, 40), '...then connect with the VPN client');
  assert.equal(htmlSnippetToText(skipped.replace('...', '\u2026'), 40), '\u2026then connect with the VPN client');
  // Other punctuation at a cut is still followed by the mark.
  assert.equal(htmlSnippetToText('alpha beta gamma. delta epsilon', 20), 'alpha beta gamma....');
  // With no space near, a cut that would fall inside "..." moves out of it instead.
  for (const maxChars of [17, 18, 19]) {
    assert.equal(htmlSnippetToText('alpha beta gamma... delta epsilon', maxChars), 'alpha beta gamma...');
  }
  const unspaced = `${'a'.repeat(46)}...${'b'.repeat(20)}<strong>VPN</strong>${'c'.repeat(46)}`;
  for (let maxChars = 50; maxChars <= 70; maxChars++) {
    const out = htmlSnippetToText(unspaced, maxChars);
    assert.doesNotMatch(out, /\.{4}/, `cut to ${maxChars}: ${out}`);
    assert.match(out, /^\.\.\.[ab]/);
  }
});
