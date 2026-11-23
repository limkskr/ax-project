import { randomBytes } from 'node:crypto';

// A new bearer capability is issued for each attempt, including manual retries.
// This local store contains no questions, answers, account details or prompts.
export function createProgressTickets({ now = Date.now, capacity = 256 } = {}) {
  const tickets = new Map();
  function lookup(token) {
    const record = tickets.get(token);
    if (record && record.expires > now()) return record;
    if (record) tickets.delete(token);
  }
  function issue() {
    for (const key of tickets.keys()) lookup(key);
    if (tickets.size >= capacity) return null;
    const token = randomBytes(32).toString('base64url');
    tickets.set(token, { expires: now() + 90000, bound: false, progress: null });
    return token;
  }
  function bind(token) {
    const record = lookup(token);
    if (!record || record.bound) return;
    record.bound = true;
    return progress => {
      record.progress = progress;
      record.expires = now() + (progress.status === 'running' ? 360000 : 90000);
    };
  }
  return { issue, bind, read: token => lookup(token)?.progress };
}

const destination = 'https://kit-professor-ai-review.legendimgod.chatgpt.site/api/rag-evaluation/progress';

// Transient status is coalesced per attempt. The durable final trace has its own acknowledged outbox.
export function createProgressReporter({ fetchImpl = fetch, spacingMs = 1000, retryMs = 2000 } = {}) {
  const shutdown = new AbortController();
  function watch(meta, config) {
    if (shutdown.signal.aborted || !config.genaiusReviewToken || !config.genaiusReviewWriteKey || meta.status) return;
    const { benchmarkId, mode, runId, startedAt, conversationId, turnId, ordinal } = meta;
    const envelope = { schemaVersion: 1, benchmarkId, mode, runId, startedAt, conversationId, turnId, ordinal,
      question: meta.clean.at(-1).content };
    let latest, timer, busy = false, notBefore = 0, terminalSince = 0;
    function schedule() {
      if (busy || timer || !latest || shutdown.signal.aborted) return;
      timer = setTimeout(flush, Math.max(0, notBefore - Date.now()));
      timer.unref();
    }
    async function flush() {
      timer = undefined;
      if (shutdown.signal.aborted) return;
      const progress = latest;
      latest = undefined;
      busy = true;
      try {
        const response = await fetchImpl(destination, { method: 'POST', redirect: 'error',
          signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(4500)]),
          headers: { 'Content-Type': 'application/json', 'OAI-Sites-Authorization': 'Bearer ' + config.genaiusReviewToken,
            Authorization: 'Bearer ' + config.genaiusReviewWriteKey },
          body: JSON.stringify({ ...envelope, progress }) });
        await response.body?.cancel();
        if (!response.ok) throw new Error('Live update not acknowledged');
        notBefore = Date.now() + spacingMs;
      } catch {
        // A newer snapshot supersedes a lost one. The final record is still delivered by review-sync.
        if (!latest && (!terminalSince || Date.now() - terminalSince < 30000)) latest = progress;
        notBefore = Date.now() + retryMs;
      } finally {
        busy = false;
        schedule();
      }
    }
    return progress => {
      if (shutdown.signal.aborted) return;
      latest = progress;
      if (progress.status !== 'running') terminalSince = Date.now();
      schedule();
    };
  }
  return { watch, close: () => shutdown.abort() };
}
