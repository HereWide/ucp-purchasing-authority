import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { SignJWT, decodeJwt, generateKeyPair } from 'jose';
import type pg from 'pg';
import { AuthorityError, RECEIPT_TYPE, type Authority } from '../src/authority.ts';
import { termsHash } from '../src/canonical.ts';
import { budget, makeAuthority, percentile, seed, startDatabase, terms } from './harness.ts';

let db: { pool: pg.Pool; stop: () => Promise<void> };
let authority: Authority;
const results: Record<string, unknown> = {};

const reason = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'ok'; } catch (e) { if (e instanceof AuthorityError) return e.reason; throw e; }
};

before(async () => { db = await startDatabase(); authority = await makeAuthority(db.pool); });
after(async () => {
  mkdirSync(new URL('../results/', import.meta.url), { recursive: true });
  writeFileSync(new URL('../results/latest.json', import.meta.url), JSON.stringify({ at: new Date().toISOString(), node: process.version, ...results }, null, 2));
  await db.stop();
});

describe('shared budgets under concurrency', () => {
  it('two agents asking for £7,000 each against £10,000: exactly one is held (20 rounds)', async () => {
    let exactlyOne = 0;
    for (let round = 0; round < 20; round++) {
      const { budgetId, agentIds } = await seed(db.pool, { limitMinor: 1_000_000, agents: 2 });
      const outcomes = await Promise.all(agentIds.map((agentId) => reason(authority.reserve({ agentId, budgetId, idempotencyKey: 'k', merchant: 'av.example', terms: terms(700_000) }))));
      if (outcomes.filter((o) => o === 'ok').length === 1 && outcomes.includes('budget_exhausted')) exactlyOne++;
      const b = await budget(db.pool, budgetId);
      assert.ok(b.held + b.committed <= b.limit);
    }
    results.twoAgents = { rounds: 20, exactlyOne };
    assert.equal(exactlyOne, 20);
  });

  it('100 simultaneous requests against one budget never overspend', async () => {
    const { budgetId, agentIds } = await seed(db.pool, { limitMinor: 100_000, agents: 10 });
    const latencies: number[] = [];
    const started = performance.now();
    const outcomes = await Promise.all(Array.from({ length: 100 }, async (_, i) => {
      const t = performance.now();
      const o = await reason(authority.reserve({ agentId: agentIds[i % 10]!, budgetId, idempotencyKey: `k${i}`, merchant: 'it.example', terms: terms(2_500, `SKU-${i}`) }));
      latencies.push(performance.now() - t);
      return o;
    }));
    const wall = performance.now() - started;
    const held = outcomes.filter((o) => o === 'ok').length;
    const b = await budget(db.pool, budgetId);
    const overspendMinor = Math.max(0, b.held + b.committed - b.limit);
    results.hundredConcurrent = {
      requests: 100, held, refused: outcomes.filter((o) => o === 'budget_exhausted').length, overspendMinor,
      p50ms: Math.round(percentile(latencies, 50)), p95ms: Math.round(percentile(latencies, 95)), throughputPerSecond: Math.round(100 / (wall / 1000)), poolSize: db.pool.options.max,
    };
    assert.equal(held, 40);
    assert.equal(b.held, 100_000);
    assert.equal(overspendMinor, 0);
  });

  it('a repeated request returns the same reservation; the same key with different terms is refused', async () => {
    const { budgetId, agentIds } = await seed(db.pool, { limitMinor: 50_000, agents: 1 });
    const input = { agentId: agentIds[0]!, budgetId, idempotencyKey: 'order-1', merchant: 'it.example', terms: terms(10_000) };
    const [a, b] = await Promise.all([authority.reserve(input), authority.reserve(input).catch(async () => authority.reserve(input))]);
    assert.equal(a.id, b.id);
    assert.equal((await budget(db.pool, budgetId)).held, 10_000);
    assert.equal(await reason(authority.reserve({ ...input, terms: terms(20_000) })), 'idempotency_conflict');
  });
});

