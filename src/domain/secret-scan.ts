/**
 * Credential redaction for the free text agents write into Concord: notes,
 * messages and handoff evidence. That text is stored, rendered into
 * `.concord/` artifacts, read by peer agents and, in Cloud mode, forwarded to
 * Concord Cloud, so a pasted token would travel to every one of them.
 *
 * Only well-known credential shapes are matched, to keep false positives near
 * zero: no entropy heuristics. Pure and dependency-free.
 */

export const SECRET_KINDS = [
  'private-key',
  'url-password',
  'aws-access-key',
  'github-token',
  'gitlab-token',
  'npm-token',
  'anthropic-api-key',
  'openai-api-key',
  'stripe-key',
  'slack-token',
  'google-api-key',
  'jwt',
  'bearer-token',
  'env-secret',
] as const;
export type SecretKind = (typeof SECRET_KINDS)[number];

export interface SecretRedaction {
  readonly text: string;
  /** One entry per value replaced, in the order the patterns ran. */
  readonly findings: readonly SecretKind[];
}

/** What replaces a value: names the kind, never any part of the value. */
export function redactionMarker(kind: SecretKind): string {
  return `[REDACTED:${kind}]`;
}

interface TokenPattern {
  readonly kind: SecretKind;
  readonly pattern: RegExp;
  /** A further check on a match, kept out of the pattern so the scan stays linear. */
  readonly accept?: (match: string) => boolean;
}

