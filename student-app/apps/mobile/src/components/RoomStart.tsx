import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ArrowLeft, ChevronRight, ListOrdered, MessageSquare, X } from 'lucide-react-native';
import catalog from '../evaluation/catalog';
import { colors, fonts } from '../theme';

export function RoomStart({
  onCreate,
  onClose,
  initialScripted = false,
}: {
  onCreate(scriptId?: string): void;
  onClose?(): void;
  initialScripted?: boolean;
}) {
  const [chooseNotice, setChooseNotice] = useState(initialScripted && catalog.conversations.length > 0);
  return (
    <View style={s.box}>
      <View style={s.head}>
        {chooseNotice && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="대화 방식으로 돌아가기"
            onPress={() => setChooseNotice(false)}
            style={s.icon}
          >
            <ArrowLeft size={20} color={colors.ink} />
          </Pressable>
        )}
        <Text accessibilityRole="header" style={s.title}>
          {chooseNotice ? '테스트할 공지 선택' : '새 대화'}
        </Text>
        {onClose && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="새 대화 닫기"
            onPress={onClose}
            style={s.icon}
          >
            <X size={20} color={colors.muted} />
          </Pressable>
        )}
      </View>
      {chooseNotice ? (
        <ScrollView style={s.scroll} contentContainerStyle={{ gap: 4 }} keyboardShouldPersistTaps="handled">
          {catalog.conversations.map((script) => (
            <Pressable
              key={script.id}
              accessibilityRole="button"
              accessibilityLabel={script.label + ' 멀티턴 시작'}
              onPress={() => onCreate(script.id)}
              style={({ pressed }) => [s.notice, pressed && s.pressed]}
            >
              <Text style={s.noticeLabel}>{script.label}</Text>
              <Text style={s.turns}>{script.turns.length}턴</Text>
              <ChevronRight size={15} color={colors.muted} />
            </Pressable>
          ))}
        </ScrollView>
      ) : (
        <View style={s.options}>
          <Choice
            icon={<MessageSquare size={21} color={colors.blue} />}
            title="자유 질문"
            detail="궁금한 내용을 직접 입력해요."
            onPress={() => onCreate()}
          />
          {catalog.conversations.length > 0 && (
            <Choice
              icon={<ListOrdered size={21} color="#386F65" />}
              title="멀티턴 테스트"
              detail="공지 하나를 고르고 준비된 질문을 순서대로 보내요."
              onPress={() => setChooseNotice(true)}
            />
          )}
        </View>
      )}
    </View>
  );
}
function Choice({
  icon,
  title,
  detail,
  onPress,
}: {
  icon: React.ReactNode;
  title: string;
  detail: string;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={onPress}
      style={({ pressed }) => [s.choice, pressed && s.pressed]}
    >
      <View style={s.symbol}>{icon}</View>
      <View style={s.words}>
        <Text style={s.name}>{title}</Text>
        <Text style={s.detail}>{detail}</Text>
      </View>
      <ChevronRight size={18} color="#8290A6" />
    </Pressable>
  );
}
const s = StyleSheet.create({
  box: {
    width: '100%',
    maxWidth: 490,
    alignSelf: 'center',
    flexShrink: 1,
    minHeight: 0,
    backgroundColor: colors.surface,
    borderRadius: 20,
    padding: 20,
    gap: 14,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  title: { flex: 1, fontFamily: fonts.bold, color: colors.ink, fontSize: 22, letterSpacing: -0.7 },
  icon: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  options: { gap: 10 },
  choice: {
    borderWidth: 1,
    borderColor: '#DEE5F0',
    borderRadius: 14,
    padding: 14,
    flexDirection: 'row',
    gap: 12,
    alignItems: 'center',
  },
  symbol: {
    width: 42,
    height: 42,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    backgroundColor: '#F1F5FA',
  },
  words: { flex: 1, minWidth: 0, gap: 3 },
  name: { fontFamily: fonts.bold, fontSize: 15, color: colors.ink },
  detail: { fontFamily: fonts.regular, fontSize: 13, lineHeight: 21, color: '#5B6B82' },
  scroll: { flexShrink: 1 },
  notice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 47,
    paddingHorizontal: 10,
    borderRadius: 8,
  },
  noticeLabel: { flex: 1, fontFamily: fonts.medium, fontSize: 15, color: colors.ink },
  turns: { fontFamily: fonts.regular, fontSize: 12, color: '#52657F' },
  pressed: { backgroundColor: colors.blueSoft },
});
