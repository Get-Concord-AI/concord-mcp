import { describe, expect, it } from 'vitest';

import { stripBom } from '../../src/config/text.js';

describe('stripBom', () => {
  it('removes one leading byte order mark', () => {
    expect(stripBom('\uFEFF{"a":1}')).toBe('{"a":1}');
  });

  it('leaves text without a mark unchanged', () => {
    expect(stripBom('{"a":1}')).toBe('{"a":1}');
  });

  it('keeps a mark that is not leading, as content', () => {
    expect(stripBom('a\uFEFFb')).toBe('a\uFEFFb');
  });
});