// Order matters: a block or URL is replaced before the tokens it may contain,
// and `sk-ant-` before the broader `sk-`.
const TOKEN_PATTERNS: readonly TokenPattern[] = [
  { kind: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  {
    kind: 'github-token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g,
  },
  { kind: 'gitlab-token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36,}\b/g },
  { kind: 'anthropic-api-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  // A key mixes digits and capitals; `sk-learn-pipeline-…` prose does not.
  {
    kind: 'openai-api-key',
    pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g,
    accept: (match) => /\d/.test(match) && /[A-Z]/.test(match),
  },
  { kind: 'stripe-key', pattern: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { kind: 'slack-token', pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g },
  {
    kind: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,}/g,
  },
];

// A PEM private key, through its END line or, if truncated, the end of the text.
const PRIVATE_KEY_PATTERN =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g;

// `Authorization: Bearer …`: only the token is replaced.
// The scheme is case-insensitive in HTTP (RFC 9110), so `bearer` counts too.
const BEARER_PATTERN = /\b(Bearer\s+)(?![[])[A-Za-z0-9._~+/-]{16,}=*/gi;

// `scheme://user:password@host`: only the password is replaced. Every part is
// bounded so the scan stays linear on long runs of letters.
const URL_PASSWORD_PATTERN = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]{1,256}:)([^\s@/]{1,256})@/gi;

// `API_KEY=…`, `export DB_PASSWORD="…"`, `GITHUB_TOKEN: …` — upper-case names
// ending in the secret word, as in `.env` files and CI settings, so prose
// ("token: refresh it") and limits (`TOKEN_LIMIT`, `MAX_TOKENS`) are left
// alone. Placeholders, references (`$VAR`, `<token>`, `${…}`, `process.env.X`)
// and plain numbers are not values. The separator stays on one line, so an
// empty `API_KEY=` never takes the next line as its value. The name prefix is
// bounded so a long run of capitals cannot make the scan quadratic.
// A value is not a placeholder, a reference or a plain number.
const NOT_A_PLACEHOLDER = String.raw`(?![$<{%[])(?!process\.env\.)(?!os\.environ)(?!\d+(?:["'\s]|$))`;
// Each quoted form ends only at its own closing quote, so the other quote
// character may appear inside the value. Double quotes and single quotes both
// accept backslash escapes; a single-quoted shell value has none, so a value
// ending in a literal backslash (`'abc\'`) is matched by the fallback.
const ENV_SECRET_PATTERN = new RegExp(
  String.raw`\b([A-Z0-9_]{0,40}(?:SECRET(?:_KEY)?|PASSWORD|PASSWD|TOKEN|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?))(?![A-Z0-9_])([ \t]*[=:][ \t]*)` +
    String.raw`(?:(")${NOT_A_PLACEHOLDER}(?:[^"\\\n]|\\.){8,}"|(')${NOT_A_PLACEHOLDER}(?:(?:[^'\\\n]|\\.){8,}|[^'\n]{8,})'|${NOT_A_PLACEHOLDER}[^\s"']{8,})`,
  'g',
);

/** Replace every recognized credential in `text`. Text without one is returned unchanged. */
export function redactSecrets(text: string): SecretRedaction {
  const findings: SecretKind[] = [];
  let redacted = text.replace(PRIVATE_KEY_PATTERN, () => {
    findings.push('private-key');
    return redactionMarker('private-key');
  });
  redacted = redacted.replace(URL_PASSWORD_PATTERN, (_match, prefix: string) => {
    findings.push('url-password');
    return `${prefix}${redactionMarker('url-password')}@`;
  });
  for (const { kind, pattern, accept } of TOKEN_PATTERNS) {
    redacted = redacted.replace(pattern, (match) => {
      if (accept !== undefined && !accept(match)) return match;
      findings.push(kind);
      return redactionMarker(kind);
    });
  }
  redacted = redacted.replace(BEARER_PATTERN, (_match, prefix: string) => {
    findings.push('bearer-token');
    return `${prefix}${redactionMarker('bearer-token')}`;
  });
  redacted = redacted.replace(
    ENV_SECRET_PATTERN,
    (
      _match,
      name: string,
      separator: string,
      doubleQuote: string | undefined,
      singleQuote: string | undefined,
    ) => {
      const quote = doubleQuote ?? singleQuote ?? '';
      findings.push('env-secret');
      return `${name}${separator}${quote}${redactionMarker('env-secret')}${quote}`;
    },
  );
  return { text: redacted, findings };
}

/**
 * The free-text arguments of the write tools: everything an agent writes in
 * its own words. Identifiers, paths, versions and enums are left untouched so
 * routing, overlap checks and idempotency keep working.
 */
export const FREE_TEXT_FIELDS: ReadonlySet<string> = new Set([
  'title',
  'summary',
  'notes',
  'content',
  'reason',
  'supersede_reason',
  'what_changed',
  'tests_run',
  'known_risks',
  'assumptions',
  'decisions',
  'guardrails_checked',
  'next_steps',
  'open_questions',
  'diff_size',
  'provenance',
]);

/** A tool call's arguments, as JSON. */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonArguments = Record<string, JsonValue>;

/**
 * `args` with credentials redacted from its `FREE_TEXT_FIELDS`: every string
 * inside them, in lists and in objects (such as `provenance` entries) alike;
 * keys stay as written. One pass for both the local tools and the Cloud proxy.
 */
export function redactFreeText(args: JsonArguments): {
  args: JsonArguments;
  findings: SecretKind[];
} {
  const findings: SecretKind[] = [];
  const redact = (value: JsonValue): JsonValue => {
    if (typeof value === 'string') {
      const result = redactSecrets(value);
      findings.push(...result.findings);
      return result.text;
    }
    if (Array.isArray(value)) return value.map(redact);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]));
  };
  const redacted: JsonArguments = Object.fromEntries(
    Object.entries(args).map(([name, value]) => [
      name,
      FREE_TEXT_FIELDS.has(name) ? redact(value) : value,
    ]),
  );
  return { args: redacted, findings };
}

/** One line for the agent that wrote a secret: the kinds and count, never the values. */
export function redactionNotice(findings: readonly SecretKind[]): string | undefined {
  if (findings.length === 0) return undefined;
  const kinds = [...new Set(findings)].sort().join(', ');
  const count = findings.length;
  return (
    `Concord redacted ${String(count)} secret value${count === 1 ? '' : 's'} (${kinds}) ` +
    'before storing or sending. Refer to credentials by name, never by value.'
  );
}
