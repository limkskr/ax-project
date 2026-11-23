export const oldEvaluations = 'kit-rag-evaluations';
export const roomEvaluations = 'kit-rag-evaluations-v2';

export class LegacyStorageBusy extends Error {
  constructor() { super('이전 대화 기록을 정리하려면 다른 교수 AI 탭을 닫고 다시 불러와 주세요.'); }
}
