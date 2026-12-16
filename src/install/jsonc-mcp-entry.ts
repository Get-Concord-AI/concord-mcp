import {
  isJsonObject,
  needsLeadingComma,
  objectEnd,
  parseJsoncObject,
  propertyObject,
  removeProperty,
  uncomment,
} from './jsonc-edit.js';
import type { JsonObject } from './json-value.js';
import { AGENT_KIND_ENV, CONCORD_SERVER_COMMAND, CONCORD_SERVER_KEY } from './mcp-config.js';

/**
 * Concord's stdio entry in a client's JSONC settings file, edited in place so
 * the user's comments, formatting, key order and other servers survive.
 *
 * `serversKey` is the top-level property that holds the client's servers
 * (`mcpServers` for Devin, `amp.mcpServers` for Amp, `mcp` for Crush). `kind`
 * is pinned in the entry's environment so a client started from another
 * harness's shell does not adopt that harness's inherited session id as its own.
 */
export interface JsoncMcpEntry {
  readonly serversKey: string;
  readonly kind: string;
  /** Scalar fields the client requires on every entry, such as Crush's `type: "stdio"`. */
  readonly fields?: Readonly<Record<string, string>>;
}

function concordEntry(existing: JsonObject, spec: JsoncMcpEntry): JsonObject {
  const env = existing['env'];
  return {
    ...existing,
    ...spec.fields,
    command: CONCORD_SERVER_COMMAND,
    env: { ...(isJsonObject(env) ? env : {}), [AGENT_KIND_ENV]: spec.kind },
  };
}

/** Add or refresh Concord's entry; returns `text` unchanged when it is already current. */
export function upsertJsoncMcpEntry(text: string | undefined, spec: JsoncMcpEntry): string {
  const source = text ?? '{}\n';
  const config = parseJsoncObject(source);
  const servers = config[spec.serversKey];
  if (servers !== undefined && !isJsonObject(servers)) {
    throw new Error(`${spec.serversKey} must be an object`);
  }
  const entry = JSON.stringify(concordEntry({}, spec));
  const range = propertyObject(source, spec.serversKey);
  if (range !== undefined) {
    const serverRange = propertyObject(
      source.slice(range.open, range.close + 1),
      CONCORD_SERVER_KEY,
    );
    if (serverRange !== undefined) {
      const start = range.open + serverRange.open;
      const end = range.open + serverRange.close;
      const old = parseJsoncObject(source.slice(start, end + 1));
      const env = old['env'];
      if (
        old['command'] === CONCORD_SERVER_COMMAND &&
        isJsonObject(env) &&
        env[AGENT_KIND_ENV] === spec.kind &&
        Object.entries(spec.fields ?? {}).every(([key, value]) => old[key] === value)
      ) {
        return source;
      }
      // An entry of another kind (Crush `type: "http"` with a url) is replaced, not merged.
      const sameShape = Object.entries(spec.fields ?? {}).every(
        ([key, value]) => old[key] === undefined || old[key] === value,
      );
      const next = JSON.stringify(concordEntry(sameShape ? old : {}, spec));
      return `${source.slice(0, start)}${next}${source.slice(end + 1)}`;
    }
    const comma = needsLeadingComma(source, range.close, Object.keys(servers ?? {}).length > 0);
    const indent =
      /^\s*/u.exec(source.slice(0, range.close).split(/\r?\n/u).at(-1) ?? '')?.[0] ?? '  ';
    const insertion = `${comma ? ',' : ''}\n${indent}  "${CONCORD_SERVER_KEY}": ${entry}\n${indent}`;
    return `${source.slice(0, range.close)}${insertion}${source.slice(range.close)}`;
  }
  const close = objectEnd(source, uncomment(source).indexOf('{'));
  const comma = needsLeadingComma(source, close, Object.keys(config).length > 0);
  return `${source.slice(0, close)}${comma ? ',' : ''}\n  "${spec.serversKey}": {\n    "${CONCORD_SERVER_KEY}": ${entry}\n  }\n${source.slice(close)}`;
}

/**
 * Remove Concord's entry, leaving everything else as written. When the spec
 * pins `fields`, an entry that sets one of them to another value (a user's own
 * `type: "http"` server) is not Concord's and stays.
 */
export function removeJsoncMcpEntry(
  text: string,
  spec: Pick<JsoncMcpEntry, 'serversKey' | 'fields'>,
): string {
  parseJsoncObject(text);
  const range = propertyObject(text, spec.serversKey);
  if (range === undefined) return text;
  const child = propertyObject(text.slice(range.open, range.close + 1), CONCORD_SERVER_KEY);
  if (child === undefined) return text;
  const entry = parseJsoncObject(text.slice(range.open + child.open, range.open + child.close + 1));
  if (
    Object.entries(spec.fields ?? {}).some(
      ([key, value]) => entry[key] !== undefined && entry[key] !== value,
    )
  ) {
    return text;
  }
  return removeProperty(text, range, {
    key: range.open + child.key,
    close: range.open + child.close,
  });
}

/** Whether the file registers a `concord` server, anyone's; false for unparsable text. */
export function hasJsoncMcpEntry(text: string, spec: Pick<JsoncMcpEntry, 'serversKey'>): boolean {
  try {
    const servers = parseJsoncObject(text)[spec.serversKey];
    return isJsonObject(servers) && CONCORD_SERVER_KEY in servers;
  } catch {
    return false;
  }
}

/** Whether the file already holds Concord's current entry, as `upsertJsoncMcpEntry` writes it; false for unparsable text. */
export function hasCurrentJsoncMcpEntry(text: string, spec: JsoncMcpEntry): boolean {
  try {
    return upsertJsoncMcpEntry(text, spec) === text;
  } catch {
    return false;
  }
}
