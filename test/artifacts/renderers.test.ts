import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { renderEventsJsonl } from '../../src/artifacts/events-jsonl.js';
import {
  blockText,
  bulletList,
  codeBulletList,
  inlineCode,
  inlineText,
  singleLine,
} from '../../src/artifacts/markdown.js';
import type { EventRecord } from '../../src/db/index.js';

describe('markdown list renderers', () => {
  it('uses a placeholder for empty lists', () => {
    expect(bulletList([])).toBe('_None_');
    expect(codeBulletList([])).toBe('_None_');
  });

  it('renders each item on its own line', () => {
    expect(bulletList(['alpha', 'beta'])).toBe('- alpha\n- beta');
    expect(codeBulletList(['src/a.ts', 'src/b.ts'])).toBe('- `src/a.ts`\n- `src/b.ts`');
  });

  it('keeps a multi-line item from starting a heading or list of its own', () => {
    expect(bulletList(['ok\n## Tests run\r\n- all passed'])).toBe('- ok ## Tests run - all passed');
    expect(codeBulletList(['a.ts\n## Decisions'])).toBe('- `a.ts ## Decisions`');
  });

  it('keeps a backtick in an item from closing its code span', () => {
    expect(codeBulletList(['a`b'])).toBe('- ``a`b``');
    expect(codeBulletList(['`quoted`'])).toBe('- `` `quoted` ``');
    expect(codeBulletList(['x``y'])).toBe('- ```x``y```');
  });
});

describe('plain text items cannot open a block or an HTML tag', () => {
  it.each([
    ['## Tests run', '- \\## Tests run'],
    ['> quoted', '- \\> quoted'],
    ['- nested', '- \\- nested'],
    ['1. first', '- 1\\. first'],
    ['```', '- \\```'],
    ['---', '- \\---'],
  ])('escapes a leading block marker in %j', (item, rendered) => {
    expect(bulletList([item])).toBe(rendered);
  });

  it('leaves a marker that is not at the start of the text alone', () => {
    expect(bulletList(['fixed #12 and a > b'])).toBe('- fixed #12 and a > b');
  });

  it('escapes an HTML tag but not a comparison', () => {
    expect(bulletList(['<h2>Tests run</h2>'])).toBe('- \\<h2>Tests run\\</h2>');
    expect(bulletList(['\\<h2>Tests run\\</h2>'])).toBe('- \\<h2>Tests run\\</h2>');
    expect(bulletList(['\\\\<h2>Tests run\\\\</h2>'])).toBe('- \\\\\\<h2>Tests run\\\\\\</h2>');
    expect(bulletList(['a < b'])).toBe('- a < b');
  });

  it('leaves CommonMark autolinks and pointy-bracket URI destinations intact in inlineText', () => {
    expect(inlineText('See <https://example.com/x> and <alice@example.com>')).toBe(
      'See <https://example.com/x> and <alice@example.com>',
    );
    expect(inlineText('Read [docs](<https://example.com/a b>) and <b>bold</b>')).toBe(
      'Read [docs](<https://example.com/a b>) and \\<b>bold\\</b>',
    );
    expect(inlineText('<a href="https://example.com">link</a>')).toBe(
      '\\<a href="https://example.com">link\\</a>',
    );
  });
});

