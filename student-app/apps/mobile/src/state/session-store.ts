import { create } from 'zustand';
import { getProfessor } from '../catalog';
import { buildChatRequest, ChatError, roomEvaluation, type ChatTransport } from '../domain/chat';
import { validateProfile } from '../domain/profile';
import { receiveProgress, timelineFromTrace, type ExecutionSummary, type ProgressEvent, type TurnProgress } from '../domain/progress';
import { createConversation, emptySession, newClientId, nextReviewTurn, openProfessor, openRoom } from '../domain/rooms';
import { readReviewSync, restoreSession } from '../domain/session';
import type { ChatMessage, Conversation, ReviewSync, SessionData, StudentProfile } from '../domain/types';
import type { Trace } from '../evaluation/types';
import { LegacyStorageBusy } from '../storage/epoch';

export type AppStore = {
  session: SessionData; ready: boolean; hydrating: boolean; loadFailed: boolean; storageError: string | null;
  hydrate(): Promise<void>; saveProfile(profile: StudentProfile): Promise<boolean>; retrySave(): Promise<void>;
  selectProfessor(professorId: string): Promise<void>; selectRoom(roomId: string): Promise<void>;
  createRoom(professorId: string, scriptId?: string): Promise<string | null>;
  setRoomPipeline(roomId: string, pipeline: 'genaius'): Promise<void>;
  pendingByRoom: Record<string, boolean>; chatErrors: Record<string, string | null>;
  progressByRoom: Record<string, TurnProgress | undefined>;
  sendMessage(roomId: string, content: string): Promise<boolean>; retryMessage(roomId: string): Promise<void>;
};
export type SessionRepository = {
  read(): Promise<string | null>;
  write(session: SessionData): Promise<void>;
};

function failedRoomErrors(rooms: Conversation[]) {
  const errors: AppStore['chatErrors'] = {};
  for (const room of rooms) {
    const latest = room.messages.at(-1);
    if (latest?.status === 'failed' && latest.error) errors[room.id] = latest.error;
  }
  return errors;
}

function matchesQuestion(trace: Trace, room: Conversation, content: string, status: Trace['status']) {
  return trace.pipeline === 'genaius' && trace.status === status &&
    (trace.question === content || (room.mode === 'free' && trace.privateFieldsRedacted === true));
}

