/**
 * Stands in for `src/node/sqlite.ts` when the host's tests run on Postgres (`postgres-catalog.test.ts`): `openSqlite(path)`
 * answers a driver over a database of its own. That is Postgres compiled to WebAssembly in this process (PGlite), with the
 * host's own translation of SQL and values; or, when `OA_TEST_DATABASE_URL` names a server where databases may be made,
 * the host's own driver over a real one.
 *
 * `db.exec` (the tests' SQLite pragmas) does nothing.
 */

import { randomBytes } from 'node:crypto';
import { after } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import type { SqlDriver, SqlResult, SqlStatement, SqlValue } from '../src/core/types.ts';
import { parseDatabaseEnv } from '../src/node/database-env.ts';
import { BOOLEAN_TYPE, BYTES_TYPE, fromPostgres, NUMBER_TYPES, postgresSql, toPostgres } from '../src/node/postgres-sql.ts';

export interface SqliteDriver extends SqlDriver {
  readonly db: { exec(sql: string): void };
  close(): void;
}

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

/** An empty database on the server at `url`, dropped after the file's tests. */
export async function realDatabase(url: string): Promise<string> {
  const name = `oa_test_${randomBytes(8).toString('hex')}`;
  const admin = async (sql: string): Promise<void> => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query(sql).finally(() => client.end());
  };
  await admin(`CREATE DATABASE ${name}`);
  cleanups.push(() => admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
  const own = new URL(url);
  own.pathname = `/${name}`;
  return own.href;
}

/** One PGlite holds a database for each path: a schema each, chosen before every statement. */
let shared: Promise<PGlite> | null = null;
let schemas = 0;
/** One statement or transaction at a time (PGlite's own lock is taken by each of its calls, so it cannot hold several). */
let queue: Promise<unknown> = Promise.resolve();
const parsers = Object.fromEntries([...NUMBER_TYPES, BOOLEAN_TYPE, 114, 3802].map((type) => [type, (text: string) => fromPostgres(type, text)]));

async function inProcess(): Promise<SqlDriver> {
  if (!shared) {
    shared = PGlite.create({ parsers });
    cleanups.push(async () => (await shared)?.close());
  }
  const db = await shared;
  const schema = `s${schemas++}`;
  await db.exec(`CREATE SCHEMA ${schema}`);
  const run = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(async () => {
      await db.exec(`SET search_path = ${schema}`);
      return work();
    });
    queue = next.catch(() => undefined);
    return next;
  };
  const query = <T>(sql: string, params?: SqlValue[]) => run(() => db.query<T>(postgresSql(sql), toPostgres(params)));
  return {
    all: async <T>(sql: string, params?: SqlValue[]) => (await query<T>(sql, params)).rows,
    get: async <T>(sql: string, params?: SqlValue[]) => (await query<T>(sql, params)).rows[0],
    run: async (sql, params) => ({ changes: (await query(sql, params)).affectedRows ?? 0 }),
    batch: (statements: SqlStatement[]) =>
      run(async () => {
        await db.exec('BEGIN');
        try {
          const results: SqlResult[] = [];
          for (const { sql, params } of statements) {
            const result = await db.query<SqlResult['rows'][number]>(postgresSql(sql), toPostgres(params));
            // PGlite counts no rows for `INSERT … RETURNING`'s own answer: what came back is what was written.
            results.push({ changes: result.affectedRows || result.rows.length, rows: result.rows });
          }
          await db.exec('COMMIT');
          return results;
        } catch (error) {
          await db.exec('ROLLBACK');
          throw error;
        }
      }),
  };
}

/** Matches `openPostgres` type parsing so every catalog test exercises the same value decoding on real Postgres. */
const pgTypes: pg.CustomTypesConfig = {
  getTypeParser: ((type: number) => (type === BYTES_TYPE ? pg.types.getTypeParser(type, 'text') : (text: string) => fromPostgres(type, text))) as pg.CustomTypesConfig['getTypeParser'],
};

/**
 * One real Postgres connection per test file process, isolating each logical catalog in its own schema instead of
 * creating a full database and connection pool per test. Keeps connection count bounded to 1 per worker (preventing
 * `too many clients already`) and avoids hundreds of slow CREATE/DROP DATABASE round trips.
 */
