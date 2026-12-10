import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { canonicalJson, termsHash } from '../src/canonical.ts';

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
});
