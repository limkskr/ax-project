import { PublicError } from './errors.mjs';
import { reviewSecrets } from './genaius/privacy.mjs';

function usageOf(usage) {
  if (!usage) return undefined;
  return Object.fromEntries(['prompt_tokens', 'completion_tokens', 'total_tokens']
    .filter(key => Number.isSafeInteger(usage[key])).map(key => [key, usage[key]]));
}

function limitsOf(headers, secrets) {
  const names = ['x-ratelimit-limit-requests', 'x-ratelimit-remaining-requests',
    'x-ratelimit-reset-requests', 'x-ratelimit-limit-tokens', 'x-ratelimit-remaining-tokens',
    'x-ratelimit-reset-tokens', 'retry-after'];
  return Object.fromEntries(names.flatMap(key => {
    const value = headers.get(key);
    return value && /^[\d\w.: +,-]{1,80}$/.test(value) && !secrets.some(secret => value.includes(secret)) ? [[key, value]] : [];
  }));
}

function providerError(status) {
  if (status === 429) return new PublicError(429, 'RATE_LIMIT', '모델 사용 한도에 도달했어요. 잠시 후 다시 시도해 주세요.');
  if (status === 401 || status === 403) return new PublicError(503, 'AUTH_ERROR', '서버의 모델 API 키 또는 접근 권한을 확인해 주세요.');
  if (status === 413) return new PublicError(502, 'PROVIDER_INPUT_LIMIT', '모델의 요청당 입력 한도를 초과했어요.');
  return new PublicError(502, 'PROVIDER_ERROR', 'AI 서비스가 응답하지 못했어요. 잠시 후 다시 시도해 주세요.');
}

function compatibleEndpoint(baseUrl, local) {
  try {
    const url = new URL(baseUrl);
    const allowed = local
      ? url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
      : url.protocol === 'https:';
    if (allowed && !url.username && !url.password && !/[?#]/.test(url.href))
      return url.href.replace(/\/+$/, '') + '/chat/completions';
  } catch {}
}

function publicModel(value, secrets) {
  if (typeof value === 'string' && value.trim() && value.length <= 256 && !secrets.some(secret => value.includes(secret))) return value;
}

// Only the explicit public fields are used in health and traces.
export function chatProvider(config, provider = 'groq') {
  let model, endpoint, apiKey;
  let tokenField = 'max_tokens', responseFormat = 'json_object';
  switch (provider) {
    case 'groq':
      model = config.model;
      endpoint = 'https://api.groq.com/openai/v1/chat/completions';
      apiKey = config.apiKey;
      tokenField = 'max_completion_tokens';
      break;
    case 'local':
      model = config.genaiusLocalModel;
      endpoint = compatibleEndpoint(config.genaiusLocalBaseUrl, true);
      break;
    case 'openai-compatible':
      model = publicModel(config.genaiusRemoteModel, reviewSecrets(config));
      endpoint = compatibleEndpoint(config.genaiusRemoteBaseUrl, false);
      apiKey = config.genaiusRemoteApiKey;
      tokenField = config.genaiusRemoteTokenField ?? 'max_tokens';
      responseFormat = config.genaiusRemoteResponseFormat ?? 'json_object';
      if (!['max_tokens', 'max_completion_tokens'].includes(tokenField)) tokenField = undefined;
      if (!['json_object', 'prompt'].includes(responseFormat)) responseFormat = undefined;
      break;
    default:
      provider = 'unknown';
  }
  const configured = Boolean(model && endpoint && tokenField && responseFormat && (provider !== 'groq' || apiKey));
  return { provider, model, endpoint, apiKey, tokenField, responseFormat, configured };
}

export async function requestChatCompletion(config, messages, fetchImpl, signal, options = {}) {
  const { provider, model, endpoint, apiKey, tokenField, responseFormat, configured } = chatProvider(config, options.provider);
  if (!configured) throw new PublicError(503, 'NOT_CONFIGURED', '서버의 모델 제공자 설정을 확인해 주세요.');
  const maxTokens = options.maxCompletionTokens ?? 512;
  const response = await fetchImpl(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(apiKey && { Authorization: `Bearer ${apiKey}` }) },
    signal, redirect: 'error',
    body: JSON.stringify({ model, messages, [tokenField]: maxTokens, ...(provider === 'groq' && { reasoning_effort: 'none' }),
      temperature: options.temperature ?? 0.7, stream: false,
      ...(options.jsonObject && responseFormat === 'json_object' && { response_format: { type: 'json_object' } }) }),
  });
  const secrets = reviewSecrets(config);
  const rateLimits = limitsOf(response.headers, secrets);
  if (!response.ok) {
    const error = providerError(response.status);
    error.upstreamStatus = response.status;
    error.rateLimits = rateLimits;
    if (response.status === 429) {
      // Only extract the quota class and numeric wait hint. The original error can contain account IDs or prompts.
      const details = await response.json().catch(() => ({}));
      const note = typeof details?.error?.message === 'string' ? details.error.message : '';
      error.quota = note.match(/\b(?:[IO]?TP[MD]|RP[MD])\b/i)?.[0].toUpperCase();
      const counts = note.match(/\bLimit\s+([\d,]+),\s*Used\s+([\d,]+),\s*Requested\s+([\d,]+)/i);
      if (counts) error.quotaCounts = Object.fromEntries(['limit', 'used', 'requested']
        .map((key, i) => [key, Number(counts[i + 1].replaceAll(',', ''))]));
      const wait = note.match(/try again in\s+((?:\d+(?:\.\d+)?(?:ms|h|m|s)\s*)+)(?![a-z])/i)?.[1];
      if (wait) {
        const units = { ms: 1, s: 1000, m: 60000, h: 3600000 };
        const parts = [...wait.toLowerCase().matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)];
        error.retryAfterMs = Math.ceil(parts.reduce((total, [, n, unit]) => total + Number(n) * units[unit], 0));
      }
      const seconds = Number(rateLimits['retry-after']);
      if (Number.isFinite(seconds) && seconds >= 0) error.retryAfterMs = Math.max(error.retryAfterMs || 0, Math.ceil(seconds * 1000));
    } else {
      await response.body?.cancel();
    }
    throw error;
  }
  const data = await response.json();
  const choice = data.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content !== 'string' || secrets.some(secret => content.includes(secret)))
    throw new PublicError(502, 'PROVIDER_ERROR', 'AI 답변을 받지 못했어요. 다시 시도해 주세요.');
  // The provider may return private reasoning in a sibling field. Only the answer content is consumed.
  return { content, model: publicModel(data.model, secrets),
    finishReason: ['stop', 'length', 'tool_calls', 'content_filter'].includes(choice.finish_reason) ? choice.finish_reason : undefined,
    usage: usageOf(data.usage), rateLimits };
}

export { requestChatCompletion as requestGroq };
