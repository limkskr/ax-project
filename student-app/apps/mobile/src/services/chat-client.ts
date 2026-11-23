import { isTrace } from '../evaluation/types';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { ChatError, hasReviewReceipt, type ChatTransport } from '../domain/chat';
import { readReviewSync } from '../domain/session';
import { resolveApiUrl } from './api-url';
import { parseSources, parseSearchInfo } from '../domain/sources';
import { progressHeaders, sendWithProgress } from './progress-feed';

function apiUrl() {
  return resolveApiUrl({
    platform: Platform.OS,
    hostUri: Constants.expoConfig?.hostUri,
    webHostname: typeof window !== 'undefined' ? window.location?.hostname : undefined,
    override: process.env.EXPO_PUBLIC_API_URL,
  });
}
const errorMessages: Record<string, string> = {
  RATE_LIMIT:
    'Groq 사용 한도에 도달했어요. 잠시 후 다시 시도해 주세요. 하루 한도라면 초기화 후 이용할 수 있어요.',
  BUSY: '다른 답변을 처리하고 있어요. 잠시 후 다시 시도해 주세요.',
  NOT_CONFIGURED: '서버의 Groq API 키를 설정해 주세요.',
  AUTH_ERROR: '서버의 Groq API 키 또는 접근 권한을 확인해 주세요.',
  TIMEOUT: '답변 시간이 길어지고 있어요. 다시 시도해 주세요.',
  REVIEW_UNAVAILABLE: '검수 기록을 저장할 수 없어요. 같은 질문을 다시 보내 주세요.',
  INVALID_EVALUATION: '대화방의 질문 정보가 맞지 않아요. 이 방을 다시 열어 주세요.',
  REVIEW_CONFLICT: '서버에 저장된 턴과 이 방의 대화 기록이 달라요. 대화방을 다시 열어 확인해 주세요.',
};
async function request(path: string, timeoutMs: number, body?: unknown, token?: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(apiUrl() + path, {
      method: body === undefined ? 'GET' : 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...progressHeaders(token) },
      ...(token && { redirect: 'error' }),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    if (!response.ok) {
      const trace = isTrace(data.trace) ? data.trace : undefined;
      const message =
        errorMessages[data.error?.code] ||
        (trace && typeof data.error?.message === 'string'
          ? data.error.message
          : 'AI 답변을 받지 못했어요. 잠시 후 다시 시도해 주세요.');
      throw new ChatError(message, trace, readReviewSync(data.reviewSync));
    }
    return data;
  } catch (error) {
    if (error instanceof ChatError) throw error;
    throw new ChatError(
      controller.signal.aborted
        ? errorMessages.TIMEOUT
        : 'AI 서버에 연결하지 못했어요. 서버 실행과 네트워크를 확인해 주세요.',
    );
  } finally {
    clearTimeout(timer);
  }
}
export const chatTransport: ChatTransport = async (body, reportProgress) => {
  const data = await sendWithProgress(apiUrl(), token => request('/api/chat', 330000, body, token), reportProgress);
  if (typeof data.reply !== 'string' || !data.reply.trim() || typeof data.model !== 'string')
    throw new ChatError('AI 답변을 읽지 못했어요. 다시 시도해 주세요.');
  if (!isTrace(data.trace) || data.trace.status !== 'completed') {
    throw new ChatError('서버가 이 답변의 GenAIus 실행 기록을 반환하지 않았어요. API 연결을 확인해 주세요.');
  }
  const receipt = readReviewSync(data.reviewSync);
  const reviewSync =
    hasReviewReceipt(receipt) || receipt?.status === 'not_eligible'
      ? receipt
      : { status: 'unavailable', reason: receipt?.reason ?? 'missing_receipt' };
  return {
    reply: data.reply,
    model: data.model,
    ...(body.evaluation && { reviewSync }),
    trace: data.trace,
    ...(data.sources !== undefined ? { sources: parseSources(data.sources) } : {}),
    ...(data.search !== undefined ? { search: parseSearchInfo(data.search) } : {}),
  };
};
export async function checkApiHealth(): Promise<boolean> {
  return (await request('/api/health', 5000)).pipelines?.genaius?.configured === true;
}
