/**
 * Reference implementation: concurrency-safe organisational purchasing authority.
 *
 *   reserve      atomically hold an amount against a shared budget (row lock + CHECK constraint)
 *   amendTerms   change the material terms: new version, receipts withdrawn, budget re-checked
 *   issueReceipt short-lived signed authority receipt bound to merchant, checkout terms, amount and reservation
 *   verify       merchant-side: signature, audience, expiry, terms hash, then a LIVE single-use check
 *   commit       record the actual amount committed; any remainder is released
 *   release      give the hold back
 *   expire       worker: release holds past their expiry (safe with many workers: SKIP LOCKED)
 *   revokeAgent  fail closed: withdraw receipts, release holds; holds a merchant already verified become `uncertain`
 *   reconcile    a person resolves an `uncertain` hold to committed or released. Never retried automatically.
 *
 * Deliberately small. It shows the protocol behaviour; it is not a product.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { SignJWT, exportJWK, generateKeyPair, importJWK, jwtVerify, decodeProtectedHeader, type JWK } from 'jose';
import { termsHash } from './canonical.ts';

export type Terms = {
  currency: string;
  amountMinor: number;
  lineItems: { sku: string; description?: string; quantity: number; unitAmountMinor: number; totalMinor: number }[];
  delivery?: { method: string; country?: string; amountMinor: number };
  tax?: { amountMinor: number; included: boolean };
};

export class AuthorityError extends Error {
  readonly reason: string;
  readonly status: number;
  constructor(reason: string, status: number, message?: string) {
    super(message ?? reason);
    this.reason = reason;
    this.status = status;
  }
}

export const RECEIPT_TYPE = 'purchasing-authority+jwt';
const RECEIPT_SECONDS = 300;

export interface Signer { kid: string; privateKey: CryptoKey; publicJwk: JWK }

export async function createSigner(): Promise<Signer> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: false });
  const publicJwk = { ...(await exportJWK(publicKey)), alg: 'EdDSA', use: 'sig' };
  const kid = termsHash({ crv: publicJwk.crv ?? '', kty: publicJwk.kty ?? '', x: publicJwk.x ?? '' }).slice(0, 16);
  return { kid, privateKey, publicJwk: { ...publicJwk, kid } };
}

export class Authority {
  readonly pool: pg.Pool;
  readonly signer: Signer;
  readonly issuer: string;
  /** Pairwise identifiers: the same agent looks different to every supplier, so suppliers cannot correlate it. */
  private readonly pairwiseKey = randomBytes(32);
  constructor(pool: pg.Pool, signer: Signer, issuer = 'https://authority.example') {
    this.pool = pool;
    this.signer = signer;
    this.issuer = issuer;
  }

  pairwise(id: string, audience: string): string {
    return createHmac('sha256', this.pairwiseKey).update(`${audience}\n${id}`).digest('base64url').slice(0, 32);
  }

  jwks(): { keys: JWK[] } {
    return { keys: [this.signer.publicJwk] };
  }

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      const r = await fn(c);
      await c.query('commit');
      return r;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  private static event(c: pg.PoolClient, kind: string, reservationId: string | null, agentId: string | null, detail: object = {}) {
    return c.query('insert into events (kind, reservation_id, agent_id, detail) values ($1, $2, $3, $4)', [kind, reservationId, agentId, detail]);
  }

  /** Hold `terms.amountMinor` against the budget for this agent, or refuse. Idempotent per (agent, key). */
  async reserve(input: { agentId: string; budgetId: string; idempotencyKey: string; merchant: string; terms: Terms; ttlSeconds?: number }): Promise<{ id: string; replayed: boolean }> {
    const { agentId, budgetId, idempotencyKey, merchant, terms } = input;
    if (!Number.isSafeInteger(terms.amountMinor) || terms.amountMinor <= 0) throw new AuthorityError('invalid_amount', 422);
    const hash = termsHash(terms);
    const fingerprint = termsHash({ budgetId, merchant, terms: hash });
    return this.tx(async (c) => {
      // Share lock: a concurrent revocation (exclusive lock) either waits for this reservation or is seen by it.
      const agent = await c.query<{ status: string; organisation: string }>('select status, organisation from agents where id = $1 for share', [agentId]);
      if (agent.rowCount === 0) throw new AuthorityError('unknown_agent', 404);
      if (agent.rows[0]!.status !== 'active') throw new AuthorityError('agent_revoked', 403);

      // Serialise concurrent requests with the same (requester, key), so a duplicate waits for the first and then sees it,
      // instead of being refused for lack of budget or failing on the unique constraint.
      await c.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`${agentId}\n${idempotencyKey}`]);
      const prior = await c.query<{ id: string; fingerprint: string }>('select id, fingerprint from reservations where agent_id = $1 and idempotency_key = $2', [agentId, idempotencyKey]);
      if (prior.rowCount) {
        if (prior.rows[0]!.fingerprint !== fingerprint) throw new AuthorityError('idempotency_conflict', 409);
        return { id: prior.rows[0]!.id, replayed: true };
      }

      // The budget row lock serialises reservations against ONE budget; reservations against different budgets run in parallel.
      const b = await c.query<{ organisation: string; currency: string; available: string }>(
        'select organisation, currency, (limit_minor - held_minor - committed_minor)::text as available from budgets where id = $1 for update', [budgetId]);
      // An agent may only spend its own organisation's budgets. Another organisation's budget is refused exactly like one that
      // does not exist, so the answer does not reveal that it exists.
      if (b.rowCount === 0 || b.rows[0]!.organisation !== agent.rows[0]!.organisation) throw new AuthorityError('unknown_budget', 404);
      if (b.rows[0]!.currency !== terms.currency) throw new AuthorityError('currency_not_allowed', 422);
      if (BigInt(b.rows[0]!.available) < BigInt(terms.amountMinor)) {
        await Authority.event(c, 'refused', null, agentId, { reason: 'budget_exhausted', amountMinor: terms.amountMinor });
        throw new AuthorityError('budget_exhausted', 409);
      }
      const id = `rsv_${randomUUID()}`;
      await c.query('update budgets set held_minor = held_minor + $2 where id = $1', [budgetId, terms.amountMinor]);
      await c.query(
        `insert into reservations (id, budget_id, agent_id, idempotency_key, fingerprint, merchant, currency, amount_minor, terms_sha256, state, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'held', now() + make_interval(secs => $10))`,
        [id, budgetId, agentId, idempotencyKey, fingerprint, merchant, terms.currency, terms.amountMinor, hash, input.ttlSeconds ?? 900]);
      await Authority.event(c, 'reserved', id, agentId, { amountMinor: terms.amountMinor });
      return { id, replayed: false };
    });
  }

  /** A material change: new terms version, every outstanding receipt withdrawn, budget re-checked for the difference. */
  async amendTerms(reservationId: string, terms: Terms): Promise<{ termsVersion: number }> {
    if (!Number.isSafeInteger(terms.amountMinor) || terms.amountMinor <= 0) throw new AuthorityError('invalid_amount', 422);
    return this.tx(async (c) => {
      const r = await c.query<{ budget_id: string; amount_minor: string; state: string; currency: string; agent_id: string; verified: boolean }>(
        'select budget_id, amount_minor::text, state, currency, agent_id, verified_at is not null as verified from reservations where id = $1 for update', [reservationId]);
      if (r.rowCount === 0) throw new AuthorityError('unknown_reservation', 404);
      const row = r.rows[0]!;
      // Once a supplier has verified the hold it may already have committed on those terms: report the outcome instead.
      if (row.state !== 'held' || row.verified) throw new AuthorityError('not_held', 409);
      if (terms.currency !== row.currency) throw new AuthorityError('currency_not_allowed', 422);
      const delta = BigInt(terms.amountMinor) - BigInt(row.amount_minor);
      await c.query('select 1 from budgets where id = $1 for update', [row.budget_id]);
      try {
        await c.query('update budgets set held_minor = held_minor + $2 where id = $1', [row.budget_id, delta.toString()]);
      } catch (e) {
        if ((e as { code?: string }).code === '23514') throw new AuthorityError('budget_exhausted', 409);
        throw e;
      }
      const v = await c.query<{ terms_version: number }>(
        'update reservations set amount_minor = $2, terms_sha256 = $3, terms_version = terms_version + 1 where id = $1 returning terms_version',
        [reservationId, terms.amountMinor, termsHash(terms)]);
      await c.query('update receipts set withdrawn_at = now() where reservation_id = $1 and consumed_at is null and withdrawn_at is null', [reservationId]);
      await Authority.event(c, 'terms_changed', reservationId, row.agent_id, { amountMinor: terms.amountMinor });
      return { termsVersion: v.rows[0]!.terms_version };
    });
  }

  /** A five-minute receipt for a held reservation. Discloses no budget, policy or employee data. */
  async issueReceipt(reservationId: string, audience: string, checkoutId: string): Promise<string> {
    return this.tx(async (c) => {
      const r = await c.query<{ state: string; merchant: string; currency: string; amount_minor: string; terms_sha256: string; terms_version: number; agent_id: string; secs: number }>(
        `select state, merchant, currency, amount_minor::text, terms_sha256, terms_version, agent_id,
                floor(extract(epoch from (expires_at - now())))::int as secs from reservations where id = $1 for share`, [reservationId]);
      if (r.rowCount === 0) throw new AuthorityError('unknown_reservation', 404);
      const row = r.rows[0]!;
      if (row.state !== 'held' || row.secs <= 0) throw new AuthorityError('not_held', 409);
      if (row.merchant !== audience) throw new AuthorityError('wrong_audience', 409);
      const jti = randomUUID();
      const lifetime = Math.min(RECEIPT_SECONDS, row.secs);
      await c.query(`insert into receipts (jti, reservation_id, audience, terms_version, expires_at) values ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
        [jti, reservationId, audience, row.terms_version, lifetime]);
      await Authority.event(c, 'receipt_issued', reservationId, row.agent_id);
      return new SignJWT({
        checkout_id: checkoutId, terms_sha256: row.terms_sha256, currency: row.currency,
        amount_minor: Number(row.amount_minor), reservation_id: reservationId,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid: this.signer.kid, typ: RECEIPT_TYPE })
        .setIssuer(this.issuer).setAudience(audience).setSubject(this.pairwise(row.agent_id, audience))
        .setIssuedAt().setExpirationTime(`${lifetime}s`).setJti(jti)
        .sign(this.signer.privateKey);
    });
  }

  /**
   * What a merchant runs immediately before an irreversible step. Offline signature checks come first; then ONE transaction
   * re-checks everything live and consumes the receipt. A valid signature alone is never enough.
   */
  async verify(input: { receipt: string; merchant: string; checkoutId: string; termsSha256: string; jwks?: { keys: JWK[] } }): Promise<{ reservationId: string; amountMinor: number; currency: string }> {
    let payload: Record<string, unknown>;
    try {
      const header = decodeProtectedHeader(input.receipt);
      if (header.alg !== 'EdDSA' || header.typ !== RECEIPT_TYPE) throw new AuthorityError('invalid_signature', 403);
      const jwk = (input.jwks ?? this.jwks()).keys.find((k) => k.kid === header.kid);
      if (!jwk) throw new AuthorityError('invalid_signature', 403);
      const key = await importJWK(jwk, 'EdDSA');
      ({ payload } = await jwtVerify(input.receipt, key, { issuer: this.issuer, audience: input.merchant, algorithms: ['EdDSA'], typ: RECEIPT_TYPE, clockTolerance: 5 }));
    } catch (e) {
      if (e instanceof AuthorityError) throw e;
      const code = (e as { code?: string }).code;
      if (code === 'ERR_JWT_EXPIRED') throw new AuthorityError('receipt_expired', 410);
      if (code === 'ERR_JWT_CLAIM_VALIDATION_FAILED' && (e as { claim?: string }).claim === 'aud') throw new AuthorityError('wrong_audience', 403);
      throw new AuthorityError('invalid_signature', 403);
    }
    if (payload.terms_sha256 !== input.termsSha256) throw new AuthorityError('terms_mismatch', 409);
    // Bound to one checkout: the same terms at another checkout of the same supplier are a different commitment.
    if (payload.checkout_id !== input.checkoutId) throw new AuthorityError('terms_mismatch', 409);
    const jti = String(payload.jti);
    return this.tx(async (c) => {
      // Lock order everywhere: requester, then reservation, then budget, then receipts. Find the rows first without locks
      // (reservation and requester of a receipt never change), then lock in that order, then re-read what matters.
      const owner = await c.query<{ reservation_id: string; agent_id: string }>(
        'select rc.reservation_id, r.agent_id from receipts rc join reservations r on r.id = rc.reservation_id where rc.jti = $1', [jti]);
      if (owner.rowCount === 0) throw new AuthorityError('invalid_signature', 403);
      const { reservation_id: reservationId, agent_id: agentId } = owner.rows[0]!;
      const agent = await c.query<{ status: string }>('select status from agents where id = $1 for share', [agentId]);
      const r = await c.query<{ state: string; terms_sha256: string; terms_version: number; amount_minor: string; currency: string; live: boolean; verified: boolean }>(
        `select r.state, r.terms_sha256, r.terms_version, r.amount_minor::text, r.currency, r.expires_at > now() as live, r.verified_at is not null as verified
           from reservations r where r.id = $1 for update`, [reservationId]);
      const rc = await c.query<{ audience: string; terms_version: number; consumed: boolean; withdrawn: boolean; expired: boolean }>(
        `select audience, terms_version, consumed_at is not null as consumed, withdrawn_at is not null as withdrawn,
                expires_at < now() - interval '5 seconds' as expired from receipts where jti = $1 for update`, [jti]);
      const receipt = rc.rows[0]!;
      if (receipt.consumed) throw new AuthorityError('replayed', 410);
      if (receipt.withdrawn) throw new AuthorityError('receipt_withdrawn', 410);
      if (receipt.expired) throw new AuthorityError('receipt_expired', 410);
      if (receipt.audience !== input.merchant) throw new AuthorityError('wrong_audience', 403);
      const res = r.rows[0]!;
      if (agent.rows[0]?.status !== 'active') throw new AuthorityError('agent_revoked', 403);
      if (res.state !== 'held' || !res.live) throw new AuthorityError('not_held', 409);
      // One reservation authorises one commitment: once a supplier has verified it, no other receipt for it verifies.
      if (res.verified) throw new AuthorityError('replayed', 410);
      if (res.terms_version !== receipt.terms_version || res.terms_sha256 !== input.termsSha256) throw new AuthorityError('terms_mismatch', 409);
      await c.query('update receipts set consumed_at = now() where jti = $1', [jti]);
      await c.query('update reservations set verified_at = now() where id = $1', [reservationId]);
      await Authority.event(c, 'verified', reservationId, agentId, { merchant: input.merchant });
      return { reservationId, amountMinor: Number(res.amount_minor), currency: res.currency };
    });
  }

  /**
   * The agent reports the outcome. `uncertain` when it cannot know (a timeout after the merchant was asked to commit).
   * An uncertain hold cannot be settled here: releasing it would let the agent try again. Only `reconcile` settles it.
   */
  async report(reservationId: string, outcome: { kind: 'committed'; amountMinor: number } | { kind: 'failed' } | { kind: 'uncertain' }): Promise<string> {
    return this.settle(reservationId, outcome, false);
  }

  private async settle(reservationId: string, outcome: { kind: 'committed'; amountMinor: number } | { kind: 'failed' } | { kind: 'uncertain' }, reconciling: boolean): Promise<string> {
    return this.tx(async (c) => {
      const r = await c.query<{ state: string; budget_id: string; amount_minor: string; agent_id: string; committed_minor: string | null }>(
        'select state, budget_id, amount_minor::text, agent_id, committed_minor::text from reservations where id = $1 for update', [reservationId]);
      if (r.rowCount === 0) throw new AuthorityError('unknown_reservation', 404);
      const row = r.rows[0]!;
      if (reconciling && row.state !== 'uncertain') throw new AuthorityError('not_uncertain', 409);
      const settleable = reconciling ? 'uncertain' : 'held';
      if (outcome.kind === 'committed') {
        if (row.state === 'committed') {
          if (row.committed_minor === String(outcome.amountMinor)) return 'committed'; // idempotent repeat
          throw new AuthorityError('already_committed', 409);
        }
        if (row.state !== settleable) throw new AuthorityError('not_held', 409);
        if (!Number.isSafeInteger(outcome.amountMinor) || outcome.amountMinor <= 0 || BigInt(outcome.amountMinor) > BigInt(row.amount_minor)) throw new AuthorityError('amount_exceeds_authority', 409);
        await c.query('select 1 from budgets where id = $1 for update', [row.budget_id]);
        await c.query('update budgets set held_minor = held_minor - $2, committed_minor = committed_minor + $3 where id = $1', [row.budget_id, row.amount_minor, outcome.amountMinor]);
        await c.query(`update reservations set state = 'committed', committed_minor = $2 where id = $1`, [reservationId, outcome.amountMinor]);
        await Authority.event(c, 'committed', reservationId, row.agent_id, { amountMinor: outcome.amountMinor });
        return 'committed';
      }
      if (outcome.kind === 'uncertain') {
        if (row.state !== 'held') throw new AuthorityError('not_held', 409);
        await c.query(`update reservations set state = 'uncertain' where id = $1`, [reservationId]);
        await Authority.event(c, 'uncertain', reservationId, row.agent_id);
        return 'uncertain';
      }
      if (row.state !== settleable) throw new AuthorityError('not_held', 409);
      await this.releaseHeld(c, reservationId, row.budget_id, row.amount_minor, 'released');
      await Authority.event(c, 'released', reservationId, row.agent_id);
      return 'released';
    });
  }

  /** Several budgets in one transaction are always locked in id order, so two such transactions cannot deadlock. */
  private static async lockBudgets(c: pg.PoolClient, ids: string[]) {
    if (ids.length > 0) await c.query('select 1 from budgets where id = any($1::text[]) order by id for update', [[...new Set(ids)]]);
  }

  private async releaseHeld(c: pg.PoolClient, reservationId: string, budgetId: string, amount: string, to: 'released' | 'expired') {
    await c.query('select 1 from budgets where id = $1 for update', [budgetId]);
    await c.query('update budgets set held_minor = held_minor - $2 where id = $1', [budgetId, amount]);
    await c.query('update reservations set state = $2 where id = $1', [reservationId, to]);
    await c.query('update receipts set withdrawn_at = now() where reservation_id = $1 and consumed_at is null and withdrawn_at is null', [reservationId]);
  }

  /** Worker step. Many workers may run it at once: SKIP LOCKED means each hold expires exactly once. */
  async expire(limit = 500): Promise<number> {
    return this.tx(async (c) => {
      const due = await c.query<{ id: string; budget_id: string; amount_minor: string; agent_id: string }>(
        `select id, budget_id, amount_minor::text, agent_id from reservations
          where state = 'held' and expires_at <= now() and verified_at is null
          order by expires_at limit $1 for update skip locked`, [limit]);
      await Authority.lockBudgets(c, due.rows.map((r) => r.budget_id));
      for (const r of due.rows) {
        await this.releaseHeld(c, r.id, r.budget_id, r.amount_minor, 'expired');
        await Authority.event(c, 'expired', r.id, r.agent_id);
      }
      return due.rowCount ?? 0;
    });
  }

  /** Fail closed. Holds a merchant has already verified may have been committed, so they become `uncertain`, not released. */
  async revokeAgent(agentId: string): Promise<{ released: number; uncertain: number }> {
    return this.tx(async (c) => {
      await c.query(`update agents set status = 'revoked' where id = $1`, [agentId]); // exclusive row lock
      const held = await c.query<{ id: string; budget_id: string; amount_minor: string; verified: boolean }>(
        `select id, budget_id, amount_minor::text, verified_at is not null as verified from reservations where agent_id = $1 and state = 'held' order by id for update`, [agentId]);
      await Authority.lockBudgets(c, held.rows.filter((r) => !r.verified).map((r) => r.budget_id));
      let released = 0;
      let uncertain = 0;
      for (const r of held.rows) {
        if (r.verified) {
          await c.query(`update reservations set state = 'uncertain' where id = $1`, [r.id]);
          uncertain++;
        } else {
          await this.releaseHeld(c, r.id, r.budget_id, r.amount_minor, 'released');
          released++;
        }
      }
      await c.query(`update receipts set withdrawn_at = now() where consumed_at is null and withdrawn_at is null
                       and reservation_id in (select id from reservations where agent_id = $1)`, [agentId]);
      await Authority.event(c, 'agent_revoked', null, agentId, { released, uncertain });
      return { released, uncertain };
    });
  }

  /** A person, with evidence from the merchant, resolves an uncertain hold. Never an automatic retry. */
  async reconcile(reservationId: string, outcome: { kind: 'committed'; amountMinor: number } | { kind: 'released' }): Promise<string> {
    return this.settle(reservationId, outcome.kind === 'committed' ? outcome : { kind: 'failed' }, true);
  }
}
