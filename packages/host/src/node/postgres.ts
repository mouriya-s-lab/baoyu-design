/**
 * The catalog on Postgres (`OA_DATABASE_URL`), and the right to be the site's one active host.
 *
 * **One writer.** Every write goes over one connection, one statement or transaction at a time (as SQLite does it);
 * reads that write nothing go over a small pool. The active host holds an advisory lock on that same connection
 * ({@link PostgresDriver.acquire}), so losing the lock and losing the ability to write are one event: when the
 * connection ends, Postgres lets the lock go and no write of this process can land any more. A new host waits for the
 * lock while the old one finishes.
 *
 * **Losing it.** The connection is asked every {@link PING_MS} whether it still holds the lock. No answer for
 * {@link LOST_MS} counts as lost, which is sooner than Postgres gives up on a silent client ({@link KEEPALIVE}), so the
 * old host has stopped before another can start. The host does not come back from it: it stops, and is started again.
 *
 * An advisory lock belongs to a session, so the address must be the database's own: a pooler that hands each
 * transaction to another session (PgBouncer in transaction mode, port 6432 on Azure) loses it. The check above notices.
 *
 * Loaded only when it is used (`openCatalog`).
 */

import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { ConfigError } from '../core/config.ts';
import type { SqlDriver, SqlResult, SqlStatement, SqlValue } from '../core/types.ts';
import { AZURE_POSTGRES, azureTokens, type AzureTokens } from './azure-identity.ts';
import { describeDatabase, type PostgresSettings } from './database-env.ts';
import type { SiteLease } from './lease.ts';
import { BYTES_TYPE, fromPostgres, postgresSql, readsOnly, toPostgres } from './postgres-sql.ts';

/** The advisory locks (two 32-bit keys): `OA` in ASCII, then what it is for. A database holds one site. */
const LOCK_SPACE = 0x4f41;
const ACTIVE_HOST = 1;
const MIGRATING = 2;

/** How often a waiting host tries the lock, and the active one checks it, ms. */
const POLL_MS = 500;
const PING_MS = 5_000;
/** The active host takes itself for replaced after this long without an answer on the connection that holds the lock, ms. */
const LOST_MS = 15_000;
/** Postgres drops a client that went silent (and its lock) after 15 + 3 × 5 seconds: later than {@link LOST_MS}. */
const KEEPALIVE = 'SET tcp_keepalives_idle = 15; SET tcp_keepalives_interval = 5; SET tcp_keepalives_count = 3';
const READERS = 8;
const CONNECT_MS = 10_000;
const READ_MS = 30_000;

