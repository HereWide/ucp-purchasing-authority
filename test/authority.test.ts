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
    const [a, b] = await Promise.all([authority.reserve(input), authority.reserve(input)]);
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
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => reason(authority.verify({ receipt, merchant: 'it.example', checkoutId: 'chk_1', termsSha256: termsHash(t) }))));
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
    assert.equal(await reason(authority.verify({ receipt, merchant: 'other.example', checkoutId: 'chk_2', termsSha256: termsHash(t) })), 'wrong_audience');
    assert.equal(await reason(authority.verify({ receipt, merchant: 'it.example', checkoutId: 'chk_2', termsSha256: termsHash(terms(1)) })), 'terms_mismatch');
    const forger = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    const forged = await new SignJWT({ terms_sha256: termsHash(t) }).setProtectedHeader({ alg: 'EdDSA', kid: authority.signer.kid, typ: RECEIPT_TYPE })
      .setIssuer(authority.issuer).setAudience('it.example').setIssuedAt().setExpirationTime('60s').setJti('forged').sign(forger.privateKey);
    assert.equal(await reason(authority.verify({ receipt: forged, merchant: 'it.example', checkoutId: 'chk_2', termsSha256: termsHash(t) })), 'invalid_signature');
    const wrongType = await new SignJWT({ terms_sha256: termsHash(t) }).setProtectedHeader({ alg: 'EdDSA', kid: authority.signer.kid, typ: 'JWT' })
      .setIssuer(authority.issuer).setAudience('it.example').setIssuedAt().setExpirationTime('60s').setJti('x').sign(authority.signer.privateKey);
    assert.equal(await reason(authority.verify({ receipt: wrongType, merchant: 'it.example', checkoutId: 'chk_2', termsSha256: termsHash(t) })), 'invalid_signature');
    // Still usable by the right merchant with the right terms: the failed attempts consumed nothing.
    assert.equal(await reason(authority.verify({ receipt, merchant: 'it.example', checkoutId: 'chk_2', termsSha256: termsHash(t) })), 'ok');
  });

  it('a material change of terms withdraws the receipt and needs a new one', async () => {
    const { id, t } = await held(10_000);
    const old = await authority.issueReceipt(id, 'it.example', 'chk_3');
    const changed = { ...terms(12_000), delivery: { method: 'Same day', amountMinor: 2_000 } };
    changed.amountMinor = 12_000;
    await authority.amendTerms(id, changed);
    // The old receipt matches the old terms offline, but the live check knows it was withdrawn.
    assert.equal(await reason(authority.verify({ receipt: old, merchant: 'it.example', checkoutId: 'chk_3', termsSha256: termsHash(t) })), 'receipt_withdrawn');
    // Presented against the new terms, it does not even pass the offline check.
    assert.equal(await reason(authority.verify({ receipt: old, merchant: 'it.example', checkoutId: 'chk_3', termsSha256: termsHash(changed) })), 'terms_mismatch');
    const fresh = await authority.issueReceipt(id, 'it.example', 'chk_3');
    assert.equal(await reason(authority.verify({ receipt: fresh, merchant: 'it.example', checkoutId: 'chk_3', termsSha256: termsHash(changed) })), 'ok');
  });

  it('an expired receipt is refused', async () => {
    const { id, t } = await held();
    const receipt = await authority.issueReceipt(id, 'it.example', 'chk_4');
    await db.pool.query(`update receipts set expires_at = now() - interval '1 minute' where reservation_id = $1`, [id]);
    assert.equal(await reason(authority.verify({ receipt, merchant: 'it.example', checkoutId: 'chk_4', termsSha256: termsHash(t) })), 'receipt_expired');
  });
});

