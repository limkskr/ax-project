import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PublicError } from '../errors.mjs';

const stages = ['lexical', 'hyde', 'semantic', 'bm25', 'union', 'dense1', 'dense2', 'rrf', 'judge', 'answer'];
export const elapsed = start => Math.round((performance.now() - start) * 100) / 100;
export function publicDetails(error) {
  return { code: error.code, message: error.message,
    ...(error.upstreamStatus && { upstreamStatus: error.upstreamStatus }),
    ...(error.quota && { quota: error.quota }),
    ...(error.quotaCounts && { quotaCounts: error.quotaCounts }),
    ...(Number.isFinite(error.retryAfterMs) && { retryAfterMs: error.retryAfterMs }),
    ...(error.rateLimits && { rateLimits: error.rateLimits }) };
}

export function safeError(error, stage, signal) {
  if (signal?.aborted && signal.reason?.name === 'TimeoutError')
    return new PublicError(504, 'TIMEOUT', 'GenAIus 실행 제한 시간에 도달했어요. 실행 기록에서 마지막 단계를 확인해 주세요.');
  if (signal?.aborted)
    return new PublicError(499, 'CANCELLED', '요청 연결이 종료되어 GenAIus 실행을 중단했어요.');
  if (error instanceof PublicError) return error;
  if (stage === 'bm25') return new PublicError(503, 'GENAIUS_INDEX', '학교 공지 검색 색인을 열거나 조회하지 못했어요. 수집본과 색인을 확인해 주세요.');
  if (stage.startsWith('dense')) return new PublicError(503, 'GENAIUS_EMBEDDING', '로컬 임베딩 모델로 후보 순위를 계산하지 못했어요. 모델 파일과 실행기를 확인해 주세요.');
  return new PublicError(502, 'PROVIDER_ERROR', 'GenAIus 모델 요청을 처리하지 못했어요. 모델 서버 연결을 확인해 주세요.');
}

export function beginRun(messages, signal, onProgress) {
  const start = performance.now();
  const trace = { id: randomUUID(), pipeline: 'genaius', status: 'running', question: messages.at(-1).content,
    turn: (messages.length + 1) / 2, historyMessages: messages.length - 1,
    startedAt: new Date().toISOString(), steps: stages.map(id => ({ id, status: 'pending', elapsedMs: null })) };
  const get = id => trace.steps.find(step => step.id === id);
  const starts = new Map(), activity = new Map();
  let revision = 0;
  // Live readers get timing and state only. Prompts, raw inputs, model output and evidence stay in the final trace.
  function publish() {
    if (!onProgress) return;
    const steps = trace.steps.map(({ id, status, startedAt, finishedAt, elapsedMs }) => ({
      id, status, ...(startedAt && { startedAt }), ...(finishedAt && { finishedAt }),
      elapsedMs: status === 'running' ? elapsed(starts.get(id)) : elapsedMs,
      ...(status === 'running' && activity.get(id)),
    }));
    const snapshot = { traceId: trace.id, revision: ++revision, status: trace.status, startedAt: trace.startedAt,
      updatedAt: new Date().toISOString(), ...(trace.finishedAt && { finishedAt: trace.finishedAt }),
      elapsedMs: trace.elapsedMs ?? elapsed(start), steps };
    try { onProgress(snapshot); } catch { /* A disconnected observer must not interrupt the answer. */ }
  }
  const heartbeat = onProgress && setInterval(publish, 12000);
  heartbeat?.unref?.();
  publish();
  function stageActivity(step, detail) {
    if (!onProgress) return;
    activity.set(step.id, { ...detail, ...(step.id === 'judge' && { batches: step.settings.batchCount }) });
    publish();
  }
  function skip(ids, reason) {
    for (const id of ids) {
      const step = get(id);
      if (step?.status === 'pending') Object.assign(step, { status: 'skipped', reason });
    }
    publish();
  }
  async function stage(id, details, work) {
    if (signal.aborted) throw safeError(signal.reason, id, signal);
    const step = Object.assign(get(id), details);
    const begin = performance.now();
    starts.set(id, begin);
    step.status = 'running';
    step.startedAt = new Date().toISOString();
    publish();
    try {
      const result = await work(step);
      signal.throwIfAborted();
      step.status = 'completed';
      return result;
    } catch (error) {
      const safe = safeError(error, id, signal);
      step.status = 'failed';
      step.error = publicDetails(safe);
      throw safe;
    } finally {
      step.finishedAt = new Date().toISOString();
      step.elapsedMs = elapsed(begin);
      publish();
    }
  }
  function finish(error) {
    clearInterval(heartbeat);
    trace.status = error ? 'failed' : 'completed';
    for (const step of trace.steps) {
      if (step.status === 'pending') {
        step.status = 'skipped';
        step.reason = error ? '이전 단계에서 실행이 중단되었습니다.' : '전달된 검색 후보가 없습니다.';
      }
    }
    trace.finishedAt = new Date().toISOString();
    trace.elapsedMs = elapsed(start);
    publish();
  }
  return { trace, stage, skip, finish, stageActivity };
}

export function isLoopback(address) {
  return address === '::1' || address?.startsWith('127.') || address?.startsWith('::ffff:127.');
}

export async function archiveRun(directory, trace) {
  if (!directory) return;
  const file = join(directory, trace.id + '.json');
  const temp = file + '.tmp';
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const archive = { status: 'saved' };
    await writeFile(temp, JSON.stringify({ ...trace, archive }), { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
    trace.archive = archive;
  } catch {
    await unlink(temp).catch(() => {});
    trace.archive = { status: 'failed', message: '서버의 전용 검수 폴더에 기록을 저장하지 못했어요.' };
  }
}

export async function readRun(directory, id) {
  if (!directory || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(id)) return null;
  try { return JSON.parse(await readFile(join(directory, id + '.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