/** What waiting again does not change: the settings are wrong. */
const WRONG_SETTINGS = new Set([
  '28P01', // wrong password
  '28000', // this user may not sign in
  '3D000', // no such database
  '42501', // no right to connect
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const types: pg.CustomTypesConfig = {
  getTypeParser: ((type: number) => (type === BYTES_TYPE ? pg.types.getTypeParser(type, 'text') : (text: string) => fromPostgres(type, text))) as pg.CustomTypesConfig['getTypeParser'],
};

export interface AcquireOptions {
  /** Ends the wait (the process is asked to stop). */
  signal?: AbortSignal;
  /** The database answered; another host holds the lock. Called each time it is tried. */
  onWaiting?: () => void;
  /** Called once when this process stops being the active host, unless it let go itself. */
  onLost?: (error: Error) => void;
}

export interface PostgresDriver extends SqlDriver {
  /** Waits until this process is the site's one active host. Tries again while the database does not answer. */
  acquire(options?: AcquireOptions): Promise<SiteLease>;
  /** Runs `work` while no other process migrates this database (a command may start beside the host). */
  migrating<T>(work: () => Promise<T>): Promise<T>;
  /** Lets the lock go and closes every connection. */
  close(): Promise<void>;
}

export interface PostgresOptions {
  log?: (line: string) => void;
  /** Connections that read at the same time, at most (default 8). One more writes. */
  readers?: number;
  /** Where the managed identity is found (default `process.env`). */
  env?: Record<string, string | undefined>;
  tokens?: AzureTokens;
  /** Shorter times, for tests. */
  times?: { pollMs?: number; pingMs?: number; lostMs?: number };
}

export function openPostgres(settings: PostgresSettings, options: PostgresOptions = {}): PostgresDriver {
  const log = options.log ?? (() => undefined);
  const { pollMs = POLL_MS, pingMs = PING_MS, lostMs = LOST_MS } = options.times ?? {};
  const tokens = settings.azure ? (options.tokens ?? azureTokens(options.env ?? process.env, 'OA_DATABASE_AUTH')) : null;
  const config: pg.ClientConfig = {
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.user,
    // A token is asked for at each connection: it outlives none of them, and an open connection needs no new one.
    password: tokens ? () => tokens(AZURE_POSTGRES) : settings.password,
    ssl: settings.tls,
    application_name: 'open-artifacts-host',
    connectionTimeoutMillis: CONNECT_MS,
    keepAlive: true,
    types,
  };

  const readers = new pg.Pool({ ...config, max: options.readers ?? READERS, query_timeout: READ_MS });
  // A reader that fails while idle is replaced at the next read.
  readers.on('error', (error) => log(`database: a reading connection ended: ${error.message}`));

  const known = new Map<string, { text: string; reads: boolean }>();
  const statement = (sql: string): { text: string; reads: boolean } => {
    let made = known.get(sql);
    if (!made) known.set(sql, (made = { text: postgresSql(sql), reads: readsOnly(sql) }));
    return made;
  };

  let writer: Promise<pg.Client> | null = null;
  /** When the writing connection last answered. */
  let answeredAt = 0;
  /** While the schema is changed, one statement may take long, and nothing is served yet. */
  let migrating = false;
  let closed = false;
  let lost: Error | null = null;
  /** Set while this process is the active host. */
  let onWriterEnd: ((error: Error) => void) | null = null;

  const connectWriter = async (): Promise<pg.Client> => {
    const client = new pg.Client(config);
    let failure: Error | null = null;
    client.on('error', (error) => {
      failure = error;
    });
    client.on('end', () => {
      writer = null;
      onWriterEnd?.(failure ?? new Error('the connection was closed'));
    });
    await client.connect();
    answeredAt = Date.now();
    // Not every server lets a session set these (a pooler does not); the lock is then let go later.
    await client.query(KEEPALIVE).catch((error: Error) => log(`database: keepalive not set: ${error.message}`));
    return client;
  };

  /** Writes wait for one another: a transaction must not have another statement in the middle of it. */
  let queue: Promise<unknown> = Promise.resolve();
  /** The site was let go: nothing may be written after the lock is given back. */
  let letGo = false;
  const onWriter = <T>(work: (client: pg.Client) => Promise<T>, last = false): Promise<T> => {
    if (letGo && !last) return Promise.reject(new Error('This host let the site go.'));
    const next = queue.then(async () => {
      if (lost) throw lost;
      if (closed) throw new Error('The catalog is closed.');
      if (!writer) {
        const connecting = connectWriter();
        writer = connecting;
        connecting.catch(() => {
          if (writer === connecting) writer = null;
        });
      }
      const answer = await work(await writer);
      answeredAt = Date.now();
      return answer;
    });
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const query = async (sql: string, params: SqlValue[] | undefined): Promise<pg.QueryResult> => {
    const { text, reads } = statement(sql);
    const values = toPostgres(params);
    if (reads) return readers.query(text, values);
    return onWriter((client) => client.query(text, values));
  };

  const holdsLock = async (): Promise<void> => {
    const held = await onWriter((client) =>
      client.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = $1::oid AND objid = $2::oid AND objsubid = 2 AND pid = pg_backend_pid() AND granted", [LOCK_SPACE, ACTIVE_HOST]),
    );
    if (held.rows.length === 0) {
      throw new Error('the database session changed under the lock. OA_DATABASE_URL must be the database\'s own address, not a transaction pooler\'s (on Azure: port 5432, not 6432)');
    }
  };

  /** Connects and takes the lock, however long another host keeps it. */
  const takeLock = async (wait: AcquireOptions): Promise<void> => {
    let failures = 0;
    let told = false;
    for (;;) {
      wait.signal?.throwIfAborted();
      let pause = pollMs;
      try {
        const answer = await onWriter((client) => client.query<{ ok: number }>('SELECT pg_try_advisory_lock($1, $2) AS ok', [LOCK_SPACE, ACTIVE_HOST]));
        if (answer.rows[0]!.ok) return;
        failures = 0;
        if (!told) log('Another host is active on this database: waiting for it to stop.');
        told = true;
        wait.onWaiting?.();
      } catch (error) {
        const { code, message } = error as Error & { code?: string };
        if (code && WRONG_SETTINGS.has(code)) throw new ConfigError('OA_DATABASE_URL', `the database refused the connection: ${message}`);
        if (failures === 0) log(`The database does not answer yet (${describeDatabase(settings)}): ${message}`);
        pause = Math.min(10_000, pollMs * 2 ** failures++);
      }
      await sleep(pause, undefined, wait.signal ? { signal: wait.signal } : {});
    }
  };

  return {
    async all<T>(sql: string, params?: SqlValue[]): Promise<T[]> {
      return (await query(sql, params)).rows as T[];
    },
    async get<T>(sql: string, params?: SqlValue[]): Promise<T | undefined> {
      return (await query(sql, params)).rows[0] as T | undefined;
    },
    async run(sql: string, params?: SqlValue[]): Promise<{ changes: number }> {
      return { changes: (await query(sql, params)).rowCount ?? 0 };
    },
    async batch(statements: SqlStatement[]): Promise<SqlResult[]> {
      if (statements.length === 0) return [];
      return onWriter(async (client) => {
        await client.query('BEGIN');
        try {
          const results: SqlResult[] = [];
          for (const { sql, params } of statements) {
            const result = await client.query(statement(sql).text, toPostgres(params));
            results.push({ changes: result.rowCount ?? 0, rows: result.rows as SqlResult['rows'] });
            answeredAt = Date.now();
          }
          await client.query('COMMIT');
          return results;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });
    },

    async migrating(work) {
      migrating = true;
      try {
        await onWriter((client) => client.query('SELECT pg_advisory_lock($1, $2)', [LOCK_SPACE, MIGRATING]));
        return await work();
      } finally {
        migrating = false;
        await onWriter((client) => client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_SPACE, MIGRATING])).catch(() => undefined);
      }
    },

    async acquire(wait = {}) {
      letGo = false;
      await takeLock(wait);
      let released = false;
      let timer: NodeJS.Timeout | undefined;
      const lose = (error: Error): void => {
        if (lost || released) return;
        clearInterval(timer);
        lost = new Error(`This host is no longer the site's active one: ${error.message}.`, { cause: error });
        // Whatever still waits for an answer on this connection fails now.
        void writer?.then((client) => client.end()).catch(() => undefined);
        wait.onLost?.(lost);
      };
      onWriterEnd = lose;
      let asking = false;
      let tickedAt = Date.now();
      timer = setInterval(() => {
        // After a pause of this whole process the answer may be here and not read yet: it is given one more round.
        const paused = Date.now() - tickedAt > 2 * pingMs;
        tickedAt = Date.now();
        if (!migrating && !paused && Date.now() - answeredAt > lostMs) return lose(new Error(`the database has not answered for ${Math.round(lostMs / 1000)} seconds`));
        if (asking) return;
        asking = true;
        holdsLock()
          .catch(lose)
          .finally(() => {
            asking = false;
          });
      }, pingMs);
      timer.unref();
      return {
        get held() {
          return !lost && !released;
        },
        async confirm() {
          if (released) throw new Error('This host let the site go.');
          if (lost) throw lost;
          if (Date.now() - answeredAt <= pingMs) return;
          try {
            await holdsLock();
          } catch (error) {
            lose(error as Error);
            throw lost ?? error;
          }
        },
        async release() {
          if (released) return;
          released = true;
          letGo = true;
          clearInterval(timer);
          onWriterEnd = null;
          // After every write that was asked for before.
          if (!lost) await onWriter((client) => client.query('SELECT pg_advisory_unlock($1, $2)', [LOCK_SPACE, ACTIVE_HOST]), true).catch(() => undefined);
        },
      };
    },

    async close() {
      if (closed) return;
      onWriterEnd = null;
      // After what is still being written; a connection that no longer answers is not waited for.
      const done = queue.then(async () => (await writer)?.end());
      closed = true;
      await Promise.race([Promise.allSettled([done, readers.end()]), sleep(5_000, undefined, { ref: false })]);
    },
  };
}