interface SharedServer {
  client: pg.Client;
  prefix: string;
  schemas: string[];
  activeSchema: string | null;
  queue: Promise<unknown>;
}
let sharedServer: Promise<SharedServer> | null = null;
let serverSchemas = 0;

function connectSharedServer(url: string): Promise<SharedServer> {
  if (!sharedServer) {
    const settings = parseDatabaseEnv({ OA_DATABASE_URL: url })!;
    sharedServer = (async () => {
      const client = new pg.Client({
        host: settings.host,
        port: settings.port,
        database: settings.database,
        user: settings.user,
        password: settings.password,
        ssl: settings.tls,
        application_name: 'open-artifacts-test-shim',
        types: pgTypes,
      });
      await client.connect();
      const state: SharedServer = {
        client,
        prefix: `oa_${randomBytes(6).toString('hex')}`,
        schemas: [],
        activeSchema: null,
        queue: Promise.resolve(),
      };
      cleanups.push(async () => {
        try {
          if (state.schemas.length > 0) {
            await state.queue;
            await client.query(`DROP SCHEMA IF EXISTS ${state.schemas.join(', ')} CASCADE`);
          }
        } finally {
          await client.end().catch(() => undefined);
        }
      });
      return state;
    })();
  }
  return sharedServer;
}

async function onRealServer(url: string): Promise<SqlDriver> {
  const state = await connectSharedServer(url);
  const schema = `${state.prefix}_${serverSchemas++}`;
  const run = <T>(work: (client: pg.Client) => Promise<T>): Promise<T> => {
    const next = state.queue.then(async () => {
      if (state.activeSchema !== schema) {
        await state.client.query(`SET search_path = ${schema}`);
        state.activeSchema = schema;
      }
      return work(state.client);
    });
    state.queue = next.catch(() => undefined);
    return next;
  };
  await new Promise<void>((resolve, reject) => {
    const next = state.queue.then(async () => {
      await state.client.query(`CREATE SCHEMA ${schema}`);
      state.schemas.push(schema);
    });
    state.queue = next.catch(() => undefined);
    next.then(resolve, reject);
  });
  const query = (sql: string, params?: SqlValue[]) => run((client) => client.query(postgresSql(sql), toPostgres(params)));
  return {
    all: async <T>(sql: string, params?: SqlValue[]) => (await query(sql, params)).rows as T[],
    get: async <T>(sql: string, params?: SqlValue[]) => (await query(sql, params)).rows[0] as T | undefined,
    run: async (sql, params) => ({ changes: (await query(sql, params)).rowCount ?? 0 }),
    batch: (statements: SqlStatement[]) =>
      statements.length === 0
        ? Promise.resolve([])
        : run(async (client) => {
            await client.query('BEGIN');
            try {
              const results: SqlResult[] = [];
              for (const { sql, params } of statements) {
                const result = await client.query(postgresSql(sql), toPostgres(params));
                results.push({ changes: result.rowCount ?? 0, rows: result.rows as SqlResult['rows'] });
              }
              await client.query('COMMIT');
              return results;
            } catch (error) {
              await client.query('ROLLBACK').catch(() => undefined);
              throw error;
            }
          }),
  };
}

const opened = new Map<string, Promise<SqlDriver>>();

/** The database of `path`, made on first use (the seam is asynchronous, `openSqlite` is not); `:memory:` is a new one each time. */
export function openSqlite(path: string): SqliteDriver {
  const server = process.env.OA_TEST_DATABASE_URL;
  const kept = path !== ':memory:';
  const made = (kept ? opened.get(path) : undefined) ?? (server ? onRealServer(server) : inProcess());
  if (kept) opened.set(path, made);
  return {
    db: { exec: () => undefined },
    all: async <T>(sql: string, params?: SqlValue[]) => (await made).all<T>(sql, params),
    get: async <T>(sql: string, params?: SqlValue[]) => (await made).get<T>(sql, params),
    run: async (sql, params) => (await made).run(sql, params),
    batch: async (statements) => (await made).batch(statements),
    close: () => undefined, // The file's tests share one connection/PGlite, closed and dropped in after().
  };
}
