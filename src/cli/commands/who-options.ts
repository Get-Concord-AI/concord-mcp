import { InvalidArgumentError } from '@commander-js/extra-typings';
import type { ArchivedOptions } from '../../domain/presence.js';

export function parseWhoLimit(value: string): number {
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new InvalidArgumentError('Expected a page size from 1 to 50.');
  }
  return limit;
}

export function validateWhoOptions(options: ArchivedOptions): void {
  if (options.archived !== true && (options.limit !== undefined || options.cursor !== undefined)) {
    throw new Error('--limit and --cursor require --archived.');
  }
}
