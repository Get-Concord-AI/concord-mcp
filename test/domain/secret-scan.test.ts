import { describe, expect, it } from 'vitest';

import { z } from 'zod';

import {
  finishWorkInputShape,
  startWorkInputShape,
  transferWorkInputShape,
  updateWorkInputShape,
} from '../../src/domain/schemas.js';
import {
  FREE_TEXT_FIELDS,
  redactFreeText,
  redactionNotice,
  redactSecrets,
  type SecretKind,
} from '../../src/domain/secret-scan.js';

// Built at run time so no credential-shaped literal sits in the source, where
// secret scanners would flag it.
const repeat = (char: string, length: number): string => char.repeat(length);
const FAKE = {
  aws: `AKIA${repeat('Q', 16)}`,
  github: `ghp_${repeat('a', 36)}`,
  githubPat: `github_pat_${repeat('b', 22)}_${repeat('c', 59)}`,
  anthropic: `sk-ant-api03-${repeat('d', 40)}`,
  openai: `sk-proj-${repeat('Ab3', 14)}`,
  stripe: `sk_live_${repeat('f', 24)}`,
  slack: `xoxb-${repeat('1', 12)}-${repeat('g', 24)}`,
  google: `AIza${repeat('h', 35)}`,
  gitlab: `glpat-${repeat('n', 20)}`,
  npm: `npm_${repeat('o', 36)}`,
  jwt: `eyJ${repeat('i', 20)}.eyJ${repeat('j', 20)}.${repeat('k', 20)}`,
  pem: ['-----BEGIN RSA PRIVATE KEY-----', repeat('l', 64), '-----END RSA PRIVATE KEY-----'].join(
    '\n',
  ),
};

