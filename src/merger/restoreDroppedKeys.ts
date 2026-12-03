/**
 * Locale safety net: put back every key `ours` has that a merge result
 * dropped, recursively.
 *
 * The merge result may still add keys or change values; only keys that exist
 * in `ours` and are missing from the result (or set to `undefined`, which is
 * how `Merger` marks a deletion) are restored. A restored key keeps its
 * position relative to the keys around it in `ours`.
 *
 * The result is changed in place. Returns the dotted paths of the restored
 * keys.
 */
export function restoreDroppedKeys(result: any, ours: any): string[] {
  const restored: string[] = [];
  restore(result, ours, [], restored);
  return restored;
}

/**
 * Whether the path is a storefront locale file (`locales/*.json`), the only
 * files the locale safety net applies to.
 */
export function isLocaleFile(file: string): boolean {
  return /^locales\/[^/]+\.json$/.test(file.replace(/\\/g, '/'));
}

const isPlainObject = (value: any): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasKey = (object: Record<string, any>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(object, key) &&
  object[key] !== undefined;

function restore(
  result: any,
  ours: any,
  path: string[],
  restored: string[],
): void {
  if (!isPlainObject(result) || !isPlainObject(ours)) {
    return;
  }

  const oursKeys = Object.keys(ours);
  const missing = oursKeys.filter((key) => !hasKey(result, key));

  // Keys present on both sides: look for dropped keys deeper down.
  for (const key of oursKeys) {
    if (hasKey(result, key)) {
      restore(result[key], ours[key], path.concat(key), restored);
    }
  }

  if (missing.length === 0) {
    return;
  }

  // Rebuild the key order: each restored key goes right after the nearest key
  // that precedes it in `ours` and is still in the result.
  const keys = Object.keys(result).filter((key) => hasKey(result, key));
  for (const key of missing) {
    let insertAt = 0;
    for (let i = oursKeys.indexOf(key) - 1; i >= 0; i--) {
      const position = keys.indexOf(oursKeys[i]);
      if (position >= 0) {
        insertAt = position + 1;
        break;
      }
    }
    keys.splice(insertAt, 0, key);
  }

  const values: Record<string, any> = {};
  for (const key of keys) {
    values[key] = hasKey(result, key) ? result[key] : ours[key];
  }
  for (const key of Object.keys(result)) {
    delete result[key];
  }
  for (const key of keys) {
    result[key] = values[key];
  }

  // Report this level's keys in document order.
  const missingSet = new Set(missing);
  for (const key of keys) {
    if (missingSet.has(key)) {
      restored.push(path.concat(key).join('.'));
    }
  }
}
