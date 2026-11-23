import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { privateHistory, reviewSecrets } from './privacy.mjs';

const catalog = JSON.parse(readFileSync(new URL('../../../mobile/src/evaluation/questions.json', import.meta.url), 'utf8'));
const scripts = new Map(catalog.conversations.map(script => [script.id, script]));
const scriptedFields = ['benchmarkId', 'conversationId', 'turnId', 'runId', 'startedAt'];
const freeFields = [...scriptedFields, 'mode', 'ordinal'];
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const appId = /^([a-z\d]{7,11})-[a-z\d]{1,10}$/;
export const digest = text => createHash('sha256').update(text).digest('hex');
export const denied = reason => ({ status: 'not_eligible', reason });
const historyHash = messages => digest(JSON.stringify(messages));

function validRun(runId, startedAt) {
  if (typeof runId !== 'string' || typeof startedAt !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(startedAt)) return false;
  const time = Date.parse(startedAt);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== startedAt) return false;
  if (uuid.test(runId)) return true;
  const expo = appId.exec(runId);
  return !!expo && Math.abs(parseInt(expo[1], 36) - time) < 60000;
}

export function reviewRequest(metadata, messages, config) {
  const free = metadata?.mode === 'free';
  const mismatch = denied(free ? 'free_mismatch' : 'script_mismatch');
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) ||
      Object.keys(metadata).some(key => !(free ? freeFields : scriptedFields).includes(key)) ||
      !validRun(metadata.runId, metadata.startedAt) || !Array.isArray(messages) ||
      !messages.length || messages.length > 15 || messages.length % 2 === 0 ||
      messages.some((row, i) => row?.role !== (i % 2 ? 'assistant' : 'user') ||
        typeof row.content !== 'string' || !row.content.trim() || row.content.length > (i % 2 ? 8000 : 2000))) return mismatch;

  let ordinal = metadata.ordinal;
  if (free) {
    if (metadata.benchmarkId !== 'free-genaius-v1' || metadata.conversationId !== metadata.runId ||
        !Number.isSafeInteger(ordinal) || ordinal < 1 || typeof metadata.turnId !== 'string' ||
        !(uuid.test(metadata.turnId) || appId.test(metadata.turnId))) return mismatch;
  } else {
    const script = scripts.get(metadata.conversationId);
    if (metadata.benchmarkId !== catalog.id || !script) return mismatch;
    ordinal = script.turns.findIndex(turn => turn.id === metadata.turnId) + 1;
    if (!ordinal || messages.length !== 2 * ordinal - 1 ||
        messages.some((row, i) => i % 2 === 0 && row.content !== script.turns[i / 2].question)) return mismatch;
  }
  const clean = privateHistory(messages, reviewSecrets(config)).messages;
  return { ...metadata, mode: free ? 'free' : 'script', ordinal, clean, inputHash: historyHash(clean) };
}

export function confirmedTrace(meta, trace) {
  if (typeof trace?.id !== 'string' || !uuid.test(trace.id) || trace.pipeline !== 'genaius' ||
      trace.question !== meta.clean.at(-1).content || !['completed','failed'].includes(trace.status) ||
      !Number.isFinite(trace.elapsedMs) || trace.elapsedMs < 0) return false;
  if (meta.mode !== 'free') return true;
  const lexical = trace.steps?.find(step => step.id === 'lexical')?.input;
  return trace.turn === (meta.clean.length + 1) / 2 && trace.historyMessages === meta.clean.length - 1 &&
    lexical?.question === trace.question && JSON.stringify(lexical.history) === JSON.stringify(meta.clean.slice(0, -1));
}

// The next free turn must contain the same actual transcript the app retained, including any legacy pairs.
export function nextHistoryHash(meta, answer, config) {
  const [reply] = privateHistory([{ role: 'assistant', content: answer.trim() }], reviewSecrets(config)).messages;
  return historyHash([...meta.clean, reply].slice(-14));
}

export function inspectSlot(db, meta, messages) {
  if (db.prepare('SELECT 1 FROM removed_runs WHERE fingerprint=?').get(digest(meta.runId))) return denied('removed_run');
  const key = [meta.runId, meta.conversationId, meta.ordinal];
  const run = db.prepare('SELECT started_at,mode FROM runs WHERE id=?').get(meta.runId);
  if (run && (run.started_at !== meta.startedAt || run.mode !== meta.mode)) return denied('run_metadata_mismatch');
  if (meta.mode === 'free') {
    if (meta.ordinal > 1) {
      const prior = db.prepare('SELECT next_hash FROM requests WHERE run=? AND conversation=? AND ordinal=?')
        .get(meta.runId, meta.conversationId, meta.ordinal - 1);
      if (prior?.next_hash !== historyHash(meta.clean.slice(0, -1))) return denied('unconfirmed_history');
    }
  } else {
    // Existing scripted runs stored the digest of the exact reply returned to the device.
    const prior = db.prepare('SELECT ordinal,hash FROM replies WHERE run=? AND conversation=? AND ordinal<? ORDER BY ordinal').all(...key);
    if (prior.length !== meta.ordinal - 1 || prior.some((row, i) => row.ordinal !== i + 1 || row.hash !== digest(messages[2 * i + 1].content)))
      return denied('unconfirmed_history');
  }
  const slot = db.prepare('SELECT turn_id,input_hash,owner,lease_until FROM requests WHERE run=? AND conversation=? AND ordinal=?').get(...key);
  if (slot && (slot.turn_id !== meta.turnId || slot.input_hash !== meta.inputHash)) return denied('turn_metadata_mismatch');
  if (!slot && db.prepare('SELECT 1 FROM requests WHERE run=? AND conversation=? AND turn_id=?').get(meta.runId, meta.conversationId, meta.turnId))
    return denied('turn_metadata_mismatch');
  const completed = db.prepare('SELECT trace,hash FROM replies WHERE run=? AND conversation=? AND ordinal=?').get(...key);
  return { key, run, slot, completed };
}