describe('redactSecrets', () => {
  it.each<{ kind: SecretKind; value: string }>([
    { kind: 'aws-access-key', value: FAKE.aws },
    { kind: 'github-token', value: FAKE.github },
    { kind: 'github-token', value: FAKE.githubPat },
    { kind: 'anthropic-api-key', value: FAKE.anthropic },
    { kind: 'openai-api-key', value: FAKE.openai },
    { kind: 'stripe-key', value: FAKE.stripe },
    { kind: 'slack-token', value: FAKE.slack },
    { kind: 'google-api-key', value: FAKE.google },
    { kind: 'jwt', value: FAKE.jwt },
    { kind: 'gitlab-token', value: FAKE.gitlab },
    { kind: 'npm-token', value: FAKE.npm },
    { kind: 'private-key', value: FAKE.pem },
  ])('replaces a $kind and keeps the text around it', ({ kind, value }) => {
    const result = redactSecrets(`before ${value} after`);
    expect(result.text).toBe(`before [REDACTED:${kind}] after`);
    expect(result.findings).toEqual([kind]);
  });

  it('names an Anthropic key as such, not as an OpenAI one', () => {
    expect(redactSecrets(FAKE.anthropic).findings).toEqual(['anthropic-api-key']);
  });

  it('replaces a truncated private key through the end of the text', () => {
    const result = redactSecrets(`key:\n-----BEGIN PRIVATE KEY-----\n${repeat('m', 40)}`);
    expect(result.text).toBe('key:\n[REDACTED:private-key]');
  });

  it.each(['Bearer', 'bearer', 'BEARER'])(
    'keeps the %s scheme and replaces only the token',
    (scheme) => {
      const result = redactSecrets(`Authorization: ${scheme} ${repeat('p', 32)}`);
      expect(result.text).toBe(`Authorization: ${scheme} [REDACTED:bearer-token]`);
    },
  );

  it('keeps the user and host of a URL and replaces only its password', () => {
    const result = redactSecrets('DATABASE: postgres://app:s3cr3t-pass@db.internal:5432/main');
    expect(result.text).toBe(
      'DATABASE: postgres://app:[REDACTED:url-password]@db.internal:5432/main',
    );
    expect(result.findings).toEqual(['url-password']);
  });

  it.each([
    ['API_KEY=abcd1234efgh', 'API_KEY=[REDACTED:env-secret]'],
    ['export DB_PASSWORD="hunter2hunter2"', 'export DB_PASSWORD="[REDACTED:env-secret]"'],
    ["GITHUB_TOKEN: 'abcdefgh12345'", "GITHUB_TOKEN: '[REDACTED:env-secret]'"],
    ['CLIENT_SECRET = 0123456789abcdef', 'CLIENT_SECRET = [REDACTED:env-secret]'],
  ])('replaces the value of an env-style secret: %s', (input, expected) => {
    const result = redactSecrets(input);
    expect(result.text).toBe(expected);
    expect(result.findings).toEqual(['env-secret']);
  });

  it('redacts a quoted value that holds the other quote character', () => {
    expect(redactSecrets(`DB_PASSWORD="abcd'efghijkl"`).text).toBe(
      'DB_PASSWORD="[REDACTED:env-secret]"',
    );
    expect(redactSecrets(`DB_PASSWORD='abcd"efghijkl'`).text).toBe(
      "DB_PASSWORD='[REDACTED:env-secret]'",
    );
    expect(redactSecrets(`API_KEY="abcd efghijkl"`).text).toBe('API_KEY="[REDACTED:env-secret]"');
  });

  it('keeps an escaped quote inside a quoted value', () => {
    expect(redactSecrets(String.raw`DB_PASSWORD="abcdefgh\"ijklmnop"`).text).toBe(
      'DB_PASSWORD="[REDACTED:env-secret]"',
    );
    expect(redactSecrets(String.raw`DB_PASSWORD='abcdefgh\'ijklmnop'`).text).toBe(
      "DB_PASSWORD='[REDACTED:env-secret]'",
    );
  });

  it('redacts a single-quoted value that ends in a literal backslash', () => {
    expect(redactSecrets(String.raw`export DB_PASSWORD='longpassword\'`).text).toBe(
      "export DB_PASSWORD='[REDACTED:env-secret]'",
    );
  });

  it('never takes the next line as the value of an empty assignment', () => {
    const note = 'API_KEY=\nCI_JOB_NAME=integration\nPASSWORD:\n  hunter2hunter2';
    expect(redactSecrets(note)).toEqual({ text: note, findings: [] });
    expect(redactSecrets('API_KEY=\t abcd1234efgh').text).toBe('API_KEY=\t [REDACTED:env-secret]');
  });

  it('marks a token inside an env assignment once, by its specific kind', () => {
    const result = redactSecrets(`GITHUB_TOKEN=${FAKE.github}`);
    expect(result.text).toBe('GITHUB_TOKEN=[REDACTED:github-token]');
    expect(result.findings).toEqual(['github-token']);
  });

  it('counts every value it replaces', () => {
    const result = redactSecrets(`${FAKE.github} and ${FAKE.aws} and ${FAKE.github}`);
    expect(result.findings).toEqual(['aws-access-key', 'github-token', 'github-token']);
    expect(result.text).not.toContain('ghp_');
  });

  it.each([
    'Fixed the login flow in src/auth/session.ts',
    'commit 4f9c2a17e3b8d05c6a1e9f2b7d4c8a3e5f1b0c9d',
    'task 3fa85f64-5717-4562-b3fc-2c963f66afa6',
    'token: we need to refresh it before expiry',
    'API_KEY=$API_KEY',
    'API_KEY=${OPENAI_API_KEY}',
    'API_KEY=<your-key-here>',
    'apiKey: process.env.OPENAI_API_KEY',
    'PASSWORD=short',
    'Ask the task-skill owner about sk-pattern docs',
    'see https://example.com/docs?page=2',
    'RISK_TOKEN_BUCKET limits apply',
    'TOKEN_LIMIT=100000000',
    'TOKENIZER=sentencepiece',
    'MAX_TOKENS_PER_MIN=12345678',
    'CSRF_TOKEN_HEADER=X-CSRF-Token',
    'pip install sk-learn-pipeline-for-everything-long',
    'task-sk-123456789012345678901',
    'Bearer tokens expire after an hour',
    'release sk-ProjectAlpha-ReleaseCandidateBuild-X',
  ])('leaves ordinary text alone: %s', (text) => {
    expect(redactSecrets(text)).toEqual({ text, findings: [] });
  });

  it.each([
    ['capitals', `${'TOKEN_'.repeat(20_000)}!`],
    ['key prefixes', 'sk-'.repeat(40_000)],
    ['key prefixes and words', `sk-${'a-'.repeat(60_000)}`],
    ['token headers', 'eyJaaaaaaaa.'.repeat(10_000)],
    ['letters', 'a'.repeat(100_000)],
  ])('stays fast on 100 KB of repeated %s', (_shape, text) => {
    const started = Date.now();
    redactSecrets(text);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('is stable: redacting twice changes nothing more', () => {
    const once = redactSecrets(`API_KEY=abcd1234efgh ${FAKE.github}`);
    expect(redactSecrets(once.text)).toEqual({ text: once.text, findings: [] });
  });
});

describe('redactionNotice', () => {
  it('says nothing when nothing was redacted', () => {
    expect(redactionNotice([])).toBeUndefined();
  });

  it('names the kinds and the count, never a value', () => {
    expect(redactionNotice(['github-token', 'aws-access-key', 'github-token'])).toBe(
      'Concord redacted 3 secret values (aws-access-key, github-token) before storing or ' +
        'sending. Refer to credentials by name, never by value.',
    );
    expect(redactionNotice(['jwt'])).toContain('redacted 1 secret value (jwt)');
  });
});

describe('redactFreeText', () => {
  it('redacts free-text fields, strings and lists, and nothing else', () => {
    const { args, findings } = redactFreeText({
      task_id: FAKE.github,
      idempotency_key: FAKE.github,
      changed_files: ['src/a.ts'],
      what_changed: `Rotated ${FAKE.github}`,
      tests_run: [`echo ${FAKE.aws}`, 'pnpm test'],
      expected_version: 2,
    });
    expect(args).toEqual({
      task_id: FAKE.github,
      idempotency_key: FAKE.github,
      changed_files: ['src/a.ts'],
      what_changed: 'Rotated [REDACTED:github-token]',
      tests_run: ['echo [REDACTED:aws-access-key]', 'pnpm test'],
      expected_version: 2,
    });
    expect(findings).toEqual(['github-token', 'aws-access-key']);
  });

  it('redacts strings inside objects in a list, such as provenance, and the diff size', () => {
    const { args, findings } = redactFreeText({
      provenance: [
        { field: 'tests_run', source: 'https://ci:hunter22@example.test/runs/44' },
        { field: 'reported_outcome', source: `CI run, token ${FAKE.github}` },
      ],
      diff_size: `+12 / -3 (${FAKE.npm})`,
      expected_version: 2,
    });
    expect(args).toEqual({
      provenance: [
        { field: 'tests_run', source: 'https://ci:[REDACTED:url-password]@example.test/runs/44' },
        { field: 'reported_outcome', source: 'CI run, token [REDACTED:github-token]' },
      ],
      diff_size: '+12 / -3 ([REDACTED:npm-token])',
      expected_version: 2,
    });
    expect(findings).toEqual(['url-password', 'github-token', 'npm-token']);
  });

  // A new prose field must be redacted or knowingly left out, never forgotten.
  const NOT_PROSE = new Set([
    'task_id',
    'agent_id',
    'workspace_id',
    'kind',
    'owner',
    'model',
    'branch',
    'worktree',
    'cwd',
    'parent_task_id',
    'expected_files',
    'changed_files',
    'modules',
    'domains',
    'risk_tags',
    'to_agent_id',
    'reply_to_message_id',
    'idempotency_key',
    'handoff_id',
    'needs_review_from',
  ]);

  it.each([
    ['start_work', startWorkInputShape],
    ['update_work', updateWorkInputShape],
    ['transfer_work', transferWorkInputShape],
    ['finish_work', finishWorkInputShape],
  ])('covers every text field of %s', (_tool, shape) => {
    const textFields = Object.entries(shape)
      .filter(
        ([, schema]) =>
          z.instanceof(z.ZodType).parse(schema).safeParse('text').success ||
          z.instanceof(z.ZodType).parse(schema).safeParse(['text']).success ||
          z
            .instanceof(z.ZodType)
            .parse(schema)
            .safeParse([{ field: 'text', source: 'text' }]).success,
      )
      .map(([name]) => name);
    const unclassified = textFields.filter(
      (name) => !FREE_TEXT_FIELDS.has(name) && !NOT_PROSE.has(name),
    );
    expect(unclassified).toEqual([]);
  });
});
