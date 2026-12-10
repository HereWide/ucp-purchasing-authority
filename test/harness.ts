import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { Authority, createSigner, type Terms } from '../src/authority.ts';

/** PostgreSQL binaries from the @embedded-postgres/<platform> package (a devDependency of embedded-postgres). */
function pgBinary(name: 'initdb' | 'pg_ctl'): string {
  const platform = ({ 'win32-x64': 'windows-x64', 'linux-x64': 'linux-x64', 'linux-arm64': 'linux-arm64', 'darwin-arm64': 'darwin-arm64', 'darwin-x64': 'darwin-x64' } as Record<string, string>)[`${process.platform}-${process.arch}`];
  if (!platform) throw new Error('No bundled PostgreSQL for this platform: set DATABASE_URL to an empty PostgreSQL 15+ database instead.');
  let dir = dirname(createRequire(import.meta.url).resolve(`@embedded-postgres/${platform}`));
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  for (let i = 0; i < 4; i++) {
    const file = join(dir, 'native', 'bin', exe);
    if (existsSync(file)) return file;
    dir = dirname(dir);
  }
  throw new Error(`${exe} not found`);
}

/**
 * A throwaway PostgreSQL for the tests: no Docker, no shared state. Set DATABASE_URL to use an existing EMPTY database instead
 * (the schema is created in a fresh schema named per run, and dropped afterwards).
 */
export async function startDatabase(): Promise<{ pool: pg.Pool; stop: () => Promise<void> }> {
  const max = Number(process.env.POOL_SIZE ?? 20);
  const schemaSql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  if (process.env.DATABASE_URL) {
    const schema = `upa_${process.pid}_${Date.now()}`;
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max, options: `-c search_path=${schema}` });
    await pool.query(`create schema ${schema}`);
    await pool.query(schemaSql);
    return { pool, stop: async () => { await pool.query(`drop schema ${schema} cascade`); await pool.end(); } };
  }
  const dir = mkdtempSync(join(tmpdir(), 'upa-'));
  const data = join(dir, 'data');
  const port = 15400 + Math.floor(Math.random() * 400);
  const init = spawnSync(pgBinary('initdb'), ['-D', data, '-U', 'upa', '-A', 'trust', '-E', 'UTF8', '--locale=C'], { stdio: 'ignore', windowsHide: true });
  if (init.status !== 0) throw new Error(`initdb failed (${init.status})`);
  const start = spawnSync(pgBinary('pg_ctl'), ['-D', data, '-o', `-p ${port} -c listen_addresses=127.0.0.1 -c max_connections=150`, '-l', join(dir, 'pg.log'), '-w', '-t', '60', 'start'], { stdio: 'ignore', windowsHide: true });
  if (start.status !== 0) throw new Error(`pg_ctl start failed (${start.status}); see ${join(dir, 'pg.log')}`);
  const pool = new pg.Pool({ host: '127.0.0.1', port, user: 'upa', database: 'postgres', max });
  await pool.query(schemaSql);
  return {
    pool,
    stop: async () => {
      await pool.end();
      spawnSync(pgBinary('pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore', windowsHide: true });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function makeAuthority(pool: pg.Pool): Promise<Authority> {
  return new Authority(pool, await createSigner());
}

let seq = 0;
export async function seed(pool: pg.Pool, opts: { limitMinor: number; agents: number; currency?: string }): Promise<{ budgetId: string; agentIds: string[] }> {
  const n = ++seq;
  const budgetId = `bud_${n}`;
  await pool.query('insert into budgets (id, organisation, currency, limit_minor) values ($1, $2, $3, $4)', [budgetId, `org_${n}`, opts.currency ?? 'GBP', opts.limitMinor]);
  const agentIds: string[] = [];
  for (let i = 0; i < opts.agents; i++) {
    const id = `agt_${n}_${i}`;
    await pool.query('insert into agents (id, organisation) values ($1, $2)', [id, `org_${n}`]);
    agentIds.push(id);
  }
  return { budgetId, agentIds };
}

export const terms = (amountMinor: number, sku = 'LED-WALL-3x2'): Terms => ({
  currency: 'GBP',
  amountMinor,
  lineItems: [{ sku, description: 'Sandbox item', quantity: 1, unitAmountMinor: amountMinor, totalMinor: amountMinor }],
});

export async function budget(pool: pg.Pool, id: string): Promise<{ held: number; committed: number; limit: number }> {
  const r = await pool.query<{ held: string; committed: string; lim: string }>('select held_minor::text as held, committed_minor::text as committed, limit_minor::text as lim from budgets where id = $1', [id]);
  return { held: Number(r.rows[0]!.held), committed: Number(r.rows[0]!.committed), limit: Number(r.rows[0]!.lim) };
}

export function percentile(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}
