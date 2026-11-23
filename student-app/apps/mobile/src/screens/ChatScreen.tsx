import { useEffect, useRef, useState } from 'react';
import {
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import * as Linking from 'expo-linking';
import { Redirect, router, useLocalSearchParams } from 'expo-router';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  GraduationCap,
  ListOrdered,
  Menu,
  Plus,
  RefreshCw,
  Workflow,
  X,
} from 'lucide-react-native';
import { ChatMessages } from '../components/ChatMessages';
import { ProfessorAvatar } from '../components/ProfessorAvatar';
import { ProfessorPicker } from '../components/ProfessorPicker';
import { RoomInput } from '../components/RoomInput';
import { RoomStart } from '../components/RoomStart';
import { Sidebar } from '../components/Sidebar';
import { StorageNotice } from '../components/StorageNotice';
import { roomLabel } from '../components/room-label';
import { getProfessor } from '../catalog';
import type { ChatMessage, Conversation, Professor } from '../domain/types';
import { getScript } from '../domain/rooms';
import { hasReviewReceipt, reviewTurnUrl } from '../domain/chat';
import { openReview, reviewUrl } from '../evaluation/review-link';
import { readRecord } from '../evaluation/store';
import type { Trace } from '../evaluation/types';
import { checkApiHealth } from '../services/chat-client';
import { useAppStore } from '../state/store';
import { colors, fonts } from '../theme';

const pipelines = [{ id: 'genaius', label: 'GenAIus' }] as const;
const examples = [
  { Icon: BookOpen, label: '공결 신청', text: '공결 신청 내역은 어디서 확인할 수 있나요?' },
  { Icon: GraduationCap, label: '졸업사정', text: '졸업사정 결과는 어떻게 확인하나요?' },
];
type Overlay = 'drawer' | 'professors' | 'new' | 'pipeline' | null;
type Health = 'checking' | 'ready' | 'unconfigured' | 'offline';

