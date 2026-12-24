import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import {
  migrateDebugger,
  migrateDebuggerControl,
  migrateDebuggerModes,
} from './debugger/storage.js'

type Row = Record<string, string | number | null>

/**
 * Opens the node's database and brings its schema up to date. Every step is its own transaction,
 * so an interrupted upgrade goes on from the last one that committed.
 */
export function openDatabase(stateDir: string) {
  const db = new DatabaseSync(join(stateDir, 'node.sqlite'))
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;'
  )
  const version = Number((db.prepare('PRAGMA user_version').get() as Row).user_version)
  if (version > 19) {
    db.close()
    throw new Error('unsupported_database_version')
  }
  if (version === 0)
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE installations(installation_id TEXT PRIMARY KEY, label TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE streams(stream_id TEXT PRIMARY KEY, head_seq INTEGER NOT NULL DEFAULT 0 CHECK(head_seq>=0 AND head_seq<=9007199254740991));
    CREATE TABLE sessions(session_id TEXT PRIMARY KEY REFERENCES streams(stream_id), body TEXT NOT NULL);
    CREATE TABLE events(stream_id TEXT REFERENCES streams(stream_id), seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(stream_id,seq));
    CREATE TABLE operations(principal_id TEXT REFERENCES installations(installation_id), operation_id TEXT NOT NULL, request_hash TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(principal_id,operation_id));
    CREATE TABLE inputs(ordinal INTEGER PRIMARY KEY AUTOINCREMENT, input_id TEXT UNIQUE NOT NULL, session_id TEXT REFERENCES sessions(session_id), principal_id TEXT REFERENCES installations(installation_id), state TEXT NOT NULL, body TEXT NOT NULL, run_id TEXT, step INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE prompts(prompt_id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(session_id), run_id TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE artifacts(artifact_id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(session_id), content BLOB NOT NULL);
    INSERT INTO streams(stream_id) VALUES('catalog');
    PRAGMA user_version=1; COMMIT;`)
  if (version < 2)
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE projects(project_id TEXT PRIMARY KEY, root_path TEXT UNIQUE NOT NULL, body TEXT NOT NULL, registered INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE workspaces(workspace_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id), state TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE jobs(job_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id), workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), state TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE workspace_leases(workspace_id TEXT PRIMARY KEY REFERENCES workspaces(workspace_id), session_id TEXT UNIQUE NOT NULL REFERENCES sessions(session_id));
    PRAGMA user_version=2; COMMIT;`)
  if (version < 3)
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE provider_runs(run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(session_id), state TEXT NOT NULL, processes TEXT NOT NULL DEFAULT '[]', ipc_path TEXT);
    CREATE INDEX prompts_session ON prompts(session_id,prompt_id);
    CREATE INDEX prompts_run ON prompts(run_id);
    PRAGMA user_version=3; COMMIT;`)
  if (version < 4)
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE prompt_deliveries(prompt_id TEXT PRIMARY KEY REFERENCES prompts(prompt_id), reservation_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('reserved','consumed')));
    PRAGMA user_version=4; COMMIT;`)
  if (version < 5)
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE workspace_contents(workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), content_id TEXT NOT NULL, content BLOB NOT NULL, PRIMARY KEY(workspace_id,content_id));
    CREATE TABLE diff_snapshots(diff_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), body TEXT NOT NULL);
    PRAGMA user_version=5; COMMIT;`)
  if (version < 6)
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE file_mutations(principal_id TEXT NOT NULL REFERENCES installations(installation_id), operation_id TEXT NOT NULL, request_hash TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(principal_id,operation_id));
    PRAGMA user_version=6; COMMIT;`)
  if (version < 7)
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE file_recoveries(ordinal INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), path TEXT NOT NULL, content_id TEXT NOT NULL, fingerprint TEXT NOT NULL, protected INTEGER NOT NULL DEFAULT 0, UNIQUE(workspace_id,path));
    PRAGMA user_version=7; COMMIT;`)
  if (version < 8)
    db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE file_recoveries RENAME TO legacy_file_recoveries;
    CREATE TABLE file_recovery_copies(ordinal INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), path TEXT UNIQUE NOT NULL, file_path TEXT NOT NULL, content_id TEXT NOT NULL, size INTEGER NOT NULL, legacy_path TEXT);
    PRAGMA user_version=8; COMMIT;`)
  if (version < 9) {
    const legacy = db
      .prepare('SELECT ordinal,workspace_id,path FROM legacy_file_recoveries')
      .all()
      .map((row) => ({ table: 'legacy_file_recoveries', ...row }))
    const pending = db
      .prepare('SELECT principal_id,operation_id,body FROM file_mutations')
      .all() as { principal_id: string; operation_id: string; body: string }[]
    const oldIntents = pending.flatMap((row) => {
      let body: {
        kind?: string
        params?: { path?: string }
        backup?: string
        temporary?: string
      } = {}
      try {
        body = JSON.parse(row.body)
      } catch {
        /* malformed intent also requires inspection */
      }
      return body?.kind === 'in_place'
        ? []
        : [
            {
              table: 'file_mutations',
              principal_id: row.principal_id,
              operation_id: row.operation_id,
              paths: [body?.params?.path, body?.backup, body?.temporary].filter(Boolean),
            },
          ]
    })
    if (legacy.length || oldIntents.length) {
      db.close()
      throw new Error(
        'Legacy recovery state requires manual inspection before startup: ' +
          JSON.stringify([...legacy, ...oldIntents])
      )
    }
    db.exec('BEGIN IMMEDIATE; DROP TABLE legacy_file_recoveries; PRAGMA user_version=9; COMMIT;')
  }
  if (version < 10)
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE provider_native_sessions(session_id TEXT PRIMARY KEY REFERENCES sessions(session_id), provider TEXT NOT NULL CHECK(provider='pi'), native_session_id TEXT NOT NULL, session_file TEXT UNIQUE NOT NULL);
    INSERT INTO provider_native_sessions SELECT session_id,'pi',json_extract(body,'$.native_session_id'),json_extract(body,'$.native_session_file') FROM sessions WHERE json_extract(body,'$.provider')='pi' AND json_extract(body,'$.native_session_file') IS NOT NULL;
    PRAGMA user_version=10; COMMIT;`)
  if (version < 11)
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE delegation_grants(grant_id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE delegations(delegation_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL REFERENCES installations(installation_id), delegation_key TEXT NOT NULL, request_hash TEXT NOT NULL, grant_id TEXT NOT NULL REFERENCES delegation_grants(grant_id), session_id TEXT UNIQUE NOT NULL REFERENCES sessions(session_id), mailbox_stream_id TEXT UNIQUE NOT NULL REFERENCES streams(stream_id), body TEXT NOT NULL, create_receipt TEXT NOT NULL, result_text TEXT, UNIQUE(principal_id,delegation_key));
    CREATE TABLE delegation_reports(delegation_id TEXT NOT NULL REFERENCES delegations(delegation_id), run_id TEXT NOT NULL, report_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(delegation_id,run_id,report_id));
    PRAGMA user_version=11; COMMIT;`)
  if (version < 12)
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE codex_thread_bindings(session_id TEXT PRIMARY KEY REFERENCES sessions(session_id), thread_id TEXT NOT NULL UNIQUE, workspace_path TEXT NOT NULL, policy_fingerprint TEXT NOT NULL, model TEXT NOT NULL);
    PRAGMA user_version=12; COMMIT;`)
  if (version < 13) migrateDebugger(db)
  if (version < 14) migrateDebuggerControl(db)
  if (version < 15) migrateDebuggerModes(db)
  if (version < 16)
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS deleted_sessions(session_id TEXT PRIMARY KEY REFERENCES sessions(session_id));
    PRAGMA user_version=16; COMMIT;`)
  if (version < 17)
    db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS claude_native_accounts(session_id TEXT PRIMARY KEY REFERENCES sessions(session_id), account TEXT NOT NULL);
    PRAGMA user_version=17; COMMIT;`)
  if (version < 18) {
    // What another node needs to take over a long-lived process this one left running.
    const columns = new Set(
      (db.prepare('PRAGMA table_info(provider_runs)').all() as Row[]).map((c) => c.name)
    )
    db.exec(`BEGIN IMMEDIATE;
    ${columns.has('live') ? '' : 'ALTER TABLE provider_runs ADD COLUMN live TEXT;'}
    ${columns.has('live_state') ? '' : 'ALTER TABLE provider_runs ADD COLUMN live_state TEXT;'}
    ${columns.has('stream_offset') ? '' : 'ALTER TABLE provider_runs ADD COLUMN stream_offset INTEGER NOT NULL DEFAULT 0;'}
    PRAGMA user_version=18; COMMIT;`)
  }
  if (version < 19)
    db.exec(`BEGIN IMMEDIATE;
    DROP TRIGGER IF EXISTS delegation_repair_insert;
    DROP TRIGGER IF EXISTS delegation_repair_release;
    DROP TRIGGER IF EXISTS delegation_repair_reserved;
    ALTER TABLE workspace_leases RENAME TO workspace_leases_single;
    CREATE TABLE workspace_leases(workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), session_id TEXT PRIMARY KEY REFERENCES sessions(session_id));
    INSERT INTO workspace_leases SELECT * FROM workspace_leases_single;
    DROP TABLE workspace_leases_single;
    CREATE INDEX workspace_leases_workspace ON workspace_leases(workspace_id);
    PRAGMA user_version=19; COMMIT;`)
  // Historical rows must not participate in recovery or active-work lookups.
  db.exec(`
    CREATE INDEX IF NOT EXISTS inputs_session_state ON inputs(session_id,state,ordinal);
    CREATE INDEX IF NOT EXISTS inputs_run_state ON inputs(run_id,state,ordinal);
    CREATE INDEX IF NOT EXISTS inputs_state ON inputs(state,ordinal);
    CREATE INDEX IF NOT EXISTS provider_runs_active ON provider_runs(state,run_id) WHERE state='active';
    CREATE INDEX IF NOT EXISTS prompts_pending ON prompts(prompt_id) WHERE json_extract(body,'$.state')='pending';
    CREATE INDEX IF NOT EXISTS prompts_run_pending ON prompts(run_id,prompt_id) WHERE json_extract(body,'$.state')='pending';
    CREATE INDEX IF NOT EXISTS prompts_session_state ON prompts(session_id,json_extract(body,'$.state'),prompt_id);
    CREATE INDEX IF NOT EXISTS prompts_run_action ON prompts(run_id,json_extract(body,'$.action_digest'));
    CREATE INDEX IF NOT EXISTS delegations_workspace ON delegations(json_extract(body,'$.workspace_id'));
    CREATE INDEX IF NOT EXISTS delegations_active ON delegations(json_extract(body,'$.state'));
    CREATE INDEX IF NOT EXISTS debug_operations_outcome ON debug_operations(json_extract(body,'$.receipt.outcome'));
  `)
  // A durable repair queue tracks only missing reservations; history stays off startup.
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delegation_lease_repairs'")
      .get()
  )
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE delegation_lease_repairs(session_id TEXT PRIMARY KEY);
      INSERT INTO delegation_lease_repairs SELECT session_id FROM delegations
        WHERE json_extract(body,'$.workspace_id') IS NOT NULL
        AND json_extract(body,'$.workspace_id') NOT IN (SELECT workspace_id FROM workspace_leases);
      COMMIT;`)
  // Reinstall dependencies after a lease-table rebuild, including an existing repair queue.
  db.exec(`
      CREATE TRIGGER IF NOT EXISTS delegation_repair_insert AFTER INSERT ON delegations
        WHEN json_extract(new.body,'$.workspace_id') IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM workspace_leases WHERE workspace_id=json_extract(new.body,'$.workspace_id'))
        BEGIN INSERT OR IGNORE INTO delegation_lease_repairs VALUES(new.session_id); END;
      CREATE TRIGGER IF NOT EXISTS delegation_repair_release AFTER DELETE ON workspace_leases
        BEGIN INSERT OR IGNORE INTO delegation_lease_repairs SELECT session_id FROM delegations WHERE json_extract(body,'$.workspace_id')=old.workspace_id; END;
      CREATE TRIGGER IF NOT EXISTS delegation_repair_reserved AFTER INSERT ON workspace_leases
        BEGIN DELETE FROM delegation_lease_repairs WHERE session_id=new.session_id; END;
      `)
  // Additive execution intent store, like the auxiliary replay/checkpoint tables below.
  db.exec(
    'CREATE TABLE IF NOT EXISTS session_owner_stops(session_id TEXT PRIMARY KEY REFERENCES sessions(session_id), generation INTEGER NOT NULL CHECK(generation>0), stopped INTEGER NOT NULL CHECK(stopped IN (0,1)))'
  )
  // The agent's latest "/" list per session, so a client opening at the tail need not scan back.
  db.exec(
    'CREATE TABLE IF NOT EXISTS session_commands(session_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, body TEXT NOT NULL)'
  )
  db.exec(
    'CREATE TABLE IF NOT EXISTS chat_restore_attempts(principal_id TEXT NOT NULL, operation_id TEXT NOT NULL, request_hash TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(principal_id,operation_id))'
  )
  // When a request that prepares for a while first arrived. An older node ignores this table.
  db.exec(
    'CREATE TABLE IF NOT EXISTS prepared_requests(principal_id TEXT NOT NULL, operation_id TEXT NOT NULL, request_hash TEXT NOT NULL, stops TEXT NOT NULL, PRIMARY KEY(principal_id,operation_id))'
  )
  db.exec(
    'CREATE TABLE IF NOT EXISTS chat_checkpoints(checkpoint_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, body TEXT NOT NULL)'
  )
  // Backfill once, atomically. Listing must never load native logs or file snapshots.
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_checkpoint_summaries'"
      )
      .get()
  )
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE chat_checkpoint_summaries(checkpoint_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL);
      INSERT INTO chat_checkpoint_summaries SELECT checkpoint_id, session_id, json_extract(body,'$.seq'),
        json_object('checkpoint_id',checkpoint_id,'input_id',json_extract(body,'$.input_id'),
          'before_seq',json_extract(body,'$.seq'),'exclude_input_ids',json_extract(body,'$.exclude_input_ids'))
        FROM chat_checkpoints;
      CREATE INDEX chat_checkpoints_session_seq ON chat_checkpoint_summaries(session_id,seq);
      COMMIT;`)
  return db
}
