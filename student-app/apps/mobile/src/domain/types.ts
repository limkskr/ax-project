import type { ExecutionSummary } from './progress';

export type Program = { id: string; name: string };
export type AcademicUnit = {
  id: string; name: string; studentSelectable: boolean;
  rosterStatus: 'confirmed' | 'partial' | 'pending';
  programs: Program[]; sourceUrl: string;
};
export type Membership = {
  unitId: string; programId: string | null;
  kind: 'primary' | 'adjunct' | 'advising' | 'faculty' | 'listed' | 'emeritus';
  sourceUrl: string; checkedAt: string; browseProgramIds?: string[];
};
export type Professor = { id: string; name: string; isEmeritus: boolean; memberships: Membership[] };
export type StudentProfile = {
  name: string; studentNumber: string; grade: string; unitId: string; programId: string | null;
};
export type ProfileInput = Omit<StudentProfile, 'programId'> & { programId: string | null | undefined };
export type ProfileErrors = Partial<Record<keyof StudentProfile, string>>;
export type AnswerSource = {
  id: string; number: number; sourceId: string; title: string; url: string;
  scope: 'common' | 'program'; category: string; programIds: string[];
  quotes?: string[]; location?: string; partId?: string; blockId?: string; blockIds?: string[];
  articleUrl?: string; fileName?: string; attachments?: { fileName: string; url: string }[];
  publishedAt: string | null; fetchedAt: string; stale: boolean; limitations: string[];
};
export type SearchInfo = { status: 'grounded' | 'partial' | 'not_found'; sourceCount: number; notices: string[] };
export type ReviewTurn = { turnId: string; ordinal: number };
export type ReviewSync = { status: string; reason?: string };
export type ChatMessage = {
  id: string; role: 'user' | 'assistant'; content: string; createdAt: number;
  status: 'pending' | 'complete' | 'failed';
  pipeline?: 'genaius'; traceId?: string;
  review?: ReviewTurn; reviewSync?: ReviewSync; error?: string;
  execution?: ExecutionSummary;
  unconfirmedReply?: { content: string; traceId?: string; sources?: AnswerSource[]; search?: SearchInfo };
  sources?: AnswerSource[]; search?: SearchInfo;
};
export type Conversation = {
  id: string; professorId: string; createdAt: number; lastOpenedAt: number; messages: ChatMessage[];
  pipeline: 'genaius'; reviewRunId: string; reviewStartedAt: string;
} & ({ mode: 'free'; scriptId?: never } | { mode: 'scripted'; scriptId: string });
export type SessionData = {
  version: 2; userId: string; profile: StudentProfile | null;
  professorIds: string[]; conversations: Conversation[]; lastProfessorId: string | null; lastRoomId: string | null;
};
