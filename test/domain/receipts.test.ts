import { describe, expect, it } from 'vitest';

import {
  describeReceipt,
  idsInPrompt,
  sessionKey,
  ticksFor,
  toReceipt,
  type ReceiptSource,
} from '../../src/domain/receipts.js';

function source(overrides: Partial<ReceiptSource> = {}): ReceiptSource {
  return {
    messageId: 'msg-1',
    status: 'sent',
    createdAt: '2026-01-01T09:00:00.000Z',
    deliveredAt: null,
    readAt: null,
    repliedAt: null,
    failedAt: null,
    errorCode: null,
    expiresAt: null,
    ...overrides,
  };
}

describe('ticksFor', () => {
  it('gives sent and delivered their ticks and passes receipts through', () => {
    expect(ticksFor('sent')).toBe('✓');
    expect(ticksFor('delivered')).toBe('✓✓');
    for (const status of ['read', 'replied', 'failed'] as const) {
      expect(ticksFor(status)).toBe(status);
    }
  });
});

describe('toReceipt', () => {
  it('carries every field, including the nulls that mean "not yet"', () => {
    expect(toReceipt(source())).toEqual({
      message_id: 'msg-1',
      status: 'sent',
      ticks: '✓',
      sent_at: '2026-01-01T09:00:00.000Z',
      delivered_at: null,
      read_at: null,
      replied_at: null,
      failed_at: null,
      error_code: null,
      expires_at: null,
    });
  });
});

describe('describeReceipt', () => {
  it('says when a sent message expires', () => {
    expect(describeReceipt(toReceipt(source()))).toBe(
      '✓ sent 2026-01-01T09:00:00.000Z; not delivered yet (expires never)',
    );
    expect(describeReceipt(toReceipt(source({ expiresAt: '2026-01-01T09:05:00.000Z' })))).toContain(
      'expires 2026-01-01T09:05:00.000Z',
    );
  });

  it('reports delivery, read, reply and failure distinctly', () => {
    expect(
      describeReceipt(
        toReceipt(source({ status: 'delivered', deliveredAt: '2026-01-01T09:00:01.000Z' })),
      ),
    ).toBe('✓✓ delivered 2026-01-01T09:00:01.000Z; not read yet');
    expect(
      describeReceipt(toReceipt(source({ status: 'read', readAt: '2026-01-01T09:00:02.000Z' }))),
    ).toBe('read 2026-01-01T09:00:02.000Z');
    expect(
      describeReceipt(
        toReceipt(source({ status: 'replied', repliedAt: '2026-01-01T09:00:03.000Z' })),
      ),
    ).toBe('replied 2026-01-01T09:00:03.000Z');
    expect(
      describeReceipt(
        toReceipt(
          source({
            status: 'failed',
            failedAt: '2026-01-01T09:00:04.000Z',
            errorCode: 'provider_error',
          }),
        ),
      ),
    ).toBe('failed 2026-01-01T09:00:04.000Z (provider_error)');
  });
});

describe('sessionKey', () => {
  it('hashes a session id, so the raw resume token is never stored', () => {
    const key = sessionKey('resume-token-abc');
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(key).not.toContain('resume-token-abc');
    expect(sessionKey('resume-token-abc')).toBe(key);
  });
});

describe('idsInPrompt', () => {
  it('finds no ids in a prompt that carries none', () => {
    expect(idsInPrompt('No Concord messages here.')).toEqual([]);
  });
});
