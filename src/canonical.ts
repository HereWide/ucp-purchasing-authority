import { createHash } from 'node:crypto';

/**
 * RFC 8785 (JSON Canonicalization Scheme) for the subset used by commercial terms: objects, arrays, strings, booleans,
 * null and SAFE INTEGERS. Non-integer numbers are refused on purpose: money is integer minor units, and refusing floats
 * removes the only part of RFC 8785 that is hard to get right (number serialisation).
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError('only safe integers are allowed in canonical terms');
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    // RFC 8785 sorts by UTF-16 code units, which is JavaScript's default string comparison.
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  throw new TypeError(`unsupported value in canonical terms: ${typeof value}`);
}

/** base64url SHA-256 of the canonical JSON of the material terms. Buyer and merchant compute it independently. */
export function termsHash(terms: unknown): string {
  return createHash('sha256').update(canonicalJson(terms), 'utf8').digest('base64url');
}
