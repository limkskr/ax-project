import { retireQueuedDialogues } from './retired-dialogues.mjs';
import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { reviewSecrets, withoutCredentials } from './privacy.mjs';
import { confirmedTrace, denied, digest, inspectSlot, nextHistoryHash, reviewRequest } from './review-request.mjs';
import { readRun } from './trace.mjs';
import { createProgressReporter } from './progress.mjs';

const defaultDirectory = fileURLToPath(new URL('../../data/genaius/review-sync/', import.meta.url));
const destination = 'https://kit-professor-ai-review.legendimgod.chatgpt.site/api/rag-evaluation/live';
const compress = promisify(gzip);
const decompress = promisify(gunzip);
const maxBytes = 12 * 1024 * 1024;
const maxPending = 1024;
const maxQueueBytes = 256 * 1024 * 1024;
const ready = config => !!config.genaiusReviewToken && !!config.genaiusReviewWriteKey;
const busy = () => ({ status: 'busy', reason: 'turn_in_progress' });
const storageError = () => ({ status: 'unavailable', reason: 'local_storage' });

function encode(payload, config) {
  const secrets = reviewSecrets(config);
  const json = JSON.stringify(payload, (key, value) => {
    if (/^(?:authorization|oai-sites-authorization|api[_-]?key|password|access[_-]?token|refresh[_-]?token|secret)$/i.test(key)) return undefined;
    return typeof value === 'string' ? withoutCredentials(value, secrets) : value;
  });
  return Buffer.byteLength(json) <= maxBytes ? json : null;
}

