import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { Link } from 'expo-router';
import { stepInfo, type ProgressPhase, type ProgressStep, type StepStatus, type TurnProgress } from '../domain/progress';
import { colors, fonts } from '../theme';

const statusLabel: Record<StepStatus, string> = {
  pending: '대기', running: '진행 중', completed: '완료', failed: '실패', skipped: '건너뜀',
};
const statusColor: Record<StepStatus, string> = {
  pending: '#66758B', running: '#2851BA', completed: '#20715D', failed: '#A23D37', skipped: '#66758B',
};
const phaseLabel: Record<ProgressPhase, string> = {
  model: '모델 응답 대기', repair: '모델 출력 보정 중', rate_limit: '호출 한도 대기',
  encoder_queue: '인코더 대기', encoding: '질문 벡터 생성', scoring: '문단 유사도 계산',
};

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (seconds < 60) return seconds + '초';
  return Math.floor(seconds / 60) + '분 ' + (seconds % 60) + '초';
}

function activity(step: ProgressStep, serverTime?: number) {
  if (step.status !== 'running') return '';
  const details: string[] = [];
  if (step.id === 'judge' && step.batch) details.push(step.batch + (step.batches ? '/' + step.batches : '') + '묶음');
  if (step.attempt && step.attempt > 1) details.push(step.attempt + '번째 시도');
  if (step.phase) details.push(phaseLabel[step.phase]);
  if (step.phase === 'rate_limit' && step.retryAt && serverTime !== undefined) {
    const seconds = Math.ceil((Date.parse(step.retryAt) - serverTime) / 1000);
    details.push(seconds > 0 ? seconds + '초 후 재시도 예정' : '재시도 상태 확인 중');
  }
  return details.join(' · ');
}

function notice({ connection, timeline }: TurnProgress) {
  if (connection === 'submitting') return '질문 전송을 준비하고 있어요.';
  if (connection === 'unavailable') return timeline
    ? '실시간 연결이 끝났어요. 마지막으로 확인한 단계와 함께 최종 응답을 기다리고 있어요.'
    : '실시간 단계를 확인할 수 없어 최종 응답을 기다리고 있어요.';
  if (connection === 'reconnecting') {
    return timeline ? '진행 상태를 다시 연결하고 있어요. 마지막으로 확인한 단계를 표시해요.' : '진행 상태를 다시 연결하고 있어요.';
  }
  if (connection === 'waiting') return '서버의 실행 시작을 기다리고 있어요.';
  if (connection === 'live' && timeline?.status !== 'running') return '최종 응답을 기다리고 있어요.';
  if (connection === 'live' && !timeline?.steps.some(step => step.status === 'running' || step.status === 'failed')) {
    return '다음 단계의 시작을 기다리고 있어요.';
  }
}

function StageRow({ step, serverTime, live, delta, detailed }: {
  step: ProgressStep; serverTime?: number; live: boolean; delta: number; detailed: boolean;
}) {
  const color = statusColor[step.status];
  const active = step.status === 'running', failed = step.status === 'failed';
  const time = step.elapsedMs !== null ? step.elapsedMs + (active ? delta : 0)
    : active && step.startedAt && serverTime !== undefined ? Math.max(0, serverTime - Date.parse(step.startedAt)) : null;
  const detail = activity(step, live ? serverTime : undefined);
  return (
    <View style={[s.step, !detailed && s.compact, active && s.active, failed && s.failed]}>
      <View style={s.stepHeading}>
        <Text style={s.stepName} accessibilityLiveRegion={active ? 'polite' : undefined}>{stepInfo[step.id].title}</Text>
        <Text style={[s.status, { color }]}>{statusLabel[step.status]}{time != null ? ' · ' + duration(time) : ''}</Text>
      </View>
      {detailed && <Text style={s.description}>{stepInfo[step.id].detail}</Text>}
      {!!detail && <Text style={s.activity}>{detail}</Text>}
    </View>
  );
}

