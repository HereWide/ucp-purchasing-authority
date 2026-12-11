import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { canonicalJson, termsHash } from '../src/canonical.ts';
import { terms } from './harness.ts';

const load = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));

/**
 * A deliberately small JSON Schema checker for the keywords these schemas use (no dependency). References to other
 * schema files in schemas/ and to local $defs are followed; references to external (UCP) schemas are not.
 */
function errors(schema: Record<string, any>, value: unknown, root: Record<string, any>, at = '$'): string[] {
  const out: string[] = [];
  if (schema.$ref) {
    const ref = String(schema.$ref);
    if (ref.startsWith('#/$defs/')) out.push(...errors(root.$defs[ref.slice(8)], value, root, at));
    else {
      // Resolve against the $id of this schema, then find the schema file with that $id. External (UCP) schemas are skipped.
      const target = new URL(ref, root.$id).href;
      const other = readdirSync(new URL('../schemas/', import.meta.url)).map((f) => load(`schemas/${f}`)).find((d) => d.$id === target);
      if (other) out.push(...errors(other, value, other, at));
      else if (!target.startsWith('https://ucp.dev/')) out.push(`${at}: unresolved $ref ${ref}`);
    }
  }
  if (schema.allOf) for (const s of schema.allOf) out.push(...errors(s, value, root, at));
  if (schema.oneOf && schema.oneOf.filter((s: object) => errors(s, value, root, at).length === 0).length !== 1) out.push(`${at}: not exactly one of oneOf`);
  if ('const' in schema && value !== schema.const) out.push(`${at}: not ${schema.const}`);
  if (schema.enum && !schema.enum.includes(value)) out.push(`${at}: not in enum`);
  const types = schema.type === undefined ? null : [schema.type].flat();
  const typeOf = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;
  if (types && !types.includes(typeOf) && !(typeOf === 'integer' && types.includes('number'))) return [...out, `${at}: ${typeOf} is not ${types}`];
  if (typeof value === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) out.push(`${at}: does not match ${schema.pattern}`);
    if (schema.minLength !== undefined && value.length < schema.minLength) out.push(`${at}: too short`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) out.push(`${at}: too long`);
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) out.push(`${at}: below minimum`);
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) out.push(`${at}: too few items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) out.push(`${at}: too many items`);
    if (schema.items) value.forEach((v, i) => out.push(...errors(schema.items, v, root, `${at}[${i}]`)));
  }
  if (typeOf === 'object') {
    const obj = value as Record<string, unknown>;
    for (const k of schema.required ?? []) if (!(k in obj)) out.push(`${at}: missing ${k}`);
    for (const [k, v] of Object.entries(obj)) {
      if (schema.properties?.[k]) out.push(...errors(schema.properties[k], v, root, `${at}.${k}`));
      else if (schema.additionalProperties === false) out.push(`${at}: unexpected ${k}`);
    }
  }
  return out;
}
const validate = (schemaFile: string, value: unknown, def?: string) => {
  const schema = load(`schemas/${schemaFile}`);
  return errors(def ? schema.$defs[def] : schema, value, schema);
};

describe('canonical JSON (RFC 8785 subset) and schemas', () => {
  it('sorts keys, refuses floats, and is stable across key order', () => {
    assert.equal(canonicalJson({ b: 1, a: [true, null, 'x'] }), '{"a":[true,null,"x"],"b":1}');
    assert.throws(() => canonicalJson({ amount: 1.5 }));
    assert.equal(termsHash({ currency: 'GBP', amountMinor: 1 }), termsHash({ amountMinor: 1, currency: 'GBP' }));
    assert.match(termsHash({ a: 1 }), /^[A-Za-z0-9_-]{43}$/);
  });
  it('every schema file is valid JSON with a draft 2020-12 $schema', () => {
    for (const f of readdirSync(new URL('../schemas/', import.meta.url))) {
      const doc = JSON.parse(readFileSync(new URL(`../schemas/${f}`, import.meta.url), 'utf8'));
      assert.equal(doc.$schema, 'https://json-schema.org/draft/2020-12/schema', f);
    }
  });
  it('the example receipt claims carry every required claim and nothing confidential', () => {
    const schema = JSON.parse(readFileSync(new URL('../schemas/authority-receipt.claims.schema.json', import.meta.url), 'utf8'));
    const example = JSON.parse(readFileSync(new URL('../examples/receipt-claims.json', import.meta.url), 'utf8'));
    for (const k of schema.required) assert.ok(k in example, k);
    for (const forbidden of ['budget', 'limit', 'remaining', 'employee', 'email']) assert.ok(!Object.keys(example).some((k) => k.includes(forbidden)), forbidden);
  });
  it('the examples and the reference terms validate against the schemas; invalid documents do not', () => {
    assert.deepEqual(validate('authority-receipt.claims.schema.json', load('examples/receipt-claims.json')), []);
    assert.deepEqual(validate('verify.request.schema.json', load('examples/verify-request.json')), []);
    assert.deepEqual(validate('ucp-checkout-extension.schema.json', load('examples/ucp-complete-checkout.json').purchasing_authority, 'purchasing_authority'), []);
    assert.deepEqual(validate('terms.schema.json', { ...terms(10_000), delivery: { method: 'Courier', country: 'GB', amountMinor: 500 } }), []);
    assert.deepEqual(validate('verify.response.schema.json', { verified: true, reservation_id: 'rsv_1', currency: 'GBP', amount_minor: 1 }), []);
    assert.deepEqual(validate('verify.response.schema.json', { verified: false, reason: 'replayed' }), []);
    // The checker is not vacuous.
    assert.notDeepEqual(validate('verify.response.schema.json', { verified: false, reason: 'no_such_reason' }), []);
    assert.notDeepEqual(validate('terms.schema.json', { ...terms(10_000), amountMinor: 1.5 }), []);
    const { checkout_id: _, ...withoutCheckout } = load('examples/verify-request.json');
    assert.notDeepEqual(validate('verify.request.schema.json', withoutCheckout), []);
  });
  it('the checkout extension follows UCP schema conventions: self-describing, extends checkout, schema URL under its namespace authority', () => {
    const ext = load('schemas/ucp-checkout-extension.schema.json');
    assert.equal(ext.name, 'com.herewide.shopping.purchasing_authority');
    assert.match(ext.version, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(ext.$defs['dev.ucp.shopping.checkout'].allOf[0].$ref, 'https://ucp.dev/schemas/shopping/checkout.json');
    const authority = new URL(ext.$id).hostname.split('.').reverse().join('.');
    assert.ok(ext.name.startsWith(`${authority}.`), `${ext.name} is not under ${authority}`);
    const spec = readFileSync(new URL('../SPEC.md', import.meta.url), 'utf8');
    assert.ok(spec.includes(`"schema": "${ext.$id}"`), 'SPEC declares the schema at its $id');
    assert.ok(spec.includes(`"version": "${ext.version}"`), 'SPEC declares the same version');
  });
});
