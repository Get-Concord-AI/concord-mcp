import { z } from 'zod';

import { secretRedactionEnabled } from '../config/user-config.js';
import { redactFreeText, redactionNotice, type SecretKind } from '../domain/secret-scan.js';

const jsonArguments = z.record(z.string(), z.json());

/**
 * A write tool's arguments with credentials redacted, before anything is
 * stored, rendered into `.concord/` or delivered to a peer. The redacted
 * arguments go back through the tool's own schema, so the handler keeps its
 * types and limits.
 */
export function redactToolArguments<T>(
  schema: z.ZodType<T>,
  args: T,
  env: NodeJS.ProcessEnv,
): { args: T; findings: readonly SecretKind[] } {
  if (!secretRedactionEnabled(env)) return { args, findings: [] };
  // The round trip drops keys left undefined, which JSON cannot hold.
  const redaction = redactFreeText(jsonArguments.parse(JSON.parse(JSON.stringify(args))));
  if (redaction.findings.length === 0) return { args, findings: [] };
  const parsed = schema.safeParse(redaction.args);
  if (!parsed.success) {
    // Only a marker longer than the value it replaced can get here.
    throw new Error(
      'The text is over its length limit once its secrets are redacted; shorten it and retry.',
    );
  }
  return { args: parsed.data, findings: redaction.findings };
}

interface ToolResponse {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
}

/** Tell the agent what was redacted, by kind and count, never by value. */
export function withRedactionNotice<T extends ToolResponse>(
  result: T,
  findings: readonly SecretKind[],
): T {
  const text = redactionNotice(findings);
  if (text === undefined) return result;
  return {
    ...result,
    content: [...result.content, { type: 'text', text }],
    structuredContent: {
      ...result.structuredContent,
      secrets_redacted: [...new Set(findings)].sort(),
    },
  };
}
