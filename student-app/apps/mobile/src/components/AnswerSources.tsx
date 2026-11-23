import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import * as Linking from 'expo-linking';
import { BookOpen, ChevronDown, ChevronUp, ExternalLink, Paperclip } from 'lucide-react-native';
import type { AnswerSource, SearchInfo } from '../domain/types';
import { colors, fonts } from '../theme';

function noticeOf(source: AnswerSource) {
  if (source.articleUrl) return source.articleUrl;
  const url = new URL(source.url);
  if (url.searchParams.get('mode') === 'download' && url.searchParams.has('articleNo')) {
    url.searchParams.set('mode', 'view');
    url.searchParams.delete('attachNo');
  }
  return url.href;
}
function SourceGroup({
  noticeUrl,
  sources,
  onOpen,
}: {
  noticeUrl: string;
  sources: AnswerSource[];
  onOpen(url: string): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const attachments = new Map<string, { name: string; cited: boolean }>();
  for (const source of sources) {
    for (const f of source.attachments ?? [])
      if (!attachments.has(f.url)) attachments.set(f.url, { name: f.fileName, cited: false });
    if (
      source.fileName ||
      (source.url !== noticeUrl && new URL(source.url).searchParams.get('mode') === 'download')
    ) {
      attachments.set(source.url, {
        name: source.fileName || source.location?.split(' · ')[0] || '첨부파일',
        cited: true,
      });
    }
  }
  const other = [...attachments.values()].filter((f) => !f.cited).length;
  return (
    <View style={s.card}>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={sources[0].title + ' 공지 원문 열기'}
        onPress={() => onOpen(noticeUrl)}
        style={s.notice}
      >
        <BookOpen size={16} color={colors.blue} />
        <View style={s.heading}>
          <Text style={s.kicker}>공지 원문</Text>
          <Text style={s.title}>{sources[0].title}</Text>
        </View>
        <ExternalLink size={15} color={colors.blue} />
      </Pressable>
      {sources.map((src) => (
        <View key={src.id} style={s.evidence}>
          <Text style={s.location}>
            [{src.number}] {src.location?.split(' · /')[0] || (src.fileName ?? '게시글 본문')}
          </Text>
          {src.quotes?.map((quote) => (
            <Text key={quote} selectable style={s.quote}>
              {quote}
            </Text>
          ))}
        </View>
      ))}
      {other > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
          style={s.files}
        >
          <Paperclip size={14} color={colors.muted} />
          <Text style={s.filesLabel}>공지의 첨부파일 {other}개</Text>
          {expanded ? (
            <ChevronUp size={14} color={colors.muted} />
          ) : (
            <ChevronDown size={14} color={colors.muted} />
          )}
        </Pressable>
      )}
      {[...attachments]
        .filter(([, v]) => v.cited || expanded)
        .map(([url, file]) => (
          <Pressable
            key={url}
            accessibilityRole="link"
            accessibilityLabel={file.name + ' 첨부파일 열기'}
            onPress={() => onOpen(url)}
            style={s.file}
          >
            <Paperclip size={14} color={colors.blue} />
            <Text style={s.fileName}>
              {file.cited ? '인용한 첨부 · ' : ''}
              {file.name}
            </Text>
            <ExternalLink size={13} color={colors.blue} />
          </Pressable>
        ))}
    </View>
  );
}
export function AnswerSources({ sources = [], search }: { sources?: AnswerSource[]; search?: SearchInfo }) {
  const [error, setError] = useState('');
  if (!sources.length && !search?.notices.length) return null;
  const groups = new Map<string, AnswerSource[]>();
  for (const source of sources) {
    const url = noticeOf(source);
    if (!groups.has(url)) groups.set(url, []);
    groups.get(url)!.push(source);
  }
  function open(url: string) {
    setError('');
    void Linking.openURL(url).catch(() =>
      setError('자료를 열지 못했어요. 연결을 확인하고 다시 눌러 주세요.'),
    );
  }
  return (
    <View style={s.wrap}>
      {[...groups].map(([url, rows]) => (
        <SourceGroup key={url} noticeUrl={url} sources={rows} onOpen={open} />
      ))}
      {search?.notices.map((text, i) => (
        <Text key={i} style={s.location}>
          {text}
        </Text>
      ))}
      {!!error && (
        <Text accessibilityLiveRegion="polite" style={s.error}>
          {error}
        </Text>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  wrap: { marginTop: 12, gap: 8 },
  card: {
    borderWidth: 1,
    borderColor: '#DCE5F1',
    borderRadius: 11,
    padding: 12,
    gap: 8,
    backgroundColor: '#FBFCFE',
  },
  notice: { flexDirection: 'row', alignItems: 'center', gap: 9, minHeight: 44 },
  heading: { flex: 1, minWidth: 0, gap: 2 },
  kicker: { fontFamily: fonts.medium, fontSize: 11, color: '#4B69A2' },
  title: { fontFamily: fonts.bold, fontSize: 13, lineHeight: 20, color: colors.ink },
  evidence: { borderLeftWidth: 2, borderLeftColor: '#CDD9EF', paddingLeft: 10, gap: 3 },
  location: { fontFamily: fonts.medium, fontSize: 11, lineHeight: 18, color: '#52657F' },
  quote: { fontFamily: fonts.regular, fontSize: 13, lineHeight: 21, color: '#374861' },
  files: { minHeight: 36, flexDirection: 'row', alignItems: 'center', gap: 6 },
  filesLabel: { fontFamily: fonts.medium, fontSize: 12, color: '#52657F' },
  file: { flexDirection: 'row', alignItems: 'center', gap: 7, minHeight: 38 },
  fileName: { fontFamily: fonts.medium, fontSize: 12, lineHeight: 20, color: colors.blue, flex: 1 },
  error: { fontFamily: fonts.medium, color: colors.danger, fontSize: 12 },
});