describe('authority receipts', () => {
  async function held(amount = 10_000) {
    const { budgetId, agentIds } = await seed(db.pool, { limitMinor: 100_000, agents: 1 });
    const t = terms(amount);
    const { id } = await authority.reserve({ agentId: agentIds[0]!, budgetId, idempotencyKey: 'r', merchant: 'it.example', terms: t });
    return { id, t, budgetId, agentId: agentIds[0]! };
  }

  it('verifies once, live; a replay is refused even when ten merchants race', async () => {
    const { id, t } = await held();
    const receipt = await authority.issueReceipt(id, 'it.example', 'chk_1');
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => reason(authority.verify({ receipt, merchant: 'it.example', termsSha256: termsHash(t) }))));
    results.concurrentVerify = { attempts: 10, accepted: outcomes.filter((o) => o === 'ok').length, replayed: outcomes.filter((o) => o === 'replayed').length };
    assert.equal(outcomes.filter((o) => o === 'ok').length, 1);
    assert.equal(outcomes.filter((o) => o === 'replayed').length, 9);
  });

  it('issues receipts with every required claim, a pairwise subject and no internal identifiers or budgets', async () => {
    const { id, agentId } = await held();
    const claims = decodeJwt(await authority.issueReceipt(id, 'it.example', 'chk_c'));
    const schema = JSON.parse(readFileSync(new URL('../schemas/authority-receipt.claims.schema.json', import.meta.url), 'utf8'));
    for (const k of schema.required) assert.ok(k in claims, `missing ${k}`);
    assert.notEqual(claims.sub, agentId);
    assert.ok(Number(claims.exp) - Number(claims.iat) <= 300);
    assert.ok(!JSON.stringify(claims).includes('bud_'));
    assert.notEqual(authority.pairwise(agentId, 'a.example'), authority.pairwise(agentId, 'b.example'));
  });

  it('refuses the wrong merchant, different terms, a forged signature and a token with the wrong type', async () => {
    const { id, t } = await held();
    const receipt = await authority.issueReceipt(id, 'it.example', 'chk_2');
    assert.equal(await reason(authority.verify({ receipt, merchant: 'other.example', termsSha256: termsHash(t) })), 'wrong_audience');
    assert.equal(await reason(authority.verify({ receipt, merchant: 'it.example', termsSha256: termsHash(terms(1)) })), 'terms_mismatch');
    const forger = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    const forged = await new SignJWT({ terms_sha256: termsHash(t) }).setProtectedHeader({ alg: 'EdDSA', kid: authority.signer.kid, typ: RECEIPT_TYPE })
      .setIssuer(authority.issuer).setAudience('it.example').setIssuedAt().setExpirationTime('60s').setJti('forged').sign(forger.privateKey);
    assert.equal(await reason(authority.verify({ receipt: forged, merchant: 'it.example', termsSha256: termsHash(t) })), 'invalid_signature');
    const wrongType = await new SignJWT({ terms_sha256: termsHash(t) }).setProtectedHeader({ alg: 'EdDSA', kid: authority.signer.kid, typ: 'JWT' })
      .setIssuer(authority.issuer).setAudience('it.example').setIssuedAt().setExpirationTime('60s').setJti('x').sign(authority.signer.privateKey);
    assert.equal(await reason(authority.verify({ receipt: wrongType, merchant: 'it.example', termsSha256: termsHash(t) })), 'invalid_signature');
    // Still usable by the right merchant with the right terms: the failed attempts consumed nothing.
    assert.equal(await reason(authority.verify({ receipt, merchant: 'it.example', termsSha256: termsHash(t) })), 'ok');
  });

  it('a material change of terms withdraws the receipt and needs a new one', async () => {
    const { id, t } = await held(10_000);
    const old = await authority.issueReceipt(id, 'it.example', 'chk_3');
    const changed = { ...terms(12_000), delivery: { method: 'Same day', amountMinor: 2_000 } };
    changed.amountMinor = 12_000;
    await authority.amendTerms(id, changed);
    // The old receipt matches the old terms offline, but the live check knows it was withdrawn.
    assert.equal(await reason(authority.verify({ receipt: old, merchant: 'it.example', termsSha256: termsHash(t) })), 'receipt_withdrawn');
    // Presented against the new terms, it does not even pass the offline check.
    assert.equal(await reason(authority.verify({ receipt: old, merchant: 'it.example', termsSha256: termsHash(changed) })), 'terms_mismatch');
    const fresh = await authority.issueReceipt(id, 'it.example', 'chk_3');
    assert.equal(await reason(authority.verify({ receipt: fresh, merchant: 'it.example', termsSha256: termsHash(changed) })), 'ok');
  });

  it('an expired receipt is refused', async () => {
    const { id, t } = await held();
    const receipt = await authority.issueReceipt(id, 'it.example', 'chk_4');
    await db.pool.query(`update receipts set expires_at = now() - interval '1 minute' where reservation_id = $1`, [id]);
    assert.equal(await reason(authority.verify({ receipt, merchant: 'it.example', termsSha256: termsHash(t) })), 'receipt_expired');
  });
});