async function openStore(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'outbox.sqlite');
  const handle = await open(file, 'a', 0o600);
  await handle.close();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout=2000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS removed_runs (fingerprint TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, started_at TEXT NOT NULL, touched INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS replies (
      run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, conversation TEXT NOT NULL, ordinal INTEGER NOT NULL,
      hash TEXT NOT NULL, trace TEXT NOT NULL, PRIMARY KEY (run, conversation, ordinal));
    CREATE TABLE IF NOT EXISTS requests (
      run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, conversation TEXT NOT NULL, ordinal INTEGER NOT NULL,
      turn_id TEXT NOT NULL, input_hash TEXT NOT NULL, next_hash TEXT, owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (run, conversation, ordinal), UNIQUE (run, conversation, turn_id));
    CREATE INDEX IF NOT EXISTS requests_owner ON requests(owner) WHERE owner IS NOT NULL;
    CREATE TABLE IF NOT EXISTS replays (
      run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, conversation TEXT NOT NULL, trace TEXT NOT NULL,
      body BLOB NOT NULL, touched INTEGER NOT NULL, PRIMARY KEY (run, conversation));
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, trace TEXT NOT NULL UNIQUE, run TEXT NOT NULL REFERENCES runs(id),
      conversation TEXT NOT NULL, ordinal INTEGER NOT NULL, body BLOB NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0, owner TEXT, last_http INTEGER);
    CREATE INDEX IF NOT EXISTS events_schedule ON events(next_at,lease_until);
    CREATE INDEX IF NOT EXISTS events_conversation ON events(run,conversation,seq);
    CREATE TABLE IF NOT EXISTS receipts (trace TEXT PRIMARY KEY, delivered INTEGER NOT NULL, scope TEXT);
  `);
  transaction(db, () => {
    if (!db.prepare('PRAGMA table_info(receipts)').all().some(row => row.name === 'scope'))
      db.exec('ALTER TABLE receipts ADD COLUMN scope TEXT');
    if (!db.prepare('PRAGMA table_info(runs)').all().some(row => row.name === 'mode'))
      db.exec("ALTER TABLE runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'script'");
    retireQueuedDialogues(db);
  });
  return db;
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = work(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

function ensureSlot(db, meta, checked, now) {
  if (!checked.run && db.prepare('SELECT COUNT(*) n FROM runs').get().n >= 2048) {
    const stale = db.prepare(`SELECT id FROM runs
      WHERE NOT EXISTS(SELECT 1 FROM events WHERE run=runs.id)
      AND NOT EXISTS(SELECT 1 FROM requests WHERE run=runs.id AND lease_until>?)
      ORDER BY touched LIMIT 1`).get(now);
    if (!stale) return { status: 'unavailable', reason: 'queue_full' };
    db.prepare('DELETE FROM runs WHERE id=?').run(stale.id);
  }
  db.prepare('INSERT INTO runs(id,started_at,touched,mode) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET touched=excluded.touched')
    .run(meta.runId, meta.startedAt, now, meta.mode);
  if (!checked.slot) db.prepare('INSERT INTO requests(run,conversation,ordinal,turn_id,input_hash) VALUES(?,?,?,?,?)')
    .run(...checked.key, meta.turnId, meta.inputHash);
}

function reserve(db, meta, messages, config, now) {
  return transaction(db, () => {
    const checked = inspectSlot(db, meta, messages);
    if (checked.status) return checked;
    if (checked.completed) {
      const { trace, hash } = checked.completed;
      const event = db.prepare('SELECT body FROM events WHERE trace=?').get(trace);
      if (event) return { status: 'already_queued', body: event.body };
      const cached = db.prepare('SELECT body FROM replays WHERE run=? AND conversation=? AND trace=?').get(meta.runId, meta.conversationId, trace);
      return { status: 'synced', body: cached?.body, trace, hash };
    }
    if (checked.slot?.lease_until > now) return busy();
    if (db.prepare('SELECT COUNT(*) n FROM events').get().n >= maxPending) return { status: 'unavailable', reason: 'queue_full' };
    const problem = ensureSlot(db, meta, checked, now);
    if (problem) return problem;
    const owner = randomUUID();
    db.prepare('UPDATE requests SET owner=?,lease_until=? WHERE run=? AND conversation=? AND ordinal=?')
      .run(owner, now + (config.genaiusTimeoutMs ?? 300000) + 30000, ...checked.key);
    return { status: 'ready', owner };
  });
}

function cacheReply(db, meta, traceId, compressed, now) {
  // A device which lost the HTTP reply may need to retry after the outbox received its receipt.
  db.prepare(`INSERT INTO replays(run,conversation,trace,body,touched) VALUES(?,?,?,?,?) ON CONFLICT(run,conversation)
    DO UPDATE SET trace=excluded.trace,body=excluded.body,touched=excluded.touched`)
    .run(meta.runId, meta.conversationId, traceId, compressed, now);
  db.prepare(`DELETE FROM replays WHERE rowid IN (SELECT id FROM (
    SELECT rowid id, SUM(length(body)) OVER (ORDER BY touched DESC, rowid DESC) total FROM replays
  ) WHERE total>?)`).run(maxQueueBytes);
}

function save(db, meta, messages, trace, answer, compressed, now, config, owner) {
  return transaction(db, () => {
    const checked = inspectSlot(db, meta, messages);
    if (checked.status) return checked;
    const scope = JSON.stringify(checked.key);
    const receipt = db.prepare('SELECT scope FROM receipts WHERE trace=?').get(trace.id);
    if (receipt) return receipt.scope === scope ? { status: 'synced' } : denied('trace_scope_mismatch');
    const event = db.prepare('SELECT run,conversation,ordinal FROM events WHERE trace=?').get(trace.id);
    if (event) return JSON.stringify([event.run, event.conversation, event.ordinal]) === scope
      ? { status: 'already_queued' } : denied('trace_scope_mismatch');
    if (checked.completed) return denied('completed_turn');
    if ((owner && checked.slot?.owner !== owner) || (!owner && checked.slot?.lease_until > now)) return busy();
    const size = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(length(body)),0) bytes FROM events').get();
    if (size.n >= maxPending || size.bytes + compressed.length > maxQueueBytes) return { status: 'unavailable', reason: 'queue_full' };
    const problem = ensureSlot(db, meta, checked, now);
    if (problem) return problem;
    db.prepare('INSERT INTO events(trace,run,conversation,ordinal,body,next_at) VALUES(?,?,?,?,?,?)')
      .run(trace.id, ...checked.key, compressed, now);
    if (answer !== undefined) {
      db.prepare('INSERT INTO replies(run,conversation,ordinal,hash,trace) VALUES(?,?,?,?,?)').run(...checked.key, digest(answer), trace.id);
      if (meta.mode === 'free') db.prepare('UPDATE requests SET next_hash=? WHERE run=? AND conversation=? AND ordinal=?')
        .run(nextHistoryHash(meta, answer, config), ...checked.key);
      cacheReply(db, meta, trace.id, compressed, now);
    }
    db.prepare('UPDATE requests SET owner=NULL,lease_until=0 WHERE run=? AND conversation=? AND ordinal=?').run(...checked.key);
    return { status: 'queued' };
  });
}

function claim(db, now, owner) {
  return transaction(db, () => {
    const row = db.prepare(`SELECT * FROM events e WHERE next_at<=? AND lease_until<=? AND NOT EXISTS(
      SELECT 1 FROM events earlier WHERE earlier.run=e.run AND earlier.conversation=e.conversation AND earlier.seq<e.seq)
      ORDER BY seq LIMIT 1`).get(now, now);
    if (row) db.prepare('UPDATE events SET attempts=attempts+1,lease_until=?,owner=? WHERE seq=?').run(now + 45000, owner, row.seq);
    return row;
  });
}

/** Only server-generated GenAIus outcomes are posted, to the fixed private review Site. */
export function createReviewSync({ getConfig, fetchImpl = fetch, catalog, directory, intervalMs = 10000, clock = Date.now } = {}) {
  let store, timer, draining, closed = false;
  const live = createProgressReporter({ fetchImpl });
  async function database() {
    if (!store) store = openStore(directory || getConfig().genaiusReviewSyncDir || defaultDirectory)
      .catch(error => { store = undefined; throw error; });
    return store;
  }
  async function drain() {
    if (closed || !ready(getConfig())) return;
    if (draining) return draining;
    draining = (async () => {
      const db = await database();
      const owner = randomUUID();
      for (let i = 0; !closed && i < 12; i++) {
        const config = getConfig();
        if (!ready(config)) break;
        const row = claim(db, clock(), owner);
        if (!row) break;
        let status = 0, delivered = false, retryHint = 0;
        try {
          const response = await fetchImpl(destination, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
            headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip',
              'OAI-Sites-Authorization': 'Bearer ' + config.genaiusReviewToken, Authorization: 'Bearer ' + config.genaiusReviewWriteKey },
            body: Buffer.from(row.body),
          });
          status = response.status;
          const seconds = Number(response.headers.get('retry-after'));
          if (Number.isFinite(seconds) && seconds > 0) retryHint = Math.min(seconds * 1000, 86400000);
          if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
            const ack = await response.json();
            delivered = ack?.ok === true && ack.runId === row.run && ack.conversationId === row.conversation &&
              ack.ordinal === row.ordinal && ack.traceId === row.trace;
          } else await response.body?.cancel();
        } catch { /* Connectivity, timeout and malformed acknowledgements leave the durable event queued. */ }
        const now = clock();
        if (delivered) transaction(db, () => {
          const remove = db.prepare('DELETE FROM events WHERE seq=? AND owner=?').run(row.seq, owner);
          if (remove.changes) {
            db.prepare('INSERT OR REPLACE INTO receipts(trace,delivered,scope) VALUES(?,?,?)')
              .run(row.trace, now, JSON.stringify([row.run, row.conversation, row.ordinal]));
            db.exec('DELETE FROM receipts WHERE rowid IN (SELECT rowid FROM receipts ORDER BY delivered DESC LIMIT -1 OFFSET 12000)');
          }
        });
        else {
          const wait = Math.max(retryHint, Math.min(2 ** Math.min(row.attempts, 11) * 5000, 3600000));
          db.prepare('UPDATE events SET owner=NULL, lease_until=0, next_at=?, last_http=? WHERE seq=? AND owner=?')
            .run(now + wait, status, row.seq, owner);
        }
      }
    })().finally(() => { draining = undefined; });
    return draining;
  }
  function start() {
    if (closed || timer || !ready(getConfig())) return;
    timer = setInterval(() => { void drain().catch(() => {}); }, intervalMs);
    timer.unref();
    setImmediate(() => { void drain().catch(() => {}); }).unref();
  }
  async function begin(metadata, messages, settings = getConfig()) {
    const meta = reviewRequest(metadata, messages, settings, catalog);
    if (meta.status) return meta;
    if (closed) return { status: 'unavailable', reason: 'shutting_down' };
    try {
      const reservation = reserve(await database(), meta, messages, settings, clock());
      if (!['already_queued', 'synced'].includes(reservation.status)) return reservation;
      let turn;
      if (reservation.body) {
        const json = await decompress(reservation.body, { maxOutputLength: maxBytes });
        turn = JSON.parse(json).turn;
      } else {
        // Runs saved by older versions can still be replayed from a verified local server archive.
        const trace = await readRun(settings.genaiusTraceDir, reservation.trace);
        const answer = trace?.steps?.find(step => step.id === 'answer');
        if (trace?.id !== reservation.trace || !confirmedTrace(meta, trace) || trace.status !== 'completed' || typeof answer?.output?.reply !== 'string' ||
            digest(answer.output.reply) !== reservation.hash) return denied('completed_turn');
        const json = encode({ trace, answer: answer.output.reply, sources: answer.output.sources,
          model: answer.model ?? answer.settings?.requestedModel ?? 'genaius-evidence-policy' }, settings);
        if (!json) return denied('completed_turn');
        turn = JSON.parse(json);
      }
      const search = turn.trace.steps.find(step => step.id === 'answer')?.output?.search;
      return { status: 'replay', result: { reply: turn.answer, model: turn.model, sources: turn.sources ?? [],
        ...(search && { search }), trace: turn.trace, reviewSync: { status: reservation.status } } };
    } catch { return storageError(); }
  }
  async function release(owner) {
    if (owner && !closed) (await database()).prepare('UPDATE requests SET lease_until=0,owner=NULL WHERE owner=?').run(owner);
  }
  async function record(metadata, messages, result, failure, owner, settings = getConfig()) {
    const trace = failure?.trace ?? result?.trace;
    const meta = reviewRequest(metadata, messages, settings, catalog);
    if (meta.status) return meta;
    if (!confirmedTrace(meta, trace)) return denied('unconfirmed_trace');
    if (closed) return { status: 'unavailable', reason: 'shutting_down' };
    const { benchmarkId, runId, startedAt, conversationId, ordinal, turnId, mode } = meta;
    const entry = { id: turnId, question: trace.question, elapsedMs: trace.elapsedMs, trace };
    const payload = { schemaVersion: 1, ...(mode === 'free' && { mode }), benchmarkId, runId, startedAt,
      historyMode: 'actual-assistant', conversationId, ordinal };
    if (failure && trace.status === 'failed') payload.failure = { ...entry, error: failure.message };
    else if (!failure && trace.status === 'completed' && typeof result?.reply === 'string' && typeof result?.model === 'string')
      payload.turn = { ...entry, answer: result.reply, model: result.model, sources: result.sources ?? [] };
    else return denied('unconfirmed_outcome');
    try {
      const data = encode(payload, settings);
      if (!data) return { status: 'unavailable', reason: 'record_too_large' };
      const compressed = await compress(data, { level: 1 });
      const saved = save(await database(), meta, messages, trace, payload.turn?.answer, compressed, clock(), settings, owner);
      if (ready(settings) && ['queued', 'already_queued'].includes(saved.status)) {
        start();
        setImmediate(() => { void drain().catch(() => {}); }).unref();
      }
      return saved;
    } catch { return storageError(); }
  }
  async function close() {
    if (closed) return;
    closed = true;
    live.close();
    clearInterval(timer);
    await draining?.catch(() => {});
    (await store?.catch(() => null))?.close();
  }
  async function status() {
    const db = await database();
    const counts = db.prepare('SELECT COUNT(*) queued, COALESCE(SUM(length(body)),0) bytes, MIN(next_at) nextAt FROM events').get();
    const recent = db.prepare('SELECT last_http httpStatus, attempts FROM events WHERE attempts>0 ORDER BY next_at DESC LIMIT 1').get();
    return { configured: ready(getConfig()), ...counts, delivered: db.prepare('SELECT COUNT(*) n FROM receipts').get().n,
      ...(recent && { lastAttempt: recent }) };
  }
  const watch = (metadata, messages, settings) => live.watch(reviewRequest(metadata, messages, settings, catalog), settings);
  return { begin, release, record, watch, start, drain, close, status };
}
