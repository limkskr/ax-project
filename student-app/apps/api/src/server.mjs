import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadConfig } from './config.mjs';
import { chatProvider } from './groq.mjs';
import { PublicError, prepareChat, completeChat } from './chat.mjs';
import { isLoopback, publicDetails, readRun } from './genaius/trace.mjs';
import { indexReadiness } from './genaius/index-health.mjs';
import { createReviewSync } from './genaius/review-sync.mjs';
import { createProgressTickets } from './genaius/progress.mjs';

export function allowedOrigin(origin, localAddress, publicOrigin = process.env.API_PUBLIC_ORIGIN) {
  if (!origin) return true;
  if (publicOrigin) return origin === publicOrigin;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:') return false;
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return true;
    const address = localAddress?.replace(/^::ffff:/, '');
    const privateLan = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address);
    return privateLan && url.port === '8081' && url.hostname === address;
  }
  catch { return false; }
}
function localHost(host) {
  try { return ['127.0.0.1', '[::1]', 'localhost'].includes(new URL('http://' + host).hostname); }
  catch { return false; }
}
function reviewError(status) {
  let error;
  if (status.status === 'busy') error = new PublicError(429, 'BUSY', '같은 질문의 답변을 처리하고 있어요. 잠시 후 다시 시도해 주세요.');
  else if (status.status === 'unavailable') error = new PublicError(503, 'REVIEW_UNAVAILABLE', '검수 기록을 저장할 수 없어요. 잠시 후 같은 질문으로 다시 시도해 주세요.');
  else if (['free_mismatch', 'script_mismatch', 'pipeline_mismatch'].includes(status.reason))
    error = new PublicError(400, 'INVALID_EVALUATION', '질문과 대화방의 실행 정보가 일치하지 않아요.');
  else error = new PublicError(409, 'REVIEW_CONFLICT', '이 방에 저장된 질문이나 이전 답변과 대화 이력이 일치하지 않아요.');
  error.reviewSync = status;
  return error;
}
function readJson(request) {
  return new Promise((resolveBody, reject) => {
    const tooLarge = () => new PublicError(413, 'TOO_LARGE', '질문 내용이 너무 커요. 내용을 줄여 주세요.');
    const maxBytes = 256 * 1024;
    if (Number(request.headers['content-length']) > maxBytes) { request.resume(); reject(tooLarge()); return; }
    const chunks = []; let size = 0; let overflow = false;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) { if (!overflow) reject(tooLarge()); overflow = true; chunks.length = 0; }
      else if (!overflow) chunks.push(chunk);
    });
    request.on('error', reject);
    request.on('end', () => {
      if (overflow) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (size > 65536 && body?.pipeline !== 'genaius') { reject(tooLarge()); return; }
        resolveBody(body);
      }
      catch { reject(new PublicError(400, 'INVALID_REQUEST', '질문 형식을 확인해 주세요.')); }
    });
  });
}
export function createApiServer({ getConfig = loadConfig, fetchImpl = fetch, retrieval, checkGenaiusIndex = indexReadiness,
  reviewPublisher = createReviewSync({ getConfig }) } = {}) {
  let activeRequests = 0;
  const tickets = createProgressTickets();
  const server = createServer(async (request, response) => {
    const send = (status, data) => { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(data)); };
    try {
      const origin = request.headers.origin;
      if (!allowedOrigin(origin, request.socket.localAddress)) throw new PublicError(403, 'FORBIDDEN_ORIGIN', '허용되지 않은 앱 주소입니다.');
      if (origin) { response.setHeader('Access-Control-Allow-Origin', origin); response.setHeader('Vary', 'Origin'); }
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-GenAIus-Progress');
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
      if (request.url === '/api/genaius/progress') {
        if (request.method === 'POST') {
          const token = tickets.issue();
          send(token ? 201 : 503, token ? { token } : { error: { code: 'PROGRESS_BUSY' } });
        } else if (request.method === 'GET') {
          const progress = tickets.read(request.headers['x-genaius-progress']);
          send(progress === undefined ? 404 : 200, progress === undefined ? { error: { code: 'PROGRESS_NOT_FOUND' } } : { progress });
        } else send(405, { error: { code: 'METHOD_NOT_ALLOWED' } });
        return;
      }
      if (request.method === 'GET' && request.url === '/api/health') {
        const config = getConfig();
        const address = server.address()?.address;
        const network = !address || address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.') ? 'loopback' : 'lan';
        const index = await checkGenaiusIndex();
        const { provider, model, configured: modelConfigured } = chatProvider(config, config.genaiusProvider);
        send(200, { service: 'kit-professor-ai-api', network, configured: !!config.apiKey,
          modelConfigured: !!config.apiKey, provider: 'groq', model: config.model, mode: 'groq-only', knowledgeConnected: false,
          pipelines: { genaius: { provider, model, modelConfigured, knowledgeConnected: index.ready,
            configured: modelConfigured && index.ready, indexReady: index.ready, index, maxTurns: 8 } } }); return;
      }
      const traceId = request.method === 'GET' && request.url?.match(/^\/api\/genaius\/traces\/([a-f\d-]{36})$/i)?.[1];
      if (traceId && isLoopback(request.socket.remoteAddress) && localHost(request.headers.host) && !origin) {
        const trace = await readRun(getConfig().genaiusTraceDir, traceId);
        if (trace) { send(200, trace); return; }
      }
      if (request.method !== 'POST' || request.url !== '/api/chat') { send(404, { error: { code: 'NOT_FOUND', message: '요청 주소를 확인해 주세요.' } }); return; }
      if (!request.headers['content-type']?.startsWith('application/json')) throw new PublicError(415, 'INVALID_CONTENT_TYPE', 'JSON 형식으로 질문을 보내 주세요.');
      const input = await readJson(request);
      const messages = prepareChat(input);
      const evaluation = input.evaluation;
      if (evaluation !== undefined && messages.pipeline !== 'genaius')
        throw reviewError({ status: 'not_eligible', reason: 'pipeline_mismatch' });
      // Fixed scripts require the original catalog text. Free turns use the same trimmed input as the model.
      const reviewMessages = evaluation?.mode === 'free' ? messages.messages : input.messages;
      const config = getConfig();
      if (activeRequests >= 2) throw new PublicError(429, 'BUSY', '다른 답변을 처리하고 있어요. 잠시 후 다시 시도해 주세요.');
      activeRequests++;
      const controller = new AbortController();
      const onClose = () => { if (!response.writableEnded) controller.abort(); };
      response.once('close', onClose);
      let reservation;
      try {
        if (evaluation !== undefined) {
          reservation = await reviewPublisher.begin(evaluation, reviewMessages, config);
          if (reservation.status === 'replay') {
            if (!response.destroyed) send(200, reservation.result);
            return;
          }
          if (reservation.status !== 'ready') throw reviewError(reservation);
        }
        const local = messages.pipeline === 'genaius' && tickets.bind(request.headers['x-genaius-progress']);
        const remote = reservation?.owner && reviewPublisher.watch?.(evaluation, reviewMessages, config);
        const onProgress = local || remote ? snapshot => { local?.(snapshot); remote?.(snapshot); } : undefined;
        const result = await completeChat(config, messages, fetchImpl, { retrieval, signal: controller.signal, onProgress,
          archiveDirectory: isLoopback(request.socket.remoteAddress) ? config.genaiusTraceDir : undefined });
        if (evaluation !== undefined) result.reviewSync = await reviewPublisher.record(evaluation, reviewMessages, result, undefined, reservation.owner, config)
          .catch(() => ({ status: 'unavailable', reason: 'local_storage' }));
        if (!response.destroyed) send(200, result);
      } catch (error) {
        if (evaluation !== undefined && error instanceof PublicError && error.trace)
          error.reviewSync = await reviewPublisher.record(evaluation, reviewMessages, undefined, error, reservation.owner, config)
            .catch(() => ({ status: 'unavailable', reason: 'local_storage' }));
        throw error;
      } finally {
        response.off('close', onClose); activeRequests--;
        if (reservation?.owner) await reviewPublisher.release(reservation.owner).catch(() => {});
      }
    } catch (error) {
      const safe = error instanceof PublicError ? error : new PublicError(500, 'SERVER_ERROR', '서버에서 요청을 처리하지 못했어요. 다시 시도해 주세요.');
      if (!response.headersSent && !response.destroyed) send(safe.status, { error: publicDetails(safe),
        ...(safe.trace && { trace: safe.trace }), ...(safe.reviewSync && { reviewSync: safe.reviewSync }) });
    }
  });
  server.once('listening', () => reviewPublisher.start());
  server.once('close', () => { void reviewPublisher.close().catch(() => {}); });
  server.requestTimeout = 15000;
  return server;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { host, port } = loadConfig();
  const server = createApiServer();
  server.on('error', () => { console.error(`API 서버를 시작하지 못했습니다. 포트 ${port}을 확인해 주세요.`); process.exitCode = 1; });
  server.listen(port, host, () => console.log(`교수AI API: http://${host}:${port} (키 값은 로그에 표시하지 않습니다)`));
}
