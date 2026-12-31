import { harnessNames, type HarnessName } from './harness-config.js';

/** `claude` is the executable name; the catalog id stays `claude-code`. */
const CLAUDE_ALIAS = 'claude';

/**
 * `--clients` named something that is not a `HARNESS_CONFIGS` key.
 * Setup throws this before it writes.
 */
export class UnknownSetupClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownSetupClientError';
  }
}

function knownClients(): string {
  return `Known clients: ${harnessNames.join(', ')}. "${CLAUDE_ALIAS}" is an alias of claude-code.`;
}

function isHarnessName(value: string): value is HarnessName {
  return harnessNames.some((name) => name === value);
}

/**
 * Parse `--clients`. `undefined` means every client, which is today's setup.
 * An unknown id throws and setup must not write.
 */
export function parseSetupClients(list: undefined): undefined;
export function parseSetupClients(list: string): ReadonlySet<HarnessName>;
export function parseSetupClients(list: string | undefined): ReadonlySet<HarnessName> | undefined;
export function parseSetupClients(list: string | undefined): ReadonlySet<HarnessName> | undefined {
  if (list === undefined) return undefined;
  const tokens = list
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (tokens.length === 0) {
    throw new UnknownSetupClientError(`--clients needs at least one client id. ${knownClients()}`);
  }
  const selected = new Set<HarnessName>();
  for (const token of tokens) {
    const id = token === CLAUDE_ALIAS ? 'claude-code' : token;
    if (!isHarnessName(id)) {
      throw new UnknownSetupClientError(`Unknown client "${token}". ${knownClients()}`);
    }
    selected.add(id);
  }
  return selected;
}

/** True when setup has no client list, or the list names one of `harnesses`. */
export function clientSelected(
  clients: ReadonlySet<HarnessName> | undefined,
  harnesses: HarnessName | readonly HarnessName[],
): boolean {
  if (clients === undefined) return true;
  if (typeof harnesses === 'string') return clients.has(harnesses);
  return harnesses.some((name) => clients.has(name));
}
