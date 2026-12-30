import type { DatabaseSync } from 'node:sqlite'
import { ChannelError, type AuthorityContext } from '@abele/channel-protocol'
import type { HostChange, HostMethod, HostResult, HostRun } from '@abele/node-protocol'
import { canonical, digest } from './canonical.js'
import { hostFileError, snapshotState, type HostSnapshot } from './host-files.js'

const RETENTION = 7 * 86400000
type EffectValue = HostChange | HostRun | HostResult<'host.v1.restore'>
type Stored =
  | { value: EffectValue }
  | { error: { code: string; message: string; details: Record<string, unknown> } }
type ReceiptRow = {
  hash: string
  method: HostMethod
  receipt: string | null
  terminal: number | null
}
type EffectParams = { chat_id: string; op_id: string }

export class HostReceipts {
  private active = new Map<string, Promise<EffectValue>>()
  private lastPurge = 0

  constructor(private db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS host_receipts (
        chat TEXT NOT NULL, op TEXT NOT NULL, method TEXT NOT NULL, hash TEXT NOT NULL,
        receipt TEXT, terminal INTEGER, admitted INTEGER NOT NULL, PRIMARY KEY (chat, op)
      );
      CREATE TABLE IF NOT EXISTS host_snapshots (
        chat TEXT NOT NULL, id TEXT NOT NULL, op TEXT NOT NULL, path TEXT NOT NULL,
        before BLOB, before_mode INTEGER, after BLOB NOT NULL, after_mode INTEGER NOT NULL,
        PRIMARY KEY (chat, id)
      );
      CREATE TABLE IF NOT EXISTS host_prepared_changes (
        chat TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (chat, id),
        FOREIGN KEY(chat,id) REFERENCES host_snapshots(chat,id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS host_audit (
        at INTEGER NOT NULL, installation TEXT NOT NULL, chat TEXT NOT NULL,
        method TEXT NOT NULL, op_or_run TEXT, destination TEXT, outcome TEXT NOT NULL,
        exit_code INTEGER
      );
      CREATE INDEX IF NOT EXISTS host_receipts_terminal ON host_receipts(terminal);
      CREATE INDEX IF NOT EXISTS host_snapshots_op ON host_snapshots(chat, op);
      CREATE INDEX IF NOT EXISTS host_audit_at ON host_audit(at);
    `)
  }

  purge() {
    const now = Date.now()
    if (now - this.lastPurge < 3600000) return
    const cutoff = now - RETENTION
    this.db
      .prepare(
        `
      DELETE FROM host_snapshots WHERE EXISTS (
        SELECT 1 FROM host_receipts r WHERE r.chat=host_snapshots.chat AND r.op=host_snapshots.op
        AND COALESCE(r.terminal, r.admitted)<=?
      )
    `
      )
      .run(cutoff)
    this.db
      .prepare('UPDATE host_receipts SET receipt=NULL WHERE terminal<=? AND receipt IS NOT NULL')
      .run(cutoff)
    this.db
      .prepare(
        `
      DELETE FROM host_output WHERE EXISTS (
        SELECT 1 FROM host_runs r WHERE r.chat=host_output.chat AND r.id=host_output.id AND r.finished<=?
      )
    `
      )
      .run(cutoff)
    this.db.prepare('DELETE FROM host_audit WHERE at<=?').run(cutoff)
    this.lastPurge = now
  }

  private read(p: EffectParams) {
    return this.db
      .prepare('SELECT hash, method, receipt, terminal FROM host_receipts WHERE chat=? AND op=?')
      .get(p.chat_id, p.op_id) as ReceiptRow | undefined
  }

  async perform<T extends EffectValue>(
    method: HostMethod,
    p: EffectParams,
    effect: () => Promise<T>,
    recover?: () => T | undefined
  ): Promise<T> {
    const key = canonical([p.chat_id, p.op_id])
    const hash = digest(canonical(p))
    const row = this.read(p)
    if (row) {
      if (row.method !== method || row.hash !== hash)
        throw new ChannelError('conflict', 'Operation ID already belongs to a different request')
      const pending = this.active.get(key)
      if (pending) {
        const value = (await pending) as T
        return recover?.() ?? value
      }
      if (row.terminal !== null && Date.now() - row.terminal >= RETENTION)
        throw new ChannelError('expired', 'Operation receipt has expired')
      if (!row.receipt) {
        const value = recover?.()
        if (value) return value
        throw new ChannelError('conflict', 'Operation outcome is unknown. Use result to recover.')
      }
      const stored = JSON.parse(row.receipt) as Stored
      if ('error' in stored) {
        const { code, message, details } = stored.error
        throw new ChannelError(code, message, details)
      }
      const value = stored.value as T
      return recover?.() ?? value
    }
    this.db
      .prepare('INSERT INTO host_receipts VALUES(?,?,?,?,NULL,NULL,?)')
      .run(p.chat_id, p.op_id, method, hash, Date.now())
    const settle = (receipt: Stored) => {
      this.db
        .prepare('UPDATE host_receipts SET receipt=?, terminal=? WHERE chat=? AND op=?')
        .run(JSON.stringify(receipt), Date.now(), p.chat_id, p.op_id)
    }
    const job = Promise.resolve()
      .then(effect)
      .then(
        (value) => {
          if (!recover) settle({ value })
          return value
        },
        (failure: unknown) => {
          if ((failure as NodeJS.ErrnoException)?.code?.startsWith('ERR_SQLITE')) throw failure
          const { code, message, details } = hostFileError(failure)
          settle({ error: { code, message, details } })
          throw new ChannelError(code, message, details)
        }
      )
    this.active.set(key, job)
    try {
      return await job
    } finally {
      this.active.delete(key)
    }
  }

  result(p: EffectParams, run: () => HostRun | undefined): HostResult<'host.v1.result'> {
    const row = this.read(p)
    if (!row) return { state: 'unknown' }
    if (row.method === 'host.v1.run' && (!row.receipt || !('error' in JSON.parse(row.receipt)))) {
      const value = run()
      if (value) return { state: 'done', value }
    }
    if (row.terminal !== null && Date.now() - row.terminal >= RETENTION)
      throw new ChannelError('expired', 'Operation receipt has expired')
    if (!row.receipt && !this.active.has(canonical([p.chat_id, p.op_id]))) {
      const prepared = this.db
        .prepare(
          `SELECT s.id, c.body FROM host_snapshots s
        JOIN host_prepared_changes c ON c.chat=s.chat AND c.id=s.id WHERE s.chat=? AND s.op=?`
        )
        .get(p.chat_id, p.op_id) as { id: string; body: string } | undefined
      if (prepared) {
        const state = snapshotState(this.snapshot(p.chat_id, prepared.id, true))
        const recover =
          state === 'after'
            ? { value: JSON.parse(prepared.body) as EffectValue }
            : state === 'before'
              ? {
                  error: {
                    code: 'changed',
                    message: 'The original file remains in place',
                    details: {},
                  },
                }
              : undefined
        if (recover) {
          this.db
            .prepare('UPDATE host_receipts SET receipt=?, terminal=? WHERE chat=? AND op=?')
            .run(JSON.stringify(recover), Date.now(), p.chat_id, p.op_id)
          if (recover.value) return { state: 'done', value: recover.value }
          return { state: 'failed', code: 'changed', message: recover.error.message }
        }
      }
    }
    if (!row.receipt)
      return {
        state: this.active.has(canonical([p.chat_id, p.op_id])) ? 'pending' : 'unknown',
      }
    const stored = JSON.parse(row.receipt) as Stored
    if ('error' in stored) {
      const { code, message } = stored.error
      return { state: 'failed', code, message } as HostResult<'host.v1.result'>
    }
    return { state: 'done', value: stored.value }
  }

  saveSnapshot(
    p: EffectParams,
    change: HostChange | HostResult<'host.v1.restore'>,
    snapshot: HostSnapshot,
    id = change.change_id
  ) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare('INSERT INTO host_snapshots VALUES(?,?,?,?,?,?,?,?)')
        .run(
          p.chat_id,
          id,
          p.op_id,
          snapshot.path,
          snapshot.before,
          snapshot.beforeMode,
          snapshot.after,
          snapshot.afterMode
        )
      this.db
        .prepare('INSERT INTO host_prepared_changes VALUES(?,?,?)')
        .run(p.chat_id, id, JSON.stringify(change))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  snapshot(chat: string, id: string, pending = false): HostSnapshot {
    const row = this.db
      .prepare(
        `
      SELECT s.path, s.before, s.before_mode, s.after, s.after_mode, COALESCE(r.terminal,r.admitted) AS terminal
      FROM host_snapshots s JOIN host_receipts r ON r.chat=s.chat AND r.op=s.op
      WHERE s.chat=? AND s.id=? AND (json_type(r.receipt,'$.value')='object' OR (? AND r.receipt IS NULL))
    `
      )
      .get(chat, id, Number(pending)) as
      | {
          path: string
          before: Uint8Array | null
          before_mode: number | null
          after: Uint8Array
          after_mode: number
          terminal: number
        }
      | undefined
    if (!row || Date.now() - row.terminal >= RETENTION)
      throw new ChannelError('expired', 'Change snapshot is unavailable or expired')
    return {
      path: row.path,
      before: row.before === null ? null : Buffer.from(row.before),
      beforeMode: row.before_mode,
      after: Buffer.from(row.after),
      afterMode: row.after_mode,
    }
  }

  audit(
    actor: AuthorityContext,
    method: string,
    p: Record<string, unknown>,
    destination: unknown,
    outcome: string,
    exitCode?: number | null
  ) {
    if (typeof p.chat_id !== 'string') return
    const op = p.op_id ?? p.run_id
    this.db
      .prepare('INSERT INTO host_audit VALUES(?,?,?,?,?,?,?,?)')
      .run(
        Date.now(),
        actor.installation_id,
        p.chat_id,
        method,
        typeof op === 'string' ? op : null,
        typeof destination === 'string' ? destination : null,
        outcome,
        exitCode ?? null
      )
  }
}
