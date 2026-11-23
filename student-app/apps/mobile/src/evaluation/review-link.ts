import { File, Paths } from 'expo-file-system';
import { isAvailableAsync, shareAsync } from 'expo-sharing';
import { Linking } from 'react-native';
import type { DialogueRun, Trace } from './types';

export const reviewUrl = 'https://kit-professor-ai-review.legendimgod.chatgpt.site/rag-evaluation/dialogues';
// Native review hands off an explicitly shared JSON file through the OS.
export function mirrorRun(_run: DialogueRun): void {}
export async function exportReview(value: DialogueRun | Trace) {
  const id = 'runId' in value ? value.runId : value.id;
  const file = new File(Paths.cache, `genaius-${id}.json`);
  file.create({overwrite: true}); file.write(JSON.stringify(value));
  if (!(await isAvailableAsync())) throw Error('이 기기에서 파일 공유를 열 수 없어요.');
  await shareAsync(file.uri, {mimeType: 'application/json', UTI: 'public.json', dialogTitle: 'GenAIus 실행 기록 저장'});
}
export async function openReview(value: DialogueRun | Trace | Promise<DialogueRun | Trace>) {
  const data = await value;
  if ('runId' in data && data.conversations.some(c=>c.turns.some(t=>['queued','already_queued','sent'].includes(t.reviewSync?.status ?? '')))) {
    await Linking.openURL(`${reviewUrl}?run=${encodeURIComponent(data.runId)}`);
    return;
  }
  await exportReview(data);
  await Linking.openURL(reviewUrl);
}
