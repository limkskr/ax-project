import { acceptsSnapshot, readProgressSnapshot, type ProgressEvent, type ProgressSnapshot } from '../domain/progress';

const progressHeader = 'X-GenAIus-Progress';
const pollIntervalMs = 800;
export const progressHeaders = (token?: string): Record<string, string> => token ? { [progressHeader]: token } : {};

async function fetchFeed(url: string, token?: string, stop?: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timeout = setTimeout(abort, token ? 4500 : 1500);
  stop?.addEventListener('abort', abort);
  try {
    const response = await fetch(url, {
      method: token ? 'GET' : 'POST', headers: progressHeaders(token),
      signal: controller.signal, cache: 'no-store', redirect: 'error',
    });
    return { status: response.status, data: response.ok ? await response.json() : undefined };
  } finally {
    clearTimeout(timeout);
    stop?.removeEventListener('abort', abort);
  }
}

async function register(url: string): Promise<string | undefined> {
  try {
    const { data } = await fetchFeed(url);
    if (typeof data?.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(data.token)) return data.token;
  } catch { /* Older or unreachable progress endpoints still support the regular chat request. */ }
}

function monitor(url: string, token: string, report: (event: ProgressEvent) => void) {
  const lifecycle = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = pollIntervalMs;
  let last: ProgressSnapshot | undefined;
  async function poll() {
    try {
      const { status, data } = await fetchFeed(url, token, lifecycle.signal);
      if (lifecycle.signal.aborted) return;
      if ([400, 401, 403, 404, 405, 410].includes(status)) {
        report({ type: 'unavailable' });
        return;
      }
      if (data?.progress === null) {
        report({ type: 'waiting' });
      } else {
        const snapshot = readProgressSnapshot(data?.progress);
        if (!snapshot || !acceptsSnapshot(last, snapshot)) throw Error('Invalid progress response');
        last = snapshot;
        report({ type: 'snapshot', snapshot });
        if (snapshot.status !== 'running') return;
      }
      delay = pollIntervalMs;
    } catch {
      if (lifecycle.signal.aborted) return;
      report({ type: 'reconnecting' });
      delay = Math.min(delay * 2, 5000);
    }
    if (!lifecycle.signal.aborted) timer = setTimeout(() => void poll(), delay);
  }
  void poll();
  return () => { lifecycle.abort(); clearTimeout(timer); };
}

export async function sendWithProgress<T>(baseUrl: string, send: (token?: string) => Promise<T>,
  report?: (event: ProgressEvent) => void): Promise<T> {
  if (!report) return send();
  const url = baseUrl + '/api/genaius/progress';
  const token = await register(url);
  if (!token) {
    report({ type: 'unavailable' });
    return send();
  }
  report({ type: 'waiting' });
  const answer = send(token);
  const stop = monitor(url, token, report);
  try {
    return await answer;
  } finally {
    stop();
  }
}
