import { describe, expect, it } from 'vitest';

import { parseJsonText } from '../../src/install/json-text.js';

describe('parseJsonText', () => {
  it('parses a document saved with a leading byte order mark', () => {
    expect(parseJsonText('\uFEFF{"a":1}')).toEqual({ a: 1 });
  });

  it('parses a document without one', () => {
    expect(parseJsonText('{"a":1}')).toEqual({ a: 1 });
  });

  it('keeps a mark that is not leading, as content', () => {
    expect(parseJsonText('{"a":"\uFEFF"}')).toEqual({ a: '\uFEFF' });
  });
});
