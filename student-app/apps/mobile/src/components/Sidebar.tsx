import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { ChevronRight, ListOrdered, MessageSquare, Plus, Search, X } from 'lucide-react-native';
import { Brand } from './Brand';
import { ProfessorAvatar } from './ProfessorAvatar';
import { getProfessor } from '../catalog';
import { useAppStore } from '../state/store';
import { roomLabel } from './room-label';
import { colors, fonts } from '../theme';

type Props = {
  activeProfessorId: string;
  activeRoomId?: string;
  onClose?(): void;
  onFindProfessor(): void;
  onNewRoom(): void;
  onProfessor(id: string): void;
  onRoom(id: string): void;
};
export function Sidebar({
  activeProfessorId,
  activeRoomId,
  onClose,
  onFindProfessor,
  onNewRoom,
  onProfessor,
  onRoom,
}: Props) {
  const session = useAppStore((s) => s.session);
  const ids = [...new Set([activeProfessorId, ...session.professorIds])];
  return (
    <View style={s.sidebar}>
      <View style={s.brand}>
        <Brand compact />
        {onClose && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="대화 목록 닫기"
            onPress={onClose}
            style={s.icon}
          >
            <X size={20} color={colors.muted} />
          </Pressable>
        )}
      </View>
      <Pressable accessibilityRole="button" onPress={onNewRoom} style={s.newRoom}>
        <Plus size={18} color="white" />
        <Text style={s.newText}>새 대화</Text>
      </Pressable>
      <View style={s.section}>
        <Text style={s.label}>교수별 대화</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="다른 교수 찾기"
          onPress={onFindProfessor}
          style={s.find}
        >
          <Search size={15} color={colors.blue} />
          <Text style={s.findText}>교수 찾기</Text>
        </Pressable>
      </View>
      <ScrollView contentContainerStyle={s.list}>
        {ids.map((id) => {
          const professor = getProfessor(id);
          if (!professor) return null;
          const active = id === activeProfessorId;
          const rooms = session.conversations
            .filter((r) => r.professorId === id)
            .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
          return (
            <View key={id} style={s.group}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={professor.name + ' 교수 AI 선택'}
                accessibilityState={{ selected: active }}
                onPress={() => onProfessor(id)}
                style={s.line}
              >
                <ProfessorAvatar professor={professor} size={32} />
                <Text numberOfLines={1} style={s.name}>
                  {professor.name} 교수 AI
                </Text>
                <Text style={s.count}>{rooms.length}</Text>
              </Pressable>
              {active &&
                rooms.map((room) => {
                  const selected = room.id === activeRoomId,
                    Icon = room.mode === 'scripted' ? ListOrdered : MessageSquare;
                  const label = roomLabel(room, session.conversations);
                  return (
                    <Pressable
                      key={room.id}
                      accessibilityRole="button"
                      accessibilityLabel={label + ' 대화 열기'}
                      accessibilityState={{ selected }}
                      onPress={() => onRoom(room.id)}
                      style={({ pressed }) => [s.room, selected && s.selected, pressed && { opacity: 0.72 }]}
                    >
                      <Icon size={15} color={selected ? colors.blue : '#738097'} />
                      <Text numberOfLines={1} style={[s.roomText, selected && { color: colors.blue }]}>
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
            </View>
          );
        })}
      </ScrollView>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="내 기본정보 수정"
        onPress={() => {
          onClose?.();
          router.push({ pathname: '/profile', params: { edit: '1' } });
        }}
        style={s.profile}
      >
        <View style={s.initial}>
          <Text style={s.initialText}>{session.profile?.name.charAt(0)}</Text>
        </View>
        <Text style={s.profileText}>{session.profile?.name}</Text>
        <ChevronRight size={15} color={colors.muted} />
      </Pressable>
    </View>
  );
}
const s = StyleSheet.create({
  sidebar: { flex: 1, backgroundColor: '#F5F7FB', paddingTop: 18 },
  brand: {
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  icon: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  newRoom: {
    marginHorizontal: 16,
    marginTop: 25,
    backgroundColor: colors.blue,
    borderRadius: 11,
    minHeight: 45,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  newText: { fontFamily: fonts.bold, fontSize: 14, color: 'white' },
  section: {
    marginTop: 20,
    marginHorizontal: 19,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  label: { fontFamily: fonts.medium, fontSize: 12, color: '#596A83' },
  find: { flexDirection: 'row', alignItems: 'center', gap: 5, minHeight: 43 },
  findText: { fontFamily: fonts.medium, color: colors.blue, fontSize: 12 },
  list: { paddingHorizontal: 12, paddingBottom: 24, gap: 8 },
  group: { gap: 3 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 7, minHeight: 48 },
  name: { flex: 1, minWidth: 0, fontFamily: fonts.bold, fontSize: 14, color: colors.ink },
  count: { fontFamily: fonts.regular, fontSize: 12, color: '#63758E', paddingHorizontal: 5 },
  room: {
    marginLeft: 20,
    paddingLeft: 12,
    paddingRight: 8,
    borderRadius: 8,
    minHeight: 42,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
  },
  selected: { backgroundColor: '#E6EDFC' },
  roomText: { flex: 1, minWidth: 0, fontFamily: fonts.medium, fontSize: 13, color: '#53657E' },
  profile: {
    marginHorizontal: 18,
    minHeight: 67,
    gap: 10,
    flexDirection: 'row',
    alignItems: 'center',
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  initial: {
    height: 32,
    width: 32,
    borderRadius: 10,
    backgroundColor: '#E4EAF4',
    alignItems: 'center',
    justifyContent: 'center',
  },
  initialText: { fontFamily: fonts.medium, color: '#536981' },
  profileText: { flex: 1, fontFamily: fonts.medium, fontSize: 13, color: colors.ink },
});
