import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';

const envPath = new URL('../.env', import.meta.url);

// Read on every request so saving a new local key does not require a restart.
export function loadConfig() {
  let local = {};
  try { local = parseEnv(readFileSync(envPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('서버 설정 파일을 읽지 못했어요.'); }
  const value = (name, fallback = '') => process.env[name]?.trim() || local[name]?.trim() || fallback;
  const port = Number(value('PORT', '3001'));
  return {
    apiKey: value('GROQ_API_KEY'), model: value('GROQ_MODEL', 'qwen/qwen3.8-27b'),
    host: value('API_HOST', '127.0.0.1'), port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 3001,
    timeoutMs: 65000,
    genaiusTimeoutMs: 300000,
    genaiusProvider: value('GENAIUS_PROVIDER', 'groq'), genaiusLocalModel: value('GENAIUS_LOCAL_MODEL'),
    genaiusLocalBaseUrl: value('GENAIUS_LOCAL_BASE_URL', 'http://127.0.0.1:11434/v1'),
    genaiusRemoteBaseUrl: value('GENAIUS_REMOTE_BASE_URL'), genaiusRemoteModel: value('GENAIUS_REMOTE_MODEL'),
    genaiusRemoteApiKey: value('GENAIUS_REMOTE_API_KEY'),
    genaiusRemoteResponseFormat: value('GENAIUS_REMOTE_RESPONSE_FORMAT', 'json_object'),
    genaiusRemoteTokenField: value('GENAIUS_REMOTE_TOKEN_FIELD', 'max_tokens'),
    genaiusTraceDir: value('GENAIUS_TRACE_DIR'),
    genaiusReviewToken: value('GENAIUS_REVIEW_TOKEN'), genaiusReviewWriteKey: value('GENAIUS_REVIEW_WRITE_KEY'),
    genaiusReviewSyncDir: value('GENAIUS_REVIEW_SYNC_DIR'),
    noticeWorkerDatabaseUrl:value('NOTICE_WORKER_DATABASE_URL'),noticeStorageUrl:value('NOTICE_STORAGE_URL'),noticeStorageSecret:value('NOTICE_STORAGE_SECRET'),
    databaseCaPath: value('DATABASE_CA_PATH', fileURLToPath(new URL('../certs/supabase-ca-2021.crt',import.meta.url))),
  };
}