describe('revocation, expiry and uncertain outcomes', () => {
  it('revocation fails closed at once, releases holds, and marks merchant-verified holds uncertain', async () => {
    const { budgetId, agentIds } = await seed(db.pool, { limitMinor: 100_000, agents: 1 });
    const agentId = agentIds[0]!;
    const a = await authority.reserve({ agentId, budgetId, idempotencyKey: 'a', merchant: 'm.example', terms: terms(10_000) });
    const b = await authority.reserve({ agentId, budgetId, idempotencyKey: 'b', merchant: 'm.example', terms: terms(20_000, 'B') });
    const rb = await authority.issueReceipt(b.id, 'm.example', 'chk_b');
    await authority.verify({ receipt: rb, merchant: 'm.example', termsSha256: termsHash(terms(20_000, 'B')) });
    const pending = await authority.issueReceipt(a.id, 'm.example', 'chk_a');
    const t0 = performance.now();
    const outcome = await authority.revokeAgent(agentId);
    const refusedAfter = await reason(authority.reserve({ agentId, budgetId, idempotencyKey: 'c', merchant: 'm.example', terms: terms(1_000) }));
    const verifyAfter = await reason(authority.verify({ receipt: pending, merchant: 'm.example', termsSha256: termsHash(terms(10_000)) }));
    results.revocation = { revokeAndFirstRefusalMs: Math.round(performance.now() - t0), released: outcome.released, uncertain: outcome.uncertain, nextReserve: refusedAfter, pendingReceipt: verifyAfter };
    assert.deepEqual(outcome, { released: 1, uncertain: 1 });
    assert.equal(refusedAfter, 'agent_revoked');
    assert.equal(verifyAfter, 'receipt_withdrawn');
    assert.equal((await budget(db.pool, budgetId)).held, 20_000); // the uncertain one stays held until a person reconciles it
    assert.equal(await authority.reconcile(b.id, { kind: 'committed', amountMinor: 20_000 }), 'committed');
    assert.deepEqual(await budget(db.pool, budgetId), { held: 0, committed: 20_000, limit: 100_000 });
  });

  it('four workers expiring together release each hold exactly once', async () => {
    const { budgetId, agentIds } = await seed(db.pool, { limitMinor: 1_000_000, agents: 1 });
    for (let i = 0; i < 30; i++) await authority.reserve({ agentId: agentIds[0]!, budgetId, idempotencyKey: `e${i}`, merchant: 'm.example', terms: terms(1_000, `E${i}`), ttlSeconds: 1 });
    await db.pool.query(`update reservations set expires_at = now() - interval '1 second' where budget_id = $1`, [budgetId]);
    const counts = await Promise.all([authority.expire(), authority.expire(), authority.expire(), authority.expire()]);
    results.parallelExpiry = { workers: 4, expired: counts.reduce((a, b) => a + b, 0) };
    assert.equal(counts.reduce((a, b) => a + b, 0), 30);
    assert.equal((await budget(db.pool, budgetId)).held, 0);
  });

  it('commits the actual amount, releases the remainder, is idempotent, and never commits more than authorised', async () => {
    const { budgetId, agentIds } = await seed(db.pool, { limitMinor: 100_000, agents: 1 });
    const r = await authority.reserve({ agentId: agentIds[0]!, budgetId, idempotencyKey: 'p', merchant: 'm.example', terms: terms(50_000) });
    assert.equal(await reason(authority.report(r.id, { kind: 'committed', amountMinor: 60_000 })), 'amount_exceeds_authority');
    assert.equal(await authority.report(r.id, { kind: 'committed', amountMinor: 45_000 }), 'committed');
    assert.equal(await authority.report(r.id, { kind: 'committed', amountMinor: 45_000 }), 'committed');
    assert.equal(await reason(authority.report(r.id, { kind: 'committed', amountMinor: 40_000 })), 'already_committed');
    assert.deepEqual(await budget(db.pool, budgetId), { held: 0, committed: 45_000, limit: 100_000 });
  });

  it('an ambiguous outcome is held as uncertain and is not retried; expiry does not touch it', async () => {
    const { budgetId, agentIds } = await seed(db.pool, { limitMinor: 100_000, agents: 1 });
    const r = await authority.reserve({ agentId: agentIds[0]!, budgetId, idempotencyKey: 'u', merchant: 'm.example', terms: terms(30_000), ttlSeconds: 1 });
    assert.equal(await authority.report(r.id, { kind: 'uncertain' }), 'uncertain');
    await db.pool.query(`update reservations set expires_at = now() - interval '1 minute' where id = $1`, [r.id]);
    await authority.expire();
    assert.equal((await budget(db.pool, budgetId)).held, 30_000);
    assert.equal(await authority.reconcile(r.id, { kind: 'released' }), 'released');
    assert.equal((await budget(db.pool, budgetId)).held, 0);
  });
});
