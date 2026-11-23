import { createElement, type ComponentProps, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { getProfessor } from '../catalog';
import type { TurnProgress } from '../domain/progress';
import type { ChatMessage } from '../domain/types';
import { ChatMessages } from './ChatMessages';

vi.mock('react-native', () => vi.importActual('react-native-web'));
vi.mock('expo-router', () => ({ Link: ({ href, target, rel, children }: ComponentProps<'a'>) =>
  createElement('a', { href, target, rel }, children) }));
vi.mock('./ProfessorAvatar', () => ({ ProfessorAvatar: () => null }));
vi.mock('./AnswerContent', () => ({ AnswerContent: () => null }));
vi.mock('./AnswerSources', () => ({ AnswerSources: () => null }));

const pendingQuestion: ChatMessage = { id: 'question-1', role: 'user', content: '질문', createdAt: 1, status: 'pending',
  review: { turnId: 'question-1', ordinal: 1 } };
const { renderToStaticMarkup } = await vi.importActual<{ renderToStaticMarkup(element: ReactElement): string }>('react-dom/server');
function render(progress: TurnProgress, message = pendingQuestion, liveReviewHref?: string) {
  return renderToStaticMarkup(createElement(ChatMessages, {
    messages: [message], professor: getProfessor('ai-001')!, pending: message.status === 'pending',
    progress, liveReviewHref, onRetry: () => {},
  }));
}
const attempt: TurnProgress = { messageId: 'question-1', attemptId: 'attempt', connection: 'submitting' };

describe('chat execution timeline', () => {
  it('lists all observed stages in order by default and distinguishes the active and queued encoder paths', () => {
    const html = render({ ...attempt, connection: 'live', observedAt: Date.now(), timeline: {
      traceId: 'trace', status: 'running', elapsedMs: 12000, steps: [
        { id: 'lexical', status: 'completed', elapsedMs: 204 }, { id: 'hyde', status: 'completed', elapsedMs: 311 },
        { id: 'union', status: 'completed', elapsedMs: 4 },
        { id: 'dense1', status: 'running', elapsedMs: null, phase: 'encoding' },
        { id: 'dense2', status: 'running', elapsedMs: null, phase: 'encoder_queue' },
        { id: 'answer', status: 'pending', elapsedMs: null },
      ],
    } });
    expect(html).toMatch(/키워드 검색어 만들기.*HyDE.*후보 문단 합치기.*임베딩 1.*질문 벡터 생성.*임베딩 2.*인코더 대기/s);
    expect(html).toContain('병렬');
    expect(html).not.toContain('최종 답변 작성');
    expect(html).toContain('대기 단계');
    expect(html).toContain('aria-expanded="true"');
  });
  it('shows reported batch, provider wait and retry time without treating the stage as complete', () => {
    const html = render({ ...attempt, connection: 'live', observedAt: Date.now(), timeline: {
      traceId: 'trace', status: 'running', startedAt: '2026-11-23T00:00:00Z', elapsedMs: 12000, steps: [
        { id: 'judge', status: 'running', elapsedMs: null, batch: 2, batches: 5, phase: 'rate_limit',
          retryAt: '2026-11-23T00:00:15Z', attempt: 2 },
      ],
    } });
    expect(html).toContain('2/5묶음');
    expect(html).toContain('호출 한도');
    expect(html).toContain('3초');
    expect(html).toContain('2번째');
  });
  it('shows fresh submission, connection recovery and genuine failure as different states', () => {
    expect(render(attempt)).toContain('전송을 준비');
    expect(render({ ...attempt, connection: 'reconnecting' })).toContain('다시 연결');
    const failed = { ...pendingQuestion, status: 'failed' as const };
    const html = render({ ...attempt, connection: 'settled', timeline: {
      traceId: 'failed-trace', status: 'failed', elapsedMs: 180, steps: [
        { id: 'hyde', status: 'failed', elapsedMs: 175 }, { id: 'answer', status: 'skipped', elapsedMs: null },
      ],
    } }, failed);
    expect(html).toContain('HyDE');
    expect(html).toContain('다시 보내기');
    expect(html).toContain('건너뜀');
    expect(html).toContain('aria-expanded="false"');
    expect(render({ ...attempt, messageId: 'another-turn', connection: 'reconnecting' })).not.toContain('다시 연결');
  });
  it('offers the turn-specific live review link before a receipt arrives and keeps the original chat open', () => {
    const url = 'https://review.invalid/rag-evaluation/dialogues?run=run-1&conversation=room-1&turn=1&tab=pipeline';
    const html = render(attempt, pendingQuestion, url);
    expect(html).toContain('검수 사이트에서 실시간으로 보기');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('tab=pipeline');
    expect(render(attempt, { ...pendingQuestion, status: 'complete' }, url)).not.toContain('실시간으로 보기');
    expect(render(attempt, { ...pendingQuestion, review: undefined }, url)).not.toContain('실시간으로 보기');
  });
});
