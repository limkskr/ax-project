import type { Trace } from '../evaluation/types';

export const stepInfo = {
  lexical: { title: '키워드 검색어 만들기', detail: '질문과 앞선 대화에서 공지 검색에 쓸 표현 10개를 만들어요.' },
  hyde: { title: 'HyDE 가상 문단 만들기', detail: '공지에 쓰일 법한 문단을 작성해 두 번째 검색에 사용해요.' },
  semantic: { title: '의미 검색 질문 만들기', detail: '앞선 대화에서 생략된 대상과 조건을 복원해 질문을 다시 써요.' },
  bm25: { title: 'BM25 문단 검색', detail: '키워드와 가상 문단으로 학교 공지와 첨부파일의 본문을 검색해요.' },
  union: { title: '후보 문단 합치기', detail: '두 검색 결과에서 같은 문단을 한 번만 남겨요.' },
  dense1: { title: '임베딩 1 · 의미 순위 계산', detail: '첫 번째 모델이 질문의 의미와 가까운 순서로 후보 문단을 정렬해요.' },
  dense2: { title: '임베딩 2 · 의미 순위 계산', detail: '두 번째 모델이 같은 후보를 독립적으로 정렬해요.' },
  rrf: { title: 'RRF 순위 결합', detail: '두 모델의 순위를 합쳐 관련성을 판정할 상위 문단을 골라요.' },
  judge: { title: '근거 문단 판정', detail: '후보를 묶음별로 읽고 질문에 답할 근거가 있는지 판정해요.' },
  answer: { title: '최종 답변 작성', detail: '선택한 원문을 인용해 답하고, 근거가 부족하면 그 사실을 알려요.' },
};
export type StepId = keyof typeof stepInfo;
const orderedIds = Object.keys(stepInfo) as StepId[];
export type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
export type ProgressPhase = 'model' | 'repair' | 'rate_limit' | 'encoder_queue' | 'encoding' | 'scoring';
export type ProgressStep = {
  id: StepId; status: StepStatus; elapsedMs: number | null; startedAt?: string; finishedAt?: string;
  batch?: number; batches?: number; phase?: ProgressPhase; retryAt?: string; attempt?: number;
};
export type ProgressTimeline = {
  traceId: string; status: 'running' | 'completed' | 'failed'; elapsedMs: number; steps: ProgressStep[];
  startedAt?: string; finishedAt?: string; revision?: number;
};
export type ProgressSnapshot = ProgressTimeline & { revision: number; startedAt: string; updatedAt: string };
export type ExecutionSummary = Pick<ProgressTimeline, 'traceId' | 'elapsedMs' | 'steps'> & { status: 'completed' | 'failed' };
export type ProgressEvent =
  | { type: 'waiting' | 'unavailable' | 'reconnecting' }
  | { type: 'snapshot'; snapshot: ProgressSnapshot };
export type TurnProgress = {
  attemptId: string; messageId: string;
  connection: 'submitting' | 'waiting' | 'live' | 'reconnecting' | 'unavailable' | 'settled';
  timeline?: ProgressTimeline; observedAt?: number;
};

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const duration = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const positiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const timestamp = (v: unknown): v is string => typeof v === 'string' && v.length <= 64 && Number.isFinite(Date.parse(v));
function stepId(v: unknown): v is StepId { return typeof v === 'string' && Object.hasOwn(stepInfo, v); }
function stepStatus(v: unknown): v is StepStatus {
  return v === 'pending' || v === 'running' || v === 'completed' || v === 'failed' || v === 'skipped';
}
function phase(v: unknown): v is ProgressPhase {
  return v === 'model' || v === 'repair' || v === 'rate_limit' || v === 'encoder_queue' || v === 'encoding' || v === 'scoring';
}

// The full review trace can contain prompts and original passages. Only these display fields belong in chat progress.
function readSteps(value: unknown, final: boolean): ProgressStep[] | undefined {
  if (!Array.isArray(value) || value.length > orderedIds.length) return;
  const byId = new Map<StepId, ProgressStep>();
  for (const s of value) {
    if (!record(s) || !stepId(s.id) || byId.has(s.id) || !stepStatus(s.status) ||
      (s.elapsedMs !== null && !duration(s.elapsedMs)) || (final && (s.status === 'running' || s.status === 'pending'))) return;
    const step = { id: s.id, status: s.status, elapsedMs: s.elapsedMs };
    byId.set(s.id, final ? step : { ...step,
      ...(timestamp(s.startedAt) && { startedAt: s.startedAt }), ...(timestamp(s.finishedAt) && { finishedAt: s.finishedAt }),
      ...(positiveInt(s.batch) && { batch: s.batch }), ...(positiveInt(s.batches) && { batches: s.batches }),
      ...(positiveInt(s.attempt) && { attempt: s.attempt }), ...(timestamp(s.retryAt) && { retryAt: s.retryAt }),
      ...(phase(s.phase) && { phase: s.phase }),
    });
  }
  return orderedIds.flatMap(id => byId.get(id) ?? []);
}

export function readProgressSnapshot(v: unknown): ProgressSnapshot | undefined {
  if (!record(v) || typeof v.traceId !== 'string' || !v.traceId.trim() || v.traceId.length > 128 ||
    !duration(v.revision) || !Number.isSafeInteger(v.revision) || !duration(v.elapsedMs) ||
    !timestamp(v.startedAt) || !timestamp(v.updatedAt) ||
    (v.status !== 'running' && v.status !== 'completed' && v.status !== 'failed')) return;
  const status = v.status;
  const steps = readSteps(v.steps, status !== 'running');
  if (steps) return { traceId: v.traceId, status, revision: v.revision, startedAt: v.startedAt, updatedAt: v.updatedAt,
    ...(timestamp(v.finishedAt) && { finishedAt: v.finishedAt }), elapsedMs: v.elapsedMs, steps };
}

export function readExecutionSummary(v: unknown): ExecutionSummary | undefined {
  if (!record(v) || typeof v.traceId !== 'string' || !v.traceId.trim() || v.traceId.length > 128 ||
    (v.status !== 'completed' && v.status !== 'failed') || !duration(v.elapsedMs)) return;
  const steps = readSteps(v.steps, true);
  if (steps?.length) return { traceId: v.traceId, status: v.status, elapsedMs: v.elapsedMs, steps };
}

export function timelineFromTrace(trace: Trace): ExecutionSummary | undefined {
  return readExecutionSummary({ traceId: trace.id, status: trace.status, elapsedMs: trace.elapsedMs, steps: trace.steps });
}

export function acceptsSnapshot(last: ProgressTimeline | undefined, next: ProgressSnapshot) {
  return !last || (last.traceId === next.traceId && (last.revision ?? 0) <= next.revision);
}

export function receiveProgress(current: TurnProgress, event: ProgressEvent, now: number): TurnProgress {
  if (event.type !== 'snapshot') {
    if (event.type === current.connection || (event.type === 'waiting' && current.timeline)) return current;
    return { ...current, connection: event.type };
  }
  const next = event.snapshot, last = current.timeline;
  if (!acceptsSnapshot(last, next)) return current;
  if (last?.revision === next.revision) {
    return current.connection === 'live' ? current : { ...current, connection: 'live' };
  }
  return { ...current, connection: 'live', timeline: next, observedAt: now };
}
