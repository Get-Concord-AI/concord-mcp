import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { load } from 'js-yaml';
import { isAlias, isMap, isNode, parseDocument, visit, type Document } from 'yaml';
import { z } from 'zod';

const mappingSchema = z.record(z.string(), z.unknown());
type Mapping = z.infer<typeof mappingSchema>;

/** Whether the file holds no YAML at all, which `load` rejects instead of returning nothing. */
export function isBlankYaml(source: string): boolean {
  return source.split('\n').every((line) => /^\s*(?:#.*)?$/u.test(line));
}

/** Each alias becomes its own copy, so an edit cannot change or orphan what shares a value. */
function expandAliases(document: Document): void {
  visit(document, (_key, alias) => {
    if (!isAlias(alias)) return undefined;
    const copy = alias.resolve(document)?.clone();
    if (!isNode(copy)) return undefined;
    Object.assign(copy, { comment: alias.comment, commentBefore: alias.commentBefore });
    // PyYAML, which Hermes reads with, rejects an anchor defined twice.
    visit(copy, (_copyKey, node) => {
      if (isNode(node)) delete node.anchor;
    });
    return copy;
  });
}

function applyChanges(document: Document, path: string[], before: Mapping, after: Mapping): void {
  for (const key of Object.keys(before)) {
    if (!(key in after)) document.deleteIn([...path, key]);
  }
  for (const [key, value] of Object.entries(after)) {
    if (isDeepStrictEqual(before[key], value)) continue;
    const at = [...path, key];
    const previous = mappingSchema.safeParse(before[key]);
    const next = mappingSchema.safeParse(value);
    if (previous.success && next.success && isMap(document.getIn(at, true))) {
      applyChanges(document, at, previous.data, next.data);
    } else {
      document.setIn(at, document.createNode(value));
    }
  }
}

/**
 * The YAML file at `path` with only what differs from `next` rewritten, so comments, long
 * integers and `on`/`off` values elsewhere reach the harness as the user wrote them.
 */
export function editYamlFile(path: string, next: Mapping): string {
  const source = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const document = parseDocument(source, { intAsBigInt: true });
  if (document.errors.length > 0) {
    throw new Error(`${path} could not be parsed; the file was left untouched.`);
  }
  const before = isBlankYaml(source) ? {} : mappingSchema.parse(load(source) ?? {});
  if (isDeepStrictEqual(before, next)) return source;
  expandAliases(document);
  applyChanges(document, [], before, next);
  return document.toString({ lineWidth: 0 });
}