describe('revocation, expiry and uncertain outcomes', () => {
  it('revocation fails closed at once, releases holds, and marks merchant-verified holds uncertain', async () => {
    const { budgetId, agentIds } = await seed(db.pool, { limitMinor: 100_000, agents: 1 });
    const agentId = agentIds[0]!;
    const a = await authority.reserve({ agentId, budgetId, idempotencyKey: 'a', merchant: 'm.example', terms: terms(10_000) });
    const b = await authority.reserve({ agentId, budgetId, idempotencyKey: 'b', merchant: 'm.example', terms: terms(20_000, 'B') });
    const rb = await authority.issueReceipt(b.id, 'm.example', 'chk_b');
    await authority.verify({ receipt: rb, merchant: 'm.example', checkoutId: 'chk_b', termsSha256: termsHash(terms(20_000, 'B')) });
    const pending = await authority.issueReceipt(a.id, 'm.example', 'chk_a');
    const t0 = performance.now();
    const outcome = await authority.revokeAgent(agentId);
    const refusedAfter = await reason(authority.reserve({ agentId, budgetId, idempotencyKey: 'c', merchant: 'm.example', terms: terms(1_000) }));
    const verifyAfter = await reason(authority.verify({ receipt: pending, merchant: 'm.example', checkoutId: 'chk_a', termsSha256: termsHash(terms(10_000)) }));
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

describe('adversarial: races, replays, currencies and state transitions', () => {
  const ok = (outcomes: string[]) => outcomes.filter((o) => o === 'ok').length;
  const reasonOrCode = async (p: Promise<unknown>): Promise<string> => {
    try { await p; return 'ok'; } catch (e) { if (e instanceof AuthorityError) return e.reason; return `db:${(e as { code?: string }).code ?? String(e)}`; }
  };
  async function heldFor(opts: { limitMinor?: number; amount?: number; ttlSeconds?: number; merchant?: string } = {}) {
    const { budgetId, agentIds } = await seed(db.pool, { limitMinor: opts.limitMinor ?? 100_000, agents: 1 });
    const t = terms(opts.amount ?? 10_000);
    const merchant = opts.merchant ?? 'm.example';
    const { id } = await authority.reserve({ agentId: agentIds[0]!, budgetId, idempotencyKey: 'h', merchant, terms: t, ttlSeconds: opts.ttlSeconds });
    return { id, t, budgetId, agentId: agentIds[0]!, merchant };
  }
  // Start the competing call 0-5 ms later, so that both orders of the race occur.
  const later = <T>(round: number, fn: () => Promise<T>) => new Promise<T>((resolve, reject) => setTimeout(() => fn().then(resolve, reject), round % 6));
  const state = async (id: string) => (await db.pool.query<{ state: string }>('select state from reservations where id = $1', [id])).rows[0]!.state;

  it('ten simultaneous identical requests return one reservation, even when the budget fits only one', async () => {
    const { budgetId, agentIds } = await seed(db.pool, { limitMinor: 10_000, agents: 1 });
    const input = { agentId: agentIds[0]!, budgetId, idempotencyKey: 'same', merchant: 'm.example', terms: terms(7_000) };
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => authority.reserve(input).then((r) => r.id, (e) => `error:${(e as AuthorityError).reason ?? (e as { code?: string }).code}`)));
    assert.equal(new Set(outcomes).size, 1, outcomes.join(','));
    assert.match(outcomes[0]!, /^rsv_/);
    assert.equal((await budget(db.pool, budgetId)).held, 7_000);
  });

  it('simultaneous requests with the same key and different bodies: one held, the rest idempotency_conflict', async () => {
    const { budgetId, agentIds } = await seed(db.pool, { limitMinor: 1_000_000, agents: 1 });
    const outcomes = await Promise.all(Array.from({ length: 8 }, (_, i) => reasonOrCode(authority.reserve({ agentId: agentIds[0]!, budgetId, idempotencyKey: 'k', merchant: 'm.example', terms: terms(1_000 + i) }))));
    assert.equal(ok(outcomes), 1, outcomes.join(','));
    assert.equal(outcomes.filter((o) => o === 'idempotency_conflict').length, 7, outcomes.join(','));
  });

  it('currency mismatches are refused: request vs budget, amendment vs reservation, checkout vs receipt', async () => {
    const { budgetId, agentIds } = await seed(db.pool, { limitMinor: 100_000, agents: 1 });
    const usd = { ...terms(5_000), currency: 'USD' };
    assert.equal(await reason(authority.reserve({ agentId: agentIds[0]!, budgetId, idempotencyKey: 'usd', merchant: 'm.example', terms: usd })), 'currency_not_allowed');
    const { id, t } = await heldFor();
    assert.equal(await reason(authority.amendTerms(id, usd)), 'currency_not_allowed');
    const receipt = await authority.issueReceipt(id, 'm.example', 'chk_cur');
    // Same amount, different currency at the checkout: the terms hash differs, so nothing is consumed.
    assert.equal(await reason(authority.verify({ receipt, merchant: 'm.example', checkoutId: 'chk_cur', termsSha256: termsHash(usd) })), 'terms_mismatch');
    assert.equal(await reason(authority.verify({ receipt, merchant: 'm.example', checkoutId: 'chk_cur', termsSha256: termsHash(t) })), 'ok');
  });

  it("an agent cannot reserve against another organisation's budget, and the refusal does not reveal that the budget exists", async () => {
    const ours = await seed(db.pool, { limitMinor: 100_000, agents: 1 });
    const theirs = await seed(db.pool, { limitMinor: 100_000, agents: 1 });
    const cross = await reason(authority.reserve({ agentId: ours.agentIds[0]!, budgetId: theirs.budgetId, idempotencyKey: 'cross', merchant: 'm.example', terms: terms(5_000) }));
    const missing = await reason(authority.reserve({ agentId: ours.agentIds[0]!, budgetId: 'bud_does_not_exist', idempotencyKey: 'missing', merchant: 'm.example', terms: terms(5_000) }));
    assert.deepEqual([cross, missing], ['unknown_budget', 'unknown_budget']);
    assert.deepEqual(await budget(db.pool, theirs.budgetId), { held: 0, committed: 0, limit: 100_000 });
    assert.equal(Number((await db.pool.query('select count(*) from reservations where agent_id = $1', [ours.agentIds[0]])).rows[0].count), 0);
    // Its own organisation's budget still works, on the same key.
    assert.equal(await reason(authority.reserve({ agentId: ours.agentIds[0]!, budgetId: ours.budgetId, idempotencyKey: 'cross', merchant: 'm.example', terms: terms(5_000) })), 'ok');
    results.crossOrganisation = { otherOrganisationBudget: cross, nonexistentBudget: missing, heldOnOtherBudget: 0 };
  });

  it('a receipt is bound to its checkout: presented for another checkout it is refused and not consumed', async () => {
    const { id, t } = await heldFor();
    const receipt = await authority.issueReceipt(id, 'm.example', 'chk_A');
    assert.equal(await reason(authority.verify({ receipt, merchant: 'm.example', checkoutId: 'chk_B', termsSha256: termsHash(t) })), 'terms_mismatch');
    assert.equal(await reason(authority.verify({ receipt, merchant: 'm.example', checkoutId: 'chk_A', termsSha256: termsHash(t) })), 'ok');
  });

  it('a reservation is verified at most once, even with several receipts outstanding', async () => {
    const { id, t } = await heldFor();
    const first = await authority.issueReceipt(id, 'm.example', 'chk_1');
    const second = await authority.issueReceipt(id, 'm.example', 'chk_1');
    const outcomes = await Promise.all([first, second].map((receipt) => reason(authority.verify({ receipt, merchant: 'm.example', checkoutId: 'chk_1', termsSha256: termsHash(t) }))));
    assert.equal(ok(outcomes), 1, outcomes.join(','));
    assert.equal(outcomes.filter((o) => o === 'replayed').length, 1, outcomes.join(','));
    // After verification the supplier may have committed: the terms can no longer be changed, and no new receipt verifies.
    assert.equal(await reason(authority.amendTerms(id, terms(5_000))), 'not_held');
    const third = await authority.issueReceipt(id, 'm.example', 'chk_1').catch(() => null);
    if (third) assert.equal(await reason(authority.verify({ receipt: third, merchant: 'm.example', checkoutId: 'chk_1', termsSha256: termsHash(t) })), 'replayed');
  });

  it('replays: another supplier, after release, after commit, after the hold expired', async () => {
    const a = await heldFor({ merchant: 'a.example' });
    const ra = await authority.issueReceipt(a.id, 'a.example', 'chk');
    assert.equal(await reason(authority.issueReceipt(a.id, 'b.example', 'chk')), 'wrong_audience');
    assert.equal(await reason(authority.verify({ receipt: ra, merchant: 'b.example', checkoutId: 'chk', termsSha256: termsHash(a.t) })), 'wrong_audience');
    await authority.report(a.id, { kind: 'failed' });
    assert.equal(await reason(authority.verify({ receipt: ra, merchant: 'a.example', checkoutId: 'chk', termsSha256: termsHash(a.t) })), 'receipt_withdrawn');

    const c = await heldFor();
    const rc = await authority.issueReceipt(c.id, 'm.example', 'chk');
    await authority.report(c.id, { kind: 'committed', amountMinor: c.t.amountMinor });
    assert.notEqual(await reason(authority.verify({ receipt: rc, merchant: 'm.example', checkoutId: 'chk', termsSha256: termsHash(c.t) })), 'ok');

    const e = await heldFor();
    const re = await authority.issueReceipt(e.id, 'm.example', 'chk');
    await db.pool.query(`update reservations set expires_at = now() - interval '1 second' where id = $1`, [e.id]);
    assert.equal(await reason(authority.verify({ receipt: re, merchant: 'm.example', checkoutId: 'chk', termsSha256: termsHash(e.t) })), 'not_held'); // before the worker runs
    await authority.expire();
    assert.equal(await state(e.id), 'expired');
    assert.equal(await reason(authority.verify({ receipt: re, merchant: 'm.example', checkoutId: 'chk', termsSha256: termsHash(e.t) })), 'receipt_withdrawn');
    assert.equal(await reason(authority.issueReceipt(e.id, 'm.example', 'chk')), 'not_held');
  });

  it('a receipt never outlives its reservation', async () => {
    const { id } = await heldFor({ ttlSeconds: 60 });
    const claims = decodeJwt(await authority.issueReceipt(id, 'm.example', 'chk'));
    assert.ok(Number(claims.exp) - Number(claims.iat) <= 60);
  });

  it('state transitions: no double release, no commit after release or expiry, no amendment above the budget', async () => {
    const r = await heldFor({ limitMinor: 20_000, amount: 10_000 });
    assert.equal(await reason(authority.amendTerms(r.id, terms(25_000))), 'budget_exhausted');
    assert.equal(await reason(authority.amendTerms(r.id, terms(0))), 'invalid_amount');
    assert.equal(await authority.report(r.id, { kind: 'failed' }), 'released');
    assert.equal(await reason(authority.report(r.id, { kind: 'failed' })), 'not_held');
    assert.equal(await reason(authority.report(r.id, { kind: 'committed', amountMinor: 10_000 })), 'not_held');
    assert.equal(await reason(authority.report(r.id, { kind: 'uncertain' })), 'not_held');
    assert.deepEqual(await budget(db.pool, r.budgetId), { held: 0, committed: 0, limit: 20_000 });
    const x = await heldFor();
    await db.pool.query(`update reservations set expires_at = now() - interval '1 second' where id = $1`, [x.id]);
    await authority.expire();
    assert.equal(await reason(authority.report(x.id, { kind: 'committed', amountMinor: 10_000 })), 'not_held');
    assert.equal((await budget(db.pool, x.budgetId)).committed, 0);
  });

  it('an uncertain hold is settled only by reconciliation, never by the agent reporting again', async () => {
    const r = await heldFor();
    await authority.report(r.id, { kind: 'uncertain' });
    assert.equal(await reason(authority.report(r.id, { kind: 'failed' })), 'not_held');
    assert.equal(await reason(authority.report(r.id, { kind: 'committed', amountMinor: 10_000 })), 'not_held');
    assert.equal(await reason(authority.report(r.id, { kind: 'uncertain' })), 'not_held');
    assert.equal((await budget(db.pool, r.budgetId)).held, 10_000);
    assert.equal(await reason(authority.reconcile(r.id, { kind: 'committed', amountMinor: 12_000 })), 'amount_exceeds_authority');
    assert.equal(await authority.reconcile(r.id, { kind: 'committed', amountMinor: 9_000 }), 'committed');
    assert.equal(await reason(authority.reconcile(r.id, { kind: 'released' })), 'not_uncertain');
    assert.deepEqual(await budget(db.pool, r.budgetId), { held: 0, committed: 9_000, limit: 100_000 });
  });

  it('revocation racing with verification: no deadlock, and the outcome is always consistent (30 rounds)', async () => {
    const seen: string[] = [];
    for (let round = 0; round < 30; round++) {
      const r = await heldFor();
      const receipt = await authority.issueReceipt(r.id, 'm.example', 'chk');
      const [v, rv] = await Promise.all([
        reasonOrCode(authority.verify({ receipt, merchant: 'm.example', checkoutId: 'chk', termsSha256: termsHash(r.t) })),
        reasonOrCode(later(round, () => authority.revokeAgent(r.agentId))),
      ]);
      seen.push(v);
      assert.equal(rv, 'ok', `revocation failed: ${rv}`);
      assert.ok(['ok', 'agent_revoked', 'receipt_withdrawn'].includes(v), `verify: ${v}`);
      // Verified before revocation: may have been committed, so uncertain. Otherwise released.
      assert.equal(await state(r.id), v === 'ok' ? 'uncertain' : 'released');
    }
    results.revokeVerifyRace = { rounds: 30, verifiedFirst: seen.filter((s) => s === 'ok').length };
  });

  it('amendment racing with verification: no deadlock; either the old receipt or the amendment wins (30 rounds)', async () => {
    for (let round = 0; round < 30; round++) {
      const r = await heldFor();
      const receipt = await authority.issueReceipt(r.id, 'm.example', 'chk');
      const [v, a] = await Promise.all([
        reasonOrCode(authority.verify({ receipt, merchant: 'm.example', checkoutId: 'chk', termsSha256: termsHash(r.t) })),
        reasonOrCode(later(round, () => authority.amendTerms(r.id, terms(12_000)))),
      ]);
      assert.ok((v === 'ok' && a === 'not_held') || (a === 'ok' && v === 'receipt_withdrawn'), `verify ${v}, amend ${a}`);
    }
  });

  it('release racing with verification: no deadlock; a verified hold is not silently released by expiry', async () => {
    for (let round = 0; round < 30; round++) {
      const r = await heldFor();
      const receipt = await authority.issueReceipt(r.id, 'm.example', 'chk');
      const [v, f] = await Promise.all([
        reasonOrCode(authority.verify({ receipt, merchant: 'm.example', checkoutId: 'chk', termsSha256: termsHash(r.t) })),
        reasonOrCode(later(round, () => authority.report(r.id, { kind: 'failed' }))),
      ]);
      assert.ok(['ok', 'receipt_withdrawn', 'not_held'].includes(v) && f === 'ok', `verify ${v}, release ${f}`);
    }
    const r = await heldFor();
    await authority.verify({ receipt: await authority.issueReceipt(r.id, 'm.example', 'chk'), merchant: 'm.example', checkoutId: 'chk', termsSha256: termsHash(r.t) });
    await db.pool.query(`update reservations set expires_at = now() - interval '1 second' where id = $1`, [r.id]);
    await authority.expire();
    assert.equal(await state(r.id), 'held');
  });

  it('expiry workers and revocations spanning several budgets do not deadlock', async () => {
    const A = await seed(db.pool, { limitMinor: 1_000_000, agents: 2 });
    const B = await seed(db.pool, { limitMinor: 1_000_000, agents: 0 });
    // A second budget of the same organisation: agents may spend only their own organisation's budgets.
    await db.pool.query('update budgets set organisation = (select organisation from budgets where id = $1) where id = $2', [A.budgetId, B.budgetId]);
    // Expiry order A,B,A,B,B,A,B,A,... so that workers taking consecutive batches lock budgets in opposite orders.
    for (let i = 0; i < 64; i++) {
      const onA = [0, 2, 5, 7].includes(i % 8);
      const r = await authority.reserve({ agentId: A.agentIds[i % 2]!, budgetId: onA ? A.budgetId : B.budgetId, idempotencyKey: `x${i}`, merchant: 'm.example', terms: terms(1_000, `X${i}`) });
      await db.pool.query(`update reservations set expires_at = now() - make_interval(secs => $2) where id = $1`, [r.id, 1_000 - i]);
    }
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => reasonOrCode(authority.expire(4).then(() => undefined))));
    assert.ok(outcomes.every((o) => o === 'ok'), outcomes.join(','));
    // Two agents holding on both budgets, created in opposite orders, revoked together while workers keep expiring.
    for (let i = 0; i < 20; i++) {
      const onA = i % 2 === 0 ? i % 4 === 0 : i % 4 === 3;
      await authority.reserve({ agentId: A.agentIds[i % 2]!, budgetId: onA ? A.budgetId : B.budgetId, idempotencyKey: `y${i}`, merchant: 'm.example', terms: terms(1_000, `Y${i}`) });
    }
    const all = await Promise.all([
      ...A.agentIds.map((id) => reasonOrCode(authority.revokeAgent(id).then(() => undefined))),
      ...Array.from({ length: 4 }, () => reasonOrCode(authority.expire(4).then(() => undefined))),
    ]);
    assert.ok(all.every((o) => o === 'ok'), all.join(','));
    assert.equal((await budget(db.pool, A.budgetId)).held + (await budget(db.pool, B.budgetId)).held, 0);
  });
});
