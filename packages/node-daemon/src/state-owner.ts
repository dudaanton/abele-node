import { DatabaseSync } from 'node:sqlite'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ChannelError } from '@abele/channel-protocol'

const busy = (error: unknown) =>
  (((error as { errcode?: number } | null)?.errcode ?? 0) & 0xff) === 5 /* SQLITE_BUSY */

/** An open lock ends with its connection, also when that is only garbage-collected. */
const owners = new Set<DatabaseSync>()

/** Make this process the only owner of the state folder until it releases it or dies.
 * The OS keeps the lock and drops it with the process, so it needs no PID to be judged: it also
 * holds between containers that share a volume on one host. Processes this one starts do not
 * inherit it. The file stays empty and in place; removing it would let two owners in.
 * Nothing else in this process may open the file: on POSIX closing any descriptor of it drops
 * the lock. */
export function ownState(dir: string): () => void {
  const path = join(dir, 'daemon-owner.sqlite')
  try {
    writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const db = new DatabaseSync(path)
  try {
    // The wait only covers an owner that is letting go at this moment.
    db.exec('PRAGMA busy_timeout=500; BEGIN EXCLUSIVE')
  } catch (error) {
    db.close()
    throw busy(error) ? new ChannelError('already_running') : error
  }
  owners.add(db)
  return () => {
    if (owners.delete(db)) db.close()
  }
}

/** Whether any process has the node's database open. Releases up to 0.4.88 take no other lock
 * that a second container can see. */
export function databaseInUse(dir: string): boolean {
  const path = join(dir, 'node.sqlite')
  if (!existsSync(path)) return false
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path)
    // Taking a WAL database for one connection alone fails while any other has it open. The wait
    // rides out a command that only reads it for a moment.
    db.exec('PRAGMA busy_timeout=1000; PRAGMA locking_mode=EXCLUSIVE; BEGIN IMMEDIATE; ROLLBACK')
    return false
  } catch (error) {
    // A damaged database is reported by the start itself.
    return busy(error)
  } finally {
    db?.close()
  }
}
