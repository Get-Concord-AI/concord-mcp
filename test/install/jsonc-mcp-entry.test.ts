import { describe, expect, it } from 'vitest';

import { parseJsoncObject } from '../../src/install/jsonc-edit.js';
import { hasJsoncMcpEntry, upsertJsoncMcpEntry } from '../../src/install/jsonc-mcp-entry.js';

const SPEC = { serversKey: 'mcpServers', kind: 'cursor' } as const;

describe('a client config saved with a byte order mark', () => {
  it('gets the Concord entry without losing its mark or its other servers', () => {
    const source = '\uFEFF{\n  "mcpServers": {\n    "other": { "command": "other" }\n  }\n}\n';

    const out = upsertJsoncMcpEntry(source, SPEC);

    expect(out.startsWith('\uFEFF')).toBe(true);
    expect(parseJsoncObject(out)).toMatchObject({
      mcpServers: {
        other: { command: 'other' },
        concord: { command: 'concord-mcp', env: { CONCORD_AGENT_KIND: 'cursor' } },
      },
    });
    expect(hasJsoncMcpEntry(out, SPEC)).toBe(true);
  });

  it('is already current and left as it is', () => {
    const source =
      '\uFEFF{\n  "mcpServers": {\n    "concord": {\n      "command": "concord-mcp",\n      "env": { "CONCORD_AGENT_KIND": "cursor" }\n    }\n  }\n}\n';

    expect(upsertJsoncMcpEntry(source, SPEC)).toBe(source);
  });
});
