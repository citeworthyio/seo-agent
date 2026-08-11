import { describe, it, expect } from 'vitest';
import { decodeEntities, validateTitle } from '../src/rules';

describe('decodeEntities', () => {
  it('decodes the common entities', () => {
    expect(decodeEntities('a &amp; b')).toBe('a & b');
    expect(decodeEntities('&lt;tag&gt;')).toBe('<tag>');
    expect(decodeEntities('say &quot;hi&quot;')).toBe('say "hi"');
    expect(decodeEntities('it&#39;s')).toBe("it's");
    expect(decodeEntities('it&apos;s')).toBe("it's");
  });

  it('decodes &amp; LAST so already-escaped entities are not double-decoded', () => {
    // "&amp;lt;" is a literal "&lt;" — decoding &amp; first would wrongly yield "<".
    expect(decodeEntities('&amp;lt;')).toBe('&lt;');
    expect(decodeEntities('&amp;amp;')).toBe('&amp;');
    expect(decodeEntities('Tom &amp; Jerry &lt; Spike')).toBe('Tom & Jerry < Spike');
  });
});

describe('validateTitle', () => {
  it('rejects empty / whitespace-only titles', () => {
    expect(validateTitle('')).toBeTruthy();
    expect(validateTitle('   ')).toBeTruthy();
  });

  it('rejects over-long titles (max 80)', () => {
    expect(validateTitle('x'.repeat(81))).toBeTruthy();
    expect(validateTitle('x'.repeat(80))).toBeNull();
  });

  it('accepts a sensible title', () => {
    expect(validateTitle('About Alan Wizemann | Alan Wizemann')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The article prefix, inferred from the crawl (v1.29.0). The check used to be
// exactly as good as the operator's memory of ARTICLE_PATH_PREFIX; now the
// crawl's own Article declarations name the section, conservatively.
import { inferredArticlePrefix } from '../src/rules';

describe('inferredArticlePrefix', () => {
  const page = (path: string, types: string[] = []) => ({ path, jsonldTypes: types });

  it('names the section when two or more pages under one segment declare Article', () => {
    expect(inferredArticlePrefix([
      page('/blog/a', ['Article']),
      page('/blog/b', ['Article']),
      page('/blog/c'),
      page('/pricing'),
    ])).toBe('/blog/');
  });

  it('one declaring page names itself, not a section', () => {
    expect(inferredArticlePrefix([
      page('/blog/a', ['Article']),
      page('/blog/b'),
    ])).toBeNull();
  });

  it('root-level Article pages carry no section — never infers "/"', () => {
    expect(inferredArticlePrefix([
      page('/a', ['Article']),
      page('/b', ['Article']),
    ])).toBeNull();
  });

  it('the busiest section wins; ties break alphabetically, so runs never churn', () => {
    expect(inferredArticlePrefix([
      page('/news/a', ['Article']), page('/news/b', ['Article']), page('/news/c', ['Article']),
      page('/blog/a', ['Article']), page('/blog/b', ['Article']),
    ])).toBe('/news/');
    expect(inferredArticlePrefix([
      page('/news/a', ['Article']), page('/news/b', ['Article']),
      page('/blog/a', ['Article']), page('/blog/b', ['Article']),
    ])).toBe('/blog/');
  });

  it('nested paths still cluster under the FIRST segment', () => {
    expect(inferredArticlePrefix([
      page('/blog/2026/a', ['Article']),
      page('/blog/2026/b', ['Article']),
    ])).toBe('/blog/');
  });

  it('non-Article types do not count toward a section', () => {
    expect(inferredArticlePrefix([
      page('/blog/a', ['Product']),
      page('/blog/b', ['FAQPage']),
    ])).toBeNull();
  });
});
