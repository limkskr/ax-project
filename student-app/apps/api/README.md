# GenAIus API

Node.js 22.23.2 서버가 질문과 대화 이력을 받아 GenAIus를 실행합니다. API 키는 서버의 로컬 `.env`에 설정합니다. 앱에서 보내는 요청에는 `pipeline: "genaius"`가 포함됩니다.

- `GET /api/health`의 `pipelines.genaius`에서 선택한 공급자, 모델, 색인 세대와 문단 수를 확인합니다.
- `POST /api/chat`은 답변과 출처, 실행 기록을 반환합니다. `POST /api/genaius/progress`로 발급한 티켓을 사용하면 실행 중인 단계를 조회할 수 있습니다.
- `src/genaius/pipeline.mjs`는 단계 순서, `prompts.mjs`는 단계별 지시문, `retrieval.mjs`는 BM25와 두 임베딩 모델, `src/groq.mjs`는 LLM 호출을 담당합니다.

[설치·실행·모델 교체](../../README.md)