export function ProgressTimeline({ progress, liveReviewHref }: { progress: TurnProgress; liveReviewHref?: string }) {
  const { timeline, connection, observedAt } = progress;
  const [liveOpen, setLiveOpen] = useState(true);
  const [includePending, setIncludePending] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  const ticking = connection === 'live' && timeline?.status === 'running';
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  // Anchor the clock to the last server measurement so a device clock offset does not change retry times.
  const delta = ticking && observedAt !== undefined ? Math.max(0, now - observedAt) : 0;
  const elapsed = (timeline?.elapsedMs ?? 0) + delta;
  const serverTime = timeline?.startedAt ? Date.parse(timeline.startedAt) + elapsed : undefined;
  const steps = timeline?.steps ?? [];
  const completed = steps.filter(step => step.status === 'completed').length;
  const skipped = steps.filter(step => step.status === 'skipped').length;
  const pending = steps.filter(step => step.status === 'pending').length;
  const terminal = timeline?.status === 'completed' || timeline?.status === 'failed';
  const open = terminal ? summaryOpen : liveOpen;
  const showAll = terminal || includePending;
  const visibleSteps = open ? steps.filter(step => showAll || step.status !== 'pending')
    : steps.filter(step => step.status === 'running' || step.status === 'failed');
  const title = timeline?.status === 'completed' ? 'GenAIus 실행 완료' : timeline?.status === 'failed' ? 'GenAIus 실행 중단' : 'GenAIus 실행 과정';
  const summary = steps.length ? [
    completed + '/' + steps.length + '단계 완료', ...(skipped ? ['건너뜀 ' + skipped] : []), duration(elapsed),
  ].join(' · ') : '';
  const note = notice(progress);
  return (
    <View style={s.card}>
      <Pressable
        accessibilityRole={steps.length ? 'button' : undefined}
        accessibilityLabel={steps.length ? title + ', 단계 ' + (open ? '접기' : '펼치기') : undefined}
        aria-expanded={steps.length ? open : undefined}
        disabled={!steps.length}
        onPress={() => terminal ? setSummaryOpen(!summaryOpen) : setLiveOpen(!liveOpen)}
        style={s.header}
      >
        <View style={s.heading}>
          <Text style={s.title}>{title}</Text>
          {!!summary && <Text style={s.summary}>{summary}</Text>}
        </View>
        {steps.length > 0 && <Text style={s.toggle}>{open ? '단계 접기 ▴' : '단계 펼치기 ▾'}</Text>}
      </Pressable>
      {!!note && (
        <View style={s.notice} accessibilityLiveRegion="polite">
          {!timeline && <ActivityIndicator size="small" color={colors.blue} />}
          <Text style={s.note}>{note}</Text>
        </View>
      )}
      {visibleSteps.map(step => (
        <View key={step.id}>
          {open && step.id === 'dense1' && <Text style={s.parallel}>병렬 재정렬 경로</Text>}
          <StageRow step={step} serverTime={serverTime} delta={delta} live={!!ticking}
            detailed={open && (showAll || step.status === 'running' || step.status === 'failed')} />
        </View>
      ))}
      {open && !terminal && (pending > 0 || includePending) && (
        <Pressable accessibilityRole="button" aria-expanded={includePending} style={s.more} onPress={() => setIncludePending(!includePending)}>
          <Text style={s.toggle}>{includePending ? '진행한 단계만 보기' : '대기 단계 ' + pending + '개 포함해 전체 보기'}</Text>
        </Pressable>
      )}
      {!!liveReviewHref && (
        <Link href={liveReviewHref} target="_blank" rel="noopener noreferrer" style={s.reviewLink}>
          검수 사이트에서 실시간으로 보기
        </Link>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  card: { width: '100%', maxWidth: 660, alignSelf: 'flex-start', borderWidth: 1, borderColor: '#DCE4F0',
    borderRadius: 14, backgroundColor: '#F9FBFE', paddingHorizontal: 14, paddingVertical: 8, gap: 4 },
  header: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 10 },
  heading: { flex: 1, minWidth: 0, gap: 2 },
  title: { color: colors.navy, fontFamily: fonts.bold, fontSize: 14, lineHeight: 21 },
  summary: { color: '#53647A', fontFamily: fonts.regular, fontSize: 12, lineHeight: 18 },
  toggle: { color: '#3258A9', fontFamily: fonts.medium, fontSize: 12 },
  notice: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingBottom: 5 },
  note: { flex: 1, color: '#485D78', fontFamily: fonts.regular, fontSize: 13, lineHeight: 20 },
  parallel: { color: '#3E5CA0', fontFamily: fonts.medium, fontSize: 12, lineHeight: 18, marginVertical: 4 },
  step: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: '#DCE4F0', paddingHorizontal: 8, paddingVertical: 8, gap: 2 },
  compact: { paddingVertical: 4 },
  active: { borderTopWidth: 0, borderLeftWidth: 3, borderColor: colors.blue, borderRadius: 5, backgroundColor: '#EDF2FF' },
  failed: { borderTopWidth: 0, borderLeftWidth: 3, borderColor: colors.danger, borderRadius: 5, backgroundColor: '#FFF2EF' },
  stepHeading: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', flexWrap: 'wrap', columnGap: 8 },
  stepName: { flexShrink: 1, color: colors.ink, fontFamily: fonts.medium, fontSize: 13, lineHeight: 21 },
  status: { fontFamily: fonts.medium, fontSize: 11, lineHeight: 18, fontVariant: ['tabular-nums'] },
  description: { color: '#4D6077', fontFamily: fonts.regular, fontSize: 12, lineHeight: 19 },
  activity: { color: '#284F9F', fontFamily: fonts.medium, fontSize: 12, lineHeight: 19 },
  more: { minHeight: 40, justifyContent: 'center', alignSelf: 'flex-start', paddingHorizontal: 8 },
  reviewLink: { alignSelf: 'flex-start', color: '#3258A9', fontFamily: fonts.medium, fontSize: 12,
    lineHeight: 20, paddingVertical: 10, paddingHorizontal: 8, textDecorationLine: 'underline' },
});