export default function ChatScreen() {
  const { professorId, room, start } = useLocalSearchParams<{
    professorId: string;
    room?: string;
    start?: string;
  }>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  function updateDraft(roomId: string, value: string) {
    setDrafts((current) => {
      if ((current[roomId] ?? '') === value) return current;
      const next = { ...current };
      if (value) next[roomId] = value;
      else delete next[roomId];
      return next;
    });
  }
  return (
    <ProfessorChat
      key={professorId}
      professorId={professorId}
      requestedRoom={room}
      startScripted={start === 'scripted'}
      drafts={drafts}
      updateDraft={updateDraft}
    />
  );
}
function ProfessorChat({
  professorId,
  requestedRoom,
  startScripted,
  drafts,
  updateDraft,
}: {
  professorId: string;
  requestedRoom?: string;
  startScripted: boolean;
  drafts: Record<string, string>;
  updateDraft(roomId: string, value: string): void;
}) {
  const session = useAppStore(s => s.session);
  const loadFailed = useAppStore(s => s.loadFailed);
  const pendingByRoom = useAppStore(s => s.pendingByRoom);
  const { selectProfessor, selectRoom, createRoom, setRoomPipeline } = useAppStore.getState();
  const professor = getProfessor(professorId);
  const [overlay, setOverlay] = useState<Overlay>(startScripted ? 'new' : null);
  const [startWithScript, setStartWithScript] = useState(startScripted);
  const [health, setHealth] = useState<Health>('checking');
  const [reload, setReload] = useState(0);
  const creating = useRef(false);
  const { width, height } = useWindowDimensions(),
    insets = useSafeAreaInsets();
  const wide = width >= 900;
  const room = session.conversations.find(
    (r) => r.id === session.lastRoomId && r.professorId === professorId,
  );
  const roomTitle = room && roomLabel(room, session.conversations);
  const pipelineName = pipelines.find((p) => p.id === room?.pipeline)?.label;
  useEffect(() => {
    const state = useAppStore.getState();
    if (!professor || !state.session.profile || state.loadFailed) return;
    const linked = state.session.conversations.find(
      (r) => r.id === requestedRoom && r.professorId === professor.id,
    );
    if (linked && linked.id !== state.session.lastRoomId) void state.selectRoom(linked.id);
    else if (state.session.lastProfessorId !== professor.id) void state.selectProfessor(professor.id);
  }, [professor, requestedRoom, session.profile]);
  useEffect(() => {
    let active = true,
      timer: ReturnType<typeof setTimeout>;
    async function check() {
      let value: Health;
      try {
        value = (await checkApiHealth()) ? 'ready' : 'unconfigured';
      } catch {
        value = 'offline';
      }
      if (!active) return;
      setHealth(value);
      if (value !== 'ready') timer = setTimeout(() => void check(), 10000);
    }
    void check();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [reload]);
  const close = () => {
    Keyboard.dismiss();
    setOverlay(null);
    setStartWithScript(false);
  };
  const show = (next: Overlay) => {
    Keyboard.dismiss();
    setStartWithScript(false);
    setOverlay(next);
  };
  async function chooseProfessor(id: string) {
    close();
    await selectProfessor(id);
    const dest = useAppStore.getState().session.lastRoomId;
    router.replace({
      pathname: '/chat/[professorId]',
      params: { professorId: id, ...(dest ? { room: dest } : {}) },
    });
  }
  async function chooseRoom(id: string) {
    close();
    await selectRoom(id);
    router.setParams({ room: id });
  }
  async function start(scriptId?: string) {
    if (creating.current || loadFailed) return;
    creating.current = true;
    try {
      const id = await createRoom(professorId, scriptId);
      if (id) {
        close();
        router.replace({ pathname: '/chat/[professorId]', params: { professorId, room: id } });
      }
    } finally {
      creating.current = false;
    }
  }
  if (!session.profile) return <Redirect href="/profile" />;
  if (!professor) return <Redirect href="/professors" />;
  const sideProps = {
    activeProfessorId: professor.id,
    activeRoomId: room?.id,
    onNewRoom: () => show('new'),
    onFindProfessor: () => show('professors'),
    onProfessor: (id: string) => void chooseProfessor(id),
    onRoom: (id: string) => void chooseRoom(id),
  };
  const pending = !!(room && pendingByRoom[room.id]);
  return (
    <SafeAreaView style={s.page}>
      <KeyboardAvoidingView
        style={s.layout}
        enabled={Platform.OS !== 'web'}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        {wide && (
          <View style={s.sidebar}>
            <Sidebar {...sideProps} />
          </View>
        )}
        <View style={s.main}>
          <View style={[s.header, !wide && s.narrowHeader]}>
            {!wide && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="대화 목록 열기"
                onPress={() => show('drawer')}
                style={s.icon}
              >
                <Menu size={21} color={colors.ink} />
              </Pressable>
            )}
            <ProfessorAvatar professor={professor} size={wide ? 40 : 30} />
            <View style={s.heading}>
              <Text style={s.name} numberOfLines={1}>
                {professor.name} 교수 AI
              </Text>
              {!!room && (
                <Text style={s.sub} numberOfLines={1}>
                  {room.mode === 'scripted'
                    ? '멀티턴 테스트 · ' + roomTitle
                    : room.messages.length
                      ? '자유 질문 · ' + roomTitle
                      : roomTitle}
                </Text>
              )}
            </View>
            {!!room && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={'파이프라인 선택, ' + pipelineName}
                accessibilityState={{ expanded: overlay === 'pipeline', disabled: pending }}
                disabled={pending}
                onPress={() => show('pipeline')}
                style={s.pipeline}
              >
                <Workflow size={14} color={colors.blue} />
                <Text style={s.pipelineName}>{pipelineName}</Text>
                <ChevronDown size={14} color={colors.blue} />
              </Pressable>
            )}
            {!wide && !!room && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="새 대화"
                onPress={() => show('new')}
                style={s.icon}
              >
                <Plus size={21} color={colors.ink} />
              </Pressable>
            )}
          </View>
          <StorageNotice />
          {(health === 'offline' || health === 'unconfigured') && (
            <View style={s.connection}>
              <Text style={s.connectionText}>
                {health === 'offline'
                  ? 'AI 서버에 연결할 수 없어요.'
                  : 'GenAIus 모델과 학사공지 검색 색인 설정을 확인해 주세요.'}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="서버 연결 다시 확인"
                onPress={() => {
                  setHealth('checking');
                  setReload((n) => n + 1);
                }}
                style={s.icon}
              >
                <RefreshCw size={17} color={colors.blue} />
              </Pressable>
            </View>
          )}
          {room ? (
            <RoomConversation
              key={room.id}
              room={room}
              professor={professor}
              online={health === 'ready'}
              onNew={() => show('new')}
              draft={drafts[room.id] ?? ''}
              setDraft={(value) => updateDraft(room.id, value)}
            />
          ) : (
            <View style={s.startBody}>
              <RoomStart onCreate={(id) => void start(id)} />
            </View>
          )}
        </View>
      </KeyboardAvoidingView>
      <Modal transparent animationType="fade" visible={overlay !== null} onRequestClose={close}>
        {overlay === 'professors' ? (
          <ProfessorPicker
            profile={session.profile}
            addedProfessorIds={session.professorIds}
            onClose={close}
            onSelect={chooseProfessor}
          />
        ) : overlay === 'drawer' ? (
          <View style={s.drawer}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="대화 목록 바깥 닫기"
              style={StyleSheet.absoluteFill}
              onPress={close}
            />
            <SafeAreaView style={{ width: Math.min(316, width * 0.88), backgroundColor: '#F5F7FB' }}>
              <Sidebar {...sideProps} onClose={close} />
            </SafeAreaView>
          </View>
        ) : (
          <View style={[s.scrim, { paddingTop: insets.top + 12, paddingBottom: insets.bottom + 12 }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="팝업 바깥 닫기"
              style={StyleSheet.absoluteFill}
              onPress={close}
            />
            <View
              accessibilityViewIsModal
              style={[s.dialog, { maxHeight: height - insets.top - insets.bottom - 32 }]}
            >
              {overlay === 'new' ? (
                <RoomStart
                  onClose={close}
                  initialScripted={startWithScript}
                  onCreate={(id) => void start(id)}
                />
              ) : overlay === 'pipeline' && room ? (
                <View style={s.pipelineMenu}>
                  <View style={s.dialogHeading}>
                    <Text accessibilityRole="header" style={s.dialogTitle}>
                      파이프라인 선택
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="파이프라인 선택 닫기"
                      onPress={close}
                      style={s.icon}
                    >
                      <X size={18} color={colors.muted} />
                    </Pressable>
                  </View>
                  {pipelines.map((p) => (
                    <Pressable
                      key={p.id}
                      accessibilityRole="button"
                      accessibilityLabel={p.label}
                      accessibilityState={{ selected: room.pipeline === p.id }}
                      onPress={() => {
                        void setRoomPipeline(room.id, p.id);
                        close();
                      }}
                      style={s.pipelineOption}
                    >
                      <Workflow size={19} color={colors.blue} />
                      <Text style={s.optionName}>{p.label}</Text>
                      {room.pipeline === p.id && <Check size={18} color={colors.blue} />}
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </View>
          </View>
        )}
      </Modal>
    </SafeAreaView>
  );
}
function RoomConversation({
  room,
  professor,
  online,
  onNew,
  draft,
  setDraft,
}: {
  room: Conversation;
  professor: Professor;
  online: boolean;
  onNew(): void;
  draft: string;
  setDraft(value: string): void;
}) {
  const pending = useAppStore((s) => !!s.pendingByRoom[room.id]);
  const error = useAppStore((s) => s.chatErrors[room.id]);
  const progress = useAppStore(s => s.progressByRoom[room.id]);
  const loadFailed = useAppStore(s => s.loadFailed);
  const { sendMessage, retryMessage } = useAppStore.getState();
  const [reviewError, setReviewError] = useState('');
  const scroll = useRef<ScrollView>(null);
  const scrolledTurn = useRef({ id: '', target: '' });
  const nearEnd = useRef(true);
  const { width } = useWindowDimensions();
  const script = room.mode === 'scripted' ? getScript(room.scriptId) : undefined;
  const messages = room.messages ?? [];
  const count = messages.filter((m) => m.role === 'assistant').length;
  const upcoming = script?.turns[count],
    complete = !!script && !upcoming;
  const last = messages.at(-1);
  const stageOrder = last?.status === 'pending' ? progress?.timeline?.steps.map(step => step.status).join('/') : '';
  const scrollTarget = last ? last.id + '/' + last.status + '/' + (stageOrder ?? '') : '';
  const liveReviewHref = pending && last?.role === 'user' && last.status === 'pending' && last.review
    ? reviewTurnUrl(reviewUrl, room, last.review, true) : undefined;
  const failed = last?.role === 'user' && last.status === 'failed';
  const disabled = pending || !!failed || complete || loadFailed;
  const value = room.mode === 'scripted' ? (disabled ? '' : (upcoming?.question ?? '')) : draft;
  const canSend = online && !disabled && !!value.trim() && value.trim().length <= 2000;
  function send() {
    if (!canSend) return;
    const request = sendMessage(room.id, value);
    if (room.mode === 'free' && useAppStore.getState().pendingByRoom[room.id]) setDraft('');
    void request;
  }
  function inspect(message: ChatMessage) {
    setReviewError('');
    if (message.review && hasReviewReceipt(message.reviewSync)) {
      void Linking.openURL(reviewTurnUrl(reviewUrl, room, message.review)).catch(() => setReviewError('검수 사이트를 열지 못했어요.'));
    } else if (message.traceId) {
      void openReview(
        readRecord<Trace>('trace/' + message.traceId).then((trace) => {
          if (!trace) throw Error('기기에 저장된 실행 기록을 찾을 수 없어요.');
          return trace;
        }),
      ).catch((e) => setReviewError(e instanceof Error ? e.message : '실행 기록을 열지 못했어요.'));
    }
  }
  return (
    <View style={s.roomBody}>
      <ScrollView
        ref={scroll}
        style={s.scroll}
        contentContainerStyle={[
          s.content,
          { paddingHorizontal: width < 500 ? 16 : 32 },
          !messages.length && s.center,
        ]}
        keyboardShouldPersistTaps="handled"
        onScroll={({ nativeEvent: { contentOffset, layoutMeasurement, contentSize } }) => {
          nearEnd.current = contentSize.height - contentOffset.y - layoutMeasurement.height < 64;
        }}
        scrollEventThrottle={80}
        onContentSizeChange={() => {
          if (last && scrollTarget !== scrolledTurn.current.target) {
            const sent = last.role === 'user' && last.id !== scrolledTurn.current.id;
            const follow = !scrolledTurn.current.id || nearEnd.current || sent;
            scrolledTurn.current = { id: last.id, target: scrollTarget };
            if (follow) scroll.current?.scrollToEnd({ animated: false });
          }
        }}
      >
        {messages.length ? (
          <ChatMessages
            messages={messages}
            professor={professor}
            pending={pending}
            progress={progress}
            liveReviewHref={liveReviewHref}
            error={error}
            onTrace={inspect}
            onRetry={() => void retryMessage(room.id)}
          />
        ) : (
          <View style={s.welcome}>
            <ProfessorAvatar professor={professor} size={54} />
            <Text accessibilityRole="header" style={s.title}>
              {script ? script.label : '무엇이 궁금한가요?'}
            </Text>
            <Text style={s.description}>
              {script
                ? '준비된 질문을 한 턴씩 보내세요. 답변과 근거가 이 대화에 쌓여요.'
                : '금오광장 학사안내 공지와 첨부파일에서 근거를 찾아요.'}
            </Text>
            {!script && (
              <View style={s.examples}>
                {examples.map(({ Icon, label, text }) => (
                  <Pressable
                    key={label}
                    accessibilityRole="button"
                    accessibilityLabel={text}
                    onPress={() => setDraft(text)}
                    style={s.example}
                  >
                    <Icon size={15} color={colors.blue} />
                    <Text style={s.exampleLabel}>{label}</Text>
                  </Pressable>
                ))}
              </View>
            )}
          </View>
        )}
      </ScrollView>
      <View style={[s.composerArea, { paddingHorizontal: width < 500 ? 12 : 30 }]}>
        {!!reviewError && (
          <Text accessibilityLiveRegion="polite" style={s.warning}>
            {reviewError}
          </Text>
        )}
        {complete ? (
          <View style={s.finished}>
            <Check size={18} color="#24715E" />
            <Text style={s.done}>{script!.turns.length}턴 완료</Text>
            <Pressable accessibilityRole="button" onPress={onNew} style={s.again}>
              <Text style={s.exampleLabel}>새 대화</Text>
            </Pressable>
          </View>
        ) : (
          <View style={s.composer}>
            {script && (
              <View style={s.step}>
                <ListOrdered size={14} color={colors.blue} />
                <Text style={s.stepText}>
                  {Math.min(count + 1, script.turns.length)} / {script.turns.length}턴 · {script.label}
                </Text>
              </View>
            )}
            <View style={s.inputRow}>
              <RoomInput
                value={value}
                scripted={!!script}
                disabled={disabled}
                onChange={setDraft}
                onSend={send}
                placeholder={
                  pending
                    ? '답변을 기다리고 있어요…'
                    : failed
                      ? '실패한 질문을 다시 보내 주세요.'
                      : '학교 공지에 대해 질문하세요'
                }
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="질문 보내기"
                accessibilityState={{ disabled: !canSend }}
                disabled={!canSend}
                onPress={send}
                style={[s.send, canSend && s.sendEnabled]}
              >
                <ArrowUp size={21} color="white" />
              </Pressable>
            </View>
          </View>
        )}
      </View>
    </View>
  );
}
const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#FFF' },
  layout: { flex: 1, flexDirection: 'row' },
  sidebar: { width: 264, borderRightWidth: 1, borderRightColor: colors.border },
  main: { flex: 1, minWidth: 0 },
  roomBody: { flex: 1, minHeight: 0 },
  header: {
    minHeight: 74,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 24,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  narrowHeader: { minHeight: 63, gap: 7, paddingHorizontal: 10 },
  icon: { width: 38, height: 42, alignItems: 'center', justifyContent: 'center' },
  heading: { flex: 1, minWidth: 0, gap: 2 },
  name: { fontFamily: fonts.bold, fontSize: 16, color: colors.ink },
  sub: { fontFamily: fonts.regular, fontSize: 11, color: '#61728A' },
  pipeline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 9,
    minHeight: 36,
    borderRadius: 9,
    backgroundColor: colors.blueSoft,
  },
  pipelineName: { fontFamily: fonts.medium, color: colors.blue, fontSize: 13 },
  startBody: { flex: 1, minHeight: 0, justifyContent: 'center', paddingHorizontal: 8, paddingVertical: 12 },
  scroll: { flex: 1 },
  content: { flexGrow: 1, paddingVertical: 24 },
  center: { justifyContent: 'center' },
  welcome: { alignItems: 'center', gap: 12 },
  title: {
    fontFamily: fonts.bold,
    fontSize: 25,
    lineHeight: 36,
    letterSpacing: -0.8,
    color: colors.ink,
    textAlign: 'center',
  },
  description: {
    fontFamily: fonts.regular,
    fontSize: 13,
    lineHeight: 22,
    color: '#5F6F84',
    textAlign: 'center',
  },
  examples: { flexDirection: 'row', gap: 9, marginTop: 6 },
  example: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    minHeight: 40,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 12,
    borderRadius: 12,
  },
  exampleLabel: { fontFamily: fonts.medium, fontSize: 13, color: colors.blue },
  composerArea: { paddingTop: 8, paddingBottom: 12 },
  composer: {
    alignSelf: 'center',
    width: '100%',
    maxWidth: 780,
    borderRadius: 17,
    borderWidth: 1,
    borderColor: '#D7E0EE',
    backgroundColor: '#FAFBFD',
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  send: {
    width: 39,
    height: 39,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    backgroundColor: '#B8C3D5',
  },
  sendEnabled: { backgroundColor: colors.blue },
  step: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingTop: 4 },
  stepText: { fontSize: 12, fontFamily: fonts.medium, color: '#4C6DB2' },
  finished: {
    maxWidth: 780,
    width: '100%',
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderTopWidth: 1,
    borderColor: colors.border,
    minHeight: 52,
  },
  done: { flex: 1, fontFamily: fonts.medium, color: '#275F53', fontSize: 14 },
  again: { padding: 10 },
  warning: { fontFamily: fonts.medium, fontSize: 12, color: colors.danger, paddingBottom: 6 },
  connection: {
    margin: 10,
    borderRadius: 10,
    backgroundColor: '#F1F5FF',
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
  },
  connectionText: { flex: 1, fontFamily: fonts.medium, fontSize: 12, lineHeight: 19, color: '#536781' },
  scrim: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#15234269',
    paddingHorizontal: 16,
  },
  dialog: { width: '100%', maxWidth: 490, flexShrink: 1 },
  drawer: { flex: 1, flexDirection: 'row', backgroundColor: '#15234269' },
  pipelineMenu: { borderRadius: 18, backgroundColor: 'white', padding: 18, gap: 9 },
  dialogHeading: { flexDirection: 'row', alignItems: 'center' },
  dialogTitle: { flex: 1, fontFamily: fonts.bold, fontSize: 18, color: colors.ink },
  pipelineOption: {
    minHeight: 49,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 10,
    backgroundColor: colors.blueSoft,
  },
  optionName: { flex: 1, fontFamily: fonts.bold, fontSize: 15, color: colors.blue },
});
