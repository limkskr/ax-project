import type { DialogueRun, Trace } from './types';

export const reviewUrl = 'https://kit-professor-ai-review.legendimgod.chatgpt.site/rag-evaluation/dialogues';
export async function exportReview(value: DialogueRun | Trace) {
  const file = URL.createObjectURL(new Blob([JSON.stringify(value)], {type: 'application/json'}));
  const a = document.createElement('a'); a.href = file; a.download = `genaius-${'runId' in value ? value.runId : value.id}.json`;
  a.click(); setTimeout(() => URL.revokeObjectURL(file), 1000);
}
let liveReview: {popup: Window; origin: string; runId: string} | undefined;
export function mirrorRun(run: DialogueRun) {
  if (liveReview?.runId === run.runId && !liveReview.popup.closed) {
    liveReview.popup.postMessage({type:'kit-rag:run',version:1,run}, liveReview.origin);
  }
}
export async function openReview(value: DialogueRun | Trace | Promise<DialogueRun | Trace>) {
  const url = new URL(reviewUrl);
  url.searchParams.set('appOrigin', window.location.origin);
  const popup = window.open(url.href, 'kit-rag-private-review');
  const data = await value;
  if (!popup) { await exportReview(data); throw Error('팝업이 차단되어 기록을 파일로 저장했어요. 검수실에서 이 JSON을 열어 주세요.'); }
  const isRun = 'runId' in data;
  const packet = isRun ? {type: 'kit-rag:run', version: 1, run: data} : {type: 'kit-rag:trace', version: 1, trace: data};
  return new Promise<void>((resolve, reject) => {
    const clear = () => { window.removeEventListener('message', receive); window.clearInterval(hello); window.clearTimeout(timeout); };
    let sent = false;
    const receive = (event: MessageEvent) => {
      if (event.origin !== url.origin || event.source !== popup || event.data?.version !== 1) return;
      if (event.data.type === 'kit-rag:ready' && !sent) {
        sent = true;
        if (isRun) {
          liveReview = {popup, origin:url.origin, runId:data.runId};
          if (!data.conversations.some(c => c.turns.length || c.failure)) { clear(); resolve(); return; }
        }
        popup.postMessage(packet, url.origin);
      }
      if (event.data.type === 'kit-rag:accepted') { clear(); resolve(); }
      if (event.data.type === 'kit-rag:rejected') { clear(); reject(Error('검수실에서 기록을 읽지 못했어요. JSON으로 저장해 확인해 주세요.')); }
    };
    window.addEventListener('message', receive);
    const hello = window.setInterval(() => { if (!sent && !popup.closed) popup.postMessage({type:'kit-rag:hello', version:1}, url.origin); }, 900);
    const timeout = window.setTimeout(() => { clear(); reject(Error('검수실 연결을 완료하지 못했어요. 로그인 후 다시 열거나 실행 JSON을 가져와 주세요.')); }, 45000);
  });
}