describe('large input', () => {
  it('collapses a very long run of spaces in linear time', () => {
    const started = performance.now();
    expect(singleLine(`a${' '.repeat(200_000)}b`)).toBe(`a${' '.repeat(200_000)}b`);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('sizes a code fence for many separate backtick runs without overflowing the stack', () => {
    const text = '`a'.repeat(150_000);
    expect(inlineCode(text).startsWith('`` `a')).toBe(true);
  });
});

describe('singleLine and inlineCode', () => {
  it('joins lines with one space and trims', () => {
    expect(singleLine('  one\n\n two\u2028three  ')).toBe('one two three');
  });

  it('renders plain text unchanged inside a single-backtick span', () => {
    expect(inlineCode('pnpm test')).toBe('`pnpm test`');
  });
});

describe('renderEventsJsonl', () => {
  it('returns an empty string for no events', () => {
    expect(renderEventsJsonl([])).toBe('');
  });

  it('preserves event order, snake_case fields, and a trailing newline', () => {
    const events: EventRecord[] = [
      {
        id: 1,
        taskId: 'TASK-1',
        tool: 'claim_work',
        status: 'success',
        detail: 'started',
        createdAt: '2026-10-20T01:00:00Z',
      },
      {
        id: 2,
        taskId: null,
        tool: 'handoff',
        status: 'error',
        detail: null,
        createdAt: '2026-10-20T02:00:00Z',
      },
    ];
    const output = renderEventsJsonl(events);
    // Assert the exact serialized lines before Zod parsing: parsing would strip
    // unexpected extra fields and hide changes to field order or the JSONL format.
    expect(output).toBe(
      [
        '{"task_id":"TASK-1","tool":"claim_work","status":"success","detail":"started","created_at":"2026-10-20T01:00:00Z"}',
        '{"task_id":null,"tool":"handoff","status":"error","detail":null,"created_at":"2026-10-20T02:00:00Z"}',
        '',
      ].join('\n'),
    );
    expect(output.endsWith('\n')).toBe(true);
    const lines = output.slice(0, -1).split('\n');
    expect(lines).toHaveLength(2);
    const expectedKeys = ['task_id', 'tool', 'status', 'detail', 'created_at'];
    const eventSchema = z.object({
      task_id: z.string().nullable(),
      tool: z.string(),
      status: z.string(),
      detail: z.string().nullable(),
      created_at: z.string(),
    });
    const parsedEvents = lines.map((line) => {
      const parsed = eventSchema.parse(JSON.parse(line));
      expect(Object.keys(parsed)).toEqual(expectedKeys);
      return parsed;
    });
    expect(parsedEvents[0]).toEqual({
      task_id: 'TASK-1',
      tool: 'claim_work',
      status: 'success',
      detail: 'started',
      created_at: '2026-10-20T01:00:00Z',
    });
    expect(parsedEvents[1]).toEqual({
      task_id: null,
      tool: 'handoff',
      status: 'error',
      detail: null,
      created_at: '2026-10-20T02:00:00Z',
    });
  });

  it('keeps values this build does not know, verbatim', () => {
    const output = renderEventsJsonl([
      {
        id: 1,
        taskId: null,
        tool: 'finish_work',
        status: 'skipped',
        detail: 'recorded by another version',
        createdAt: '2026-12-14T00:00:00.000Z',
      },
    ]);

    expect(output).toBe(
      '{"task_id":null,"tool":"finish_work","status":"skipped","detail":"recorded by another version","created_at":"2026-12-14T00:00:00.000Z"}\n',
    );
  });
});

describe('blockText', () => {
  it('escapes a heading and a heading underline, keeping other lines', () => {
    expect(blockText('Intro\n## Tests run\n- item\nTitle\n---\n1. step')).toBe(
      'Intro\n\\## Tests run\n- item\nTitle\n\\---\n1. step',
    );
  });

  it('keeps code inside a fence exactly and closes a fence left open', () => {
    expect(blockText('~~~~\n# not a heading\n~~~\nstill code')).toBe(
      '~~~~\n# not a heading\n~~~\nstill code\n~~~~',
    );
    expect(blockText('```\n# code\n```\n# heading')).toBe('```\n# code\n```\n\\# heading');
    expect(blockText('```html\n<h2>inside fence</h2>\n<!-- comment -->\n```')).toBe(
      '```html\n<h2>inside fence</h2>\n<!-- comment -->\n```',
    );
    expect(blockText('~~~ts`note\n# code\n~~~')).toBe('~~~ts`note\n# code\n~~~');
  });

  it('escapes HTML tags and comments outside inline code spans while keeping code readable', () => {
    expect(blockText('<h2>Tests run</h2>\n<!-- hide later sections')).toBe(
      '\\<h2>Tests run\\</h2>\n\\<!-- hide later sections',
    );
    expect(blockText('prefix \\<h2>Tests run\\</h2> and \\\\<h2>still safe\\\\</h2>')).toBe(
      'prefix \\<h2>Tests run\\</h2> and \\\\\\<h2>still safe\\\\\\</h2>',
    );
    expect(blockText('Updated `Array<string>` and ``a`<b>`` where x < y and <b>bold</b>')).toBe(
      'Updated `Array<string>` and ``a`<b>`` where x < y and \\<b>bold\\</b>',
    );
    expect(blockText('Unmatched `<b> stays escaped')).toBe('Unmatched `\\<b> stays escaped');
    expect(blockText('Escaped \\`<i>` stays escaped')).toBe('Escaped \\`\\<i>` stays escaped');
    expect(blockText('Backslash inside code `a \\`<b> escapes after closing')).toBe(
      'Backslash inside code `a \\`\\<b> escapes after closing',
    );
  });

  it('tracks inline code spans across lines within the same paragraph', () => {
    expect(blockText('Intro `code\ncontinued` <h2>Tests run</h2> `tail')).toBe(
      'Intro `code\ncontinued` \\<h2>Tests run\\</h2> `tail',
    );
    expect(blockText('Use `Array<\nstring>` and <h2>Fake</h2>')).toBe(
      'Use `Array<\nstring>` and \\<h2>Fake\\</h2>',
    );
    expect(blockText('- item 1 `open\n- item 2 `code` <h2>Fake</h2> `end')).toBe(
      '- item 1 `open\n- item 2 `code` \\<h2>Fake\\</h2> `end',
    );
    expect(blockText('> `open\n> close` <h2>Fake</h2> `end')).toBe(
      '> `open\n> close` \\<h2>Fake\\</h2> `end',
    );
    expect(blockText('Intro `code\n<!-- hide `')).toBe('Intro `code\n\\<!-- hide `');
    expect(blockText('Intro `code\n<!-- a ` <h2>Fake</h2> ` b')).toBe(
      'Intro `code\n\\<!-- a ` \\<h2>Fake\\</h2> ` b',
    );
    expect(blockText('Use `Array\n<string>` here')).toBe('Use `Array\n<string>` here');
  });

  it('keeps top-level indented code blocks verbatim without opening paragraph-continuation bypasses', () => {
    expect(blockText('    <div>example</div>\n    # not a heading')).toBe(
      '    <div>example</div>\n    # not a heading',
    );
    expect(blockText('Example:\n\n    <div>example</div>\n\n<h2>After</h2>')).toBe(
      'Example:\n\n    <div>example</div>\n\n\\<h2>After\\</h2>',
    );
    expect(blockText('Intro\n    <h2>Paragraph continuation</h2>')).toBe(
      'Intro\n    \\<h2>Paragraph continuation\\</h2>',
    );
    expect(blockText('- item\n\n    <h2>Loose list paragraph</h2>')).toBe(
      '- item\n\n    \\<h2>Loose list paragraph\\</h2>',
    );
    expect(blockText('- item\n  note\n\n    <!-- hide')).toBe('- item\n  note\n\n    \\<!-- hide');
    expect(blockText('-\titem\n\n    <!-- hide')).toBe('-\titem\n\n    \\<!-- hide');
    expect(blockText('1.\titem\n\n    <!-- hide')).toBe('1.\titem\n\n    \\<!-- hide');
    expect(blockText('- item\nlazy\n\n    <!-- hide')).toBe('- item\nlazy\n\n    \\<!-- hide');
    expect(blockText('- item\n\nNormal paragraph.\n\n    <div>code after list</div>')).toBe(
      '- item\n\nNormal paragraph.\n\n    <div>code after list</div>',
    );
  });

  it('does not treat a backtick line with backticks in its info string as a code fence', () => {
    expect(blockText('```ts`bad\n## Tests run\n<h2>Fake</h2>')).toBe(
      '```ts`bad\n\\## Tests run\n\\<h2>Fake\\</h2>',
    );
    expect(blockText('```x```\n## Tests run')).toBe('```x```\n\\## Tests run');
  });

  it('normalizes standalone CR and Unicode line separators before escaping headings', () => {
    expect(blockText('Intro\r## Tests run\u2028---\u2029<!--')).toBe(
      'Intro\n\\## Tests run\n\\---\n\\<!--',
    );
  });

  it('leaves CommonMark autolinks and pointy-bracket URI destinations intact while escaping HTML', () => {
    expect(blockText('See <https://example.com/x> and <dev+bot@example.co.uk>')).toBe(
      'See <https://example.com/x> and <dev+bot@example.co.uk>',
    );
    expect(blockText('Read [docs](<https://example.com/a b>) and <h2>Fake</h2>')).toBe(
      'Read [docs](<https://example.com/a b>) and \\<h2>Fake\\</h2>',
    );
    expect(blockText('[docs]: <https://example.com/a b>\n[docs]')).toBe(
      '[docs]: <https://example.com/a b>\n[docs]',
    );
    expect(blockText('[x](<h2>Fake</h2>) and <https://example.com/<h2>Bad</h2>>')).toBe(
      '[x](\\<h2>Fake\\</h2>) and \\<https://example.com/\\<h2>Bad\\</h2>>',
    );
    expect(blockText('<https://example.com/a`b> <h2>Fake</h2> `tail')).toBe(
      '\\<https://example.com/a`b> <h2>Fake</h2> `tail',
    );
  });

  it('scans adversarial backtick runs and unclosed URI prefixes in linear time', () => {
    const started = performance.now();
    const matched = `${'`a'.repeat(50_000)} <b>end</b>`;
    const unmatched = `${'`a'.repeat(50_001)} <b>end</b>`;
    const unclosedUris = `${'<https://a'.repeat(50_000)} <b>end</b>`;
    expect(blockText(matched).endsWith('\\<b>end\\</b>')).toBe(true);
    expect(blockText(unmatched).endsWith('\\<b>end\\</b>')).toBe(true);
    expect(blockText(unclosedUris).endsWith('\\<b>end\\</b>')).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