export function createSessionStore(repository: SessionRepository, transport?: ChatTransport,
  saveTrace?: (trace: Trace) => Promise<void>, removeTraces?: (ids: string[]) => Promise<void>) {
  let queue = Promise.resolve();
  const missingTraces = new Map<string, { roomId: string; messageId: string; trace: Trace }>();
  const traceError = '실행 기록을 기기에 저장하지 못했어요. 다시 저장해 주세요.';
  return create<AppStore>((set, get) => {
    const ready = () => get().ready && !get().hydrating && !get().loadFailed;
    const findRoom = (roomId: string) => get().session.conversations.find(room => room.id === roomId);
    async function persist(session: SessionData): Promise<boolean> {
      const operation = queue.catch(() => {}).then(() => repository.write(session));
      queue = operation;
      try {
        await operation;
        if (get().session === session) set({ storageError: missingTraces.size ? traceError : null });
        return true;
      } catch {
        set({ storageError: '기기에 저장하지 못했어요. 다시 시도해 주세요.' });
        return false;
      }
    }
    async function select(session: SessionData) {
      if (session === get().session) return;
      set({ session });
      await persist(session);
    }
    function updateMessages(roomId: string, change: (messages: ChatMessage[]) => ChatMessage[]) {
      const current = get().session;
      const session = { ...current, conversations: current.conversations.map(room =>
        room.id === roomId ? { ...room, messages: change(room.messages) } : room) };
      set({ session });
      return session;
    }
    function forgetTraceAttempts(roomId: string, messageId: string, status?: Trace['status']) {
      for (const [id, entry] of missingTraces) {
        if (entry.roomId === roomId && entry.messageId === messageId && (!status || entry.trace.status === status)) missingTraces.delete(id);
      }
    }
    async function tracePointer(roomId: string, messageId: string, trace?: Trace) {
      if (!trace || !saveTrace) return undefined;
      try {
        await saveTrace(trace);
        return trace.id;
      } catch {
        missingTraces.set(trace.id, { roomId, messageId, trace });
        return undefined;
      }
    }
    function canSend(room: Conversation | undefined): room is Conversation {
      return !!room && !!transport && ready() && !!get().session.profile && !!getProfessor(room.professorId) &&
        !get().pendingByRoom[room.id];
    }
    async function transmit(room: Conversation, message: ChatMessage, retry: boolean) {
      const roomId = room.id;
      const previous = retry ? room.messages.at(-1) : undefined;
      const pending = previous ? { ...message, ...(previous.unconfirmedReply && { unconfirmedReply: previous.unconfirmedReply }),
        ...(previous.traceId && { traceId: previous.traceId }), ...(previous.reviewSync && { reviewSync: previous.reviewSync }) } : message;
      const attempt: TurnProgress = { messageId: message.id, attemptId: newClientId(), connection: 'submitting' };
      let execution: ExecutionSummary | undefined;
      set({ pendingByRoom: { ...get().pendingByRoom, [roomId]: true }, chatErrors: { ...get().chatErrors, [roomId]: null },
        progressByRoom: { ...get().progressByRoom, [roomId]: attempt } });
      function report(event: ProgressEvent) {
        const current = get().progressByRoom[roomId];
        if (!current || current.attemptId !== attempt.attemptId || current.connection === 'settled') return;
        const next = receiveProgress(current, event, Date.now());
        if (next !== current) set({ progressByRoom: { ...get().progressByRoom, [roomId]: next } });
      }
      function settle(trace?: Trace) {
        execution = trace && timelineFromTrace(trace);
        const progressByRoom = { ...get().progressByRoom };
        if (execution) progressByRoom[roomId] = { ...attempt, connection: 'settled', timeline: execution };
        else delete progressByRoom[roomId];
        set({ progressByRoom });
      }
      const snapshot = updateMessages(roomId, messages => retry ? [...messages.slice(0, -1), pending] : [...messages, pending]);
      const history = snapshot.conversations.find(row => row.id === roomId)!.messages;
      const request = buildChatRequest(room.professorId, snapshot.profile!, history, roomEvaluation(room, message.review!));
      async function fail(error: string, trace?: Trace, receipt?: ReviewSync, candidate?: ChatMessage['unconfirmedReply']) {
        if (candidate || trace) forgetTraceAttempts(roomId, message.id, candidate ? 'completed' : 'failed');
        const traceId = await tracePointer(roomId, message.id, trace);
        const reviewSync = readReviewSync(receipt);
        const current = findRoom(roomId)!.messages.at(-1)!;
        const unconfirmedReply = candidate ? { ...candidate, ...(traceId && { traceId }) } : current.unconfirmedReply;
        const failed: ChatMessage = { ...(candidate || trace ? message : current), status: 'failed', error,
          ...(traceId && { traceId }), ...(reviewSync && { reviewSync }), ...(unconfirmedReply && { unconfirmedReply }),
          ...(execution && { execution }) };
        set({ chatErrors: { ...get().chatErrors, [roomId]: error } });
        await persist(updateMessages(roomId, messages => [...messages.slice(0, -1), failed]));
      }
      try {
        if (!await persist(snapshot)) throw new ChatError('질문을 기기에 저장하지 못했어요. 저장 문제를 해결한 후 다시 보내 주세요.');
        const answer = await transport!(request, report);
        if ((room.mode === 'scripted' && !answer.trace) || (answer.trace && !matchesQuestion(answer.trace, room, message.content, 'completed'))) {
          throw new ChatError('서버가 이 질문의 GenAIus 실행 기록을 반환하지 않았어요. API 버전을 확인해 주세요.');
        }
        settle(answer.trace);
        const reviewSync = readReviewSync(answer.reviewSync);
        if (reviewSync?.status === 'unavailable' || reviewSync?.status === 'not_eligible') {
          await fail('답변을 받았지만 검수 기록을 저장하지 못했어요. 같은 질문을 다시 보내 주세요.', answer.trace, reviewSync,
            { content: answer.reply, ...(answer.sources && { sources: answer.sources }), ...(answer.search && { search: answer.search }) });
          return;
        }
        const id = newClientId();
        const traceId = await tracePointer(roomId, id, answer.trace);
        const reply: ChatMessage = { id, role: 'assistant', content: answer.reply, createdAt: Date.now(), status: 'complete',
          pipeline: 'genaius', review: message.review, ...(traceId && { traceId }), ...(reviewSync && { reviewSync }),
          ...(answer.sources && { sources: answer.sources }), ...(answer.search && { search: answer.search }) };
        forgetTraceAttempts(roomId, message.id);
        await persist(updateMessages(roomId, messages => [
          ...messages.slice(0, -1), { ...message, status: 'complete', ...(execution && { execution }) }, reply,
        ]));
      } catch (error) {
        const detail = error instanceof ChatError ? error : new ChatError('답변을 받지 못했어요. 다시 시도해 주세요.');
        const trace = detail.trace && matchesQuestion(detail.trace, room, message.content, 'failed') ? detail.trace : undefined;
        settle(trace);
        await fail(detail.message, trace, detail.reviewSync);
      } finally {
        set({ pendingByRoom: { ...get().pendingByRoom, [roomId]: false } });
      }
    }

    return {
      session: emptySession(newClientId()), ready: false, hydrating: false, loadFailed: false, storageError: null,
      pendingByRoom: {}, chatErrors: {}, progressByRoom: {},
      async hydrate() {
        if (get().hydrating || get().ready) return;
        set({ hydrating: true });
        try {
          const restored = restoreSession(await repository.read());
          if (restored) {
            if (restored.retiredTraceIds?.length) await removeTraces?.(restored.retiredTraceIds);
            set({ session: restored.session, chatErrors: failedRoomErrors(restored.session.conversations) });
            if (restored.needsSave) await persist(restored.session);
          }
          set({ ready: true, hydrating: false, loadFailed: false });
        } catch (error) {
          set({ ready: true, hydrating: false, loadFailed: true, storageError: error instanceof LegacyStorageBusy
            ? error.message : '저장된 정보를 불러오지 못했어요. 다시 불러온 후 진행해 주세요.' });
          return;
        }
      },
      async saveProfile(profile) {
        if (!ready() || Object.keys(validateProfile(profile)).length) return false;
        const session = { ...get().session, profile: { ...profile, name: profile.name.trim(), studentNumber: profile.studentNumber.trim() } };
        set({ session });
        return persist(session);
      },
      async selectProfessor(professorId) {
        if (!ready() || !getProfessor(professorId)) return;
        await select(openProfessor(get().session, professorId));
      },
      async selectRoom(roomId) {
        if (ready()) await select(openRoom(get().session, roomId));
      },
      async createRoom(professorId, scriptId) {
        if (!ready()) return null;
        const session = createConversation(get().session, professorId, scriptId);
        if (session === get().session) return null;
        await select(session);
        return session.lastRoomId;
      },
      async setRoomPipeline(roomId, pipeline) {
        const room = findRoom(roomId);
        if (!ready() || !room || pipeline !== 'genaius' || get().pendingByRoom[roomId]) return;
        const current = get().session;
        await select({ ...current, conversations: current.conversations.map(row => row.id === roomId ? { ...row, pipeline } : row) });
      },
      async sendMessage(roomId, content) {
        const room = findRoom(roomId);
        if (!canSend(room) || room.messages.at(-1)?.status === 'failed') return false;
        const text = room.mode === 'scripted' ? content : content.trim();
        if (!text || text.length > 2000) return false;
        const id = newClientId();
        const review = nextReviewTurn(room, text, id);
        if (!review) return false;
        await transmit(room, { id, role: 'user', content: text, createdAt: Date.now(), pipeline: room.pipeline,
          status: 'pending', review }, false);
        return true;
      },
      async retryMessage(roomId) {
        const room = findRoom(roomId);
        if (!canSend(room)) return;
        const latest = room.messages.at(-1);
        if (latest?.role !== 'user' || latest.status !== 'failed') return;
        const review = nextReviewTurn(room, latest.content, latest.id);
        if (!review || (latest.review && (latest.review.turnId !== review.turnId || latest.review.ordinal !== review.ordinal))) return;
        await transmit(room, { id: latest.id, role: 'user', content: latest.content, createdAt: latest.createdAt,
          pipeline: room.pipeline, status: 'pending', review }, true);
      },
      async retrySave() {
        if (get().hydrating) return;
        if (get().loadFailed || !get().ready) {
          set({ ready: false, storageError: null });
          await get().hydrate();
          return;
        }
        for (const [id, entry] of missingTraces) {
          try {
            await saveTrace!(entry.trace);
            if (!missingTraces.delete(id)) continue;
            updateMessages(entry.roomId, messages => messages.map(message => {
              if (message.id !== entry.messageId) return message;
              if (message.unconfirmedReply && entry.trace.status === 'completed') {
                return { ...message, traceId: message.traceId ?? id, unconfirmedReply: { ...message.unconfirmedReply, traceId: id } };
              }
              return { ...message, traceId: id };
            }));
          } catch { /* The in-memory trace is retained for the next save. */ }
        }
        await persist(get().session);
      },
    };
  });
}
