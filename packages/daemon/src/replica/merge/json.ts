/** JSON values as the merge reads and compares them. */

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An object's own value (`undefined`: it has none): a key such as `constructor` is only ever a key. */
export function own(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

/** {@link own} when it is an object, else an empty one. */
export function ownObject(value: unknown, key: string): JsonObject {
  const found = own(value, key);
  return isObject(found) ? found : {};
}

/** {@link own} when it is text. */
export function ownText(value: unknown, key: string): string | undefined {
  const found = own(value, key);
  return typeof found === 'string' ? found : undefined;
}

/** An object that takes any key (`__proto__` too) as plain data. */
export function emptyObject(): JsonObject {
  return Object.create(null) as JsonObject;
}

/** A copy with some keys set; one set to `undefined` is taken out. */
export function withKeys(value: JsonObject, changes: Readonly<JsonObject>): JsonObject {
  const out = emptyObject();
  for (const key of Object.keys(value)) out[key] = value[key];
  for (const key of Object.keys(changes)) {
    if (changes[key] === undefined) delete out[key];
    else out[key] = changes[key];
  }
  return out;
}

/** Whether two values say the same. The order of an object's keys does not count. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, index) => same(item, b[index]));
  if (!isObject(a) || !isObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]));
}

/** Code-unit order: the same on every computer, whatever its language. */
export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A value's text with the keys in order: the same for two values that say the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** One of two values, the same one whichever comes first. */
export function either(a: unknown, b: unknown): unknown {
  return compareText(canonical(a), canonical(b)) >= 0 ? a : b;
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

export const encode = (text: string): Uint8Array => encoder.encode(text);

/** A file's text, or `undefined` when it is not UTF-8. */
export function decode(bytes: Uint8Array | undefined): string | undefined {
  if (!bytes) return undefined;
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

/** The JSON object a file holds, or `undefined`: no file, not JSON, or something else than an object. */
export function parseObject(source: Uint8Array | string | undefined): JsonObject | undefined {
  const text = typeof source === 'string' ? source : decode(source);
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function sameBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** One of two files, the same one whichever comes first. */
export function eitherBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const shorter = Math.min(a.length, b.length);
  for (let i = 0; i < shorter; i++) if (a[i] !== b[i]) return a[i]! > b[i]! ? a : b;
  return a.length >= b.length ? a : b;
}
