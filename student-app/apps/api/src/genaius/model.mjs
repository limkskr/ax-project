import { setTimeout as delay } from 'node:timers/promises';
import { chatProvider, requestChatCompletion } from '../groq.mjs';
import { PublicError } from '../errors.mjs';
import { elapsed, publicDetails, safeError } from './trace.mjs';

const tokenLimits = { lexical: 640, hyde: 900, semantic: 320, judge: 1200, answer: 1500 };

export function modelSettings(config, id) {
  const { provider, model, responseFormat, tokenField } = chatProvider(config, config.genaiusProvider);
  return { provider, requestedModel: model, maxCompletionTokens: tokenLimits[id], temperature: 0, responseFormat,
    ...(provider === 'openai-compatible' && { tokenField }),
    ...(provider === 'groq' && { reasoningEffort: 'none' }), history: 'all_prior_messages_in_order' };
}

export function invalidOutput(message) {
  throw new PublicError(502, 'GENAIUS_MODEL_FORMAT', message);
}

const repair = '직전 호출의 JSON 검증에 실패했습니다. 처음부터 새로 답하고, 지정한 필드·개수·자료형·문단 ref를 그대로 사용하세요. 인용은 선택한 문단 본문의 연속된 구절을 복사하세요.';

export async function modelJson({ config, fetchImpl, signal, deadline, onActivity }, step, input, validate, batch = 1) {
  const settings = step.settings;
  const calls = (step.calls ??= []);
  let correction = '';
  let quotaRetries = 0;
  let partialQueries = [];
  let lexicalRepairs = 0;
  let attempt = 0;
  for (;;) {
    signal.throwIfAborted();
    const instruction = step.prompt + (correction ? '\n' + correction : '');
    const begin = performance.now();
    const call = { batch, requestSent: false, startedAt: new Date().toISOString(), ...(correction && { extraInstruction: correction }) };
    calls.push(call);
    let waitMs;
    try {
      const dispatch = (url, options) => {
        call.requestSent = true;
        onActivity?.(step, { phase: correction ? 'repair' : 'model', attempt: ++attempt, ...(step.id === 'judge' && { batch }) });
        return fetchImpl(url, options);
      };
      const requestInput = step.id === 'lexical' && lexicalRepairs
        ? { ...input, existingQueries: partialQueries, additionalQueriesNeeded: 10 - partialQueries.length }
        : input;
      if (requestInput !== input) call.repairInput = { existingQueries: partialQueries, additionalQueriesNeeded: 10 - partialQueries.length };
      const result = await requestChatCompletion(config, [
        { role: 'system', content: instruction }, { role: 'user', content: JSON.stringify(requestInput) },
      ], dispatch, signal, { ...settings, jsonObject: true });
      if (result.model) {
        step.model = result.model;
        call.model = result.model;
      } else delete step.model; // A repair or later batch can omit the upstream model ID.
      Object.assign(call, { usage: result.usage, rateLimits: result.rateLimits, finishReason: result.finishReason });
      if (result.finishReason === 'length') invalidOutput('모델 출력 길이 한도에서 JSON이 잘렸어요.');
      if (/<\/?(?:think|analysis|reasoning)(?:\s[^>]*)?>/iu.test(result.content))
        invalidOutput('모델이 지정한 공개 답변 형식 외의 내용을 반환했어요.');
      let parsed;
      try { parsed = JSON.parse(result.content); }
      catch { invalidOutput('모델이 읽을 수 있는 JSON 객체를 반환하지 않았어요.'); }
      const value = step.id === 'lexical' ? validate(parsed, partialQueries) : validate(parsed);
      call.status = 'completed';
      return value;
    } catch (error) {
      const safe = safeError(error, step.id, signal);
      call.status = 'failed';
      call.error = publicDetails(safe);
      // Some 429 responses omit Retry-After even when the next request can succeed.
      const dailyLimit = ['TPD', 'ITPD', 'OTPD', 'RPD'].includes(safe.quota);
      const retryDelay = safe.retryAfterMs ?? 4000 * 2 ** quotaRetries;
      // A busy minute can yield several successive Retry-After estimates for the same batch.
      const retryLimit = safe.retryAfterMs > 0 ? 8 : 3;
      if (safe.code === 'RATE_LIMIT' && !dailyLimit && quotaRetries < retryLimit
        && performance.now() + retryDelay + 1000 < deadline) {
        quotaRetries++;
        waitMs = retryDelay + 250;
      } else if (step.id === 'lexical' && Array.isArray(error.partialQueries) && lexicalRepairs < 2) {
        partialQueries = error.partialQueries;
        lexicalRepairs++;
        correction = `추가 검색어 요청입니다. existingQueries는 이미 확보된 검색어입니다. 이번 응답의 queries에는 기존 표현을 반복하지 말고 새로운 검색어 ${10 - partialQueries.length}개만 작성하세요. 학교 시스템 메뉴명·담당 부서·접수 상태 등 질문과 관련된 다른 표현도 고려하세요. 서버가 이전 검색어와 합칩니다.`;
      } else if (['GENAIUS_MODEL_FORMAT', 'GENAIUS_CITATION'].includes(safe.code) && !correction) {
        correction = repair + ' 검증 메시지: ' + safe.message;
      } else {
        throw safe;
      }
    } finally {
      call.elapsedMs = elapsed(begin);
      call.finishedAt = new Date().toISOString();
    }
    if (waitMs) {
      const before = performance.now();
      onActivity?.(step, { phase: 'rate_limit', attempt, ...(step.id === 'judge' && { batch }),
        retryAt: new Date(Date.now() + waitMs).toISOString() });
      try { await delay(waitMs, undefined, { signal }); }
      finally { call.waitMs = elapsed(before); }
    }
  }
}
