import { Redirect, useLocalSearchParams } from 'expo-router';
import { getProfessor } from '../catalog';
import { useAppStore } from '../state/store';

export default function PreviousEvaluationRoute() {
  const { professorId } = useLocalSearchParams<{ professorId?: string }>();
  const session = useAppStore((s) => s.session);
  if (!session.profile) return <Redirect href="/profile" />;
  const id = getProfessor(professorId ?? '')?.id ?? session.lastProfessorId;
  return id ? (
    <Redirect href={{ pathname: '/chat/[professorId]', params: { professorId: id, start: 'scripted' } }} />
  ) : (
    <Redirect href="/professors" />
  );
}
