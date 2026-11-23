import { getScript } from '../domain/rooms';
import type { Conversation } from '../domain/types';

export function roomLabel(room: Conversation, rooms: Conversation[]) {
  const first = room.messages?.find((m) => m.role === 'user')?.content;
  const script = getScript(room.scriptId);
  const base = room.mode === 'scripted' ? (script?.label ?? '멀티턴 테스트') : (first ?? '자유 질문');
  const peers = rooms.filter(
    (other) =>
      other.professorId === room.professorId &&
      other.mode === room.mode &&
      (room.mode === 'scripted'
        ? other.scriptId === room.scriptId
        : other.messages?.find((m) => m.role === 'user')?.content === first),
  );
  const number = peers.findIndex((other) => other.id === room.id) + 1;
  return base.replace(/\s+/g, ' ').slice(0, 42) + (number > 1 ? ' (' + number + ')' : '');
}
