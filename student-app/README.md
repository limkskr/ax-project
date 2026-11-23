# 국립금오공과대학교 교수AI · 학생 앱과 GenAIus

교수를 선택해 자유질문이나 멀티턴 시나리오를 실행하는 Expo 앱과 GenAIus 서버입니다. 팀원은 같은 파이프라인에서 프롬프트, 검색 방식, LLM을 바꿔 결과를 비교할 수 있습니다. 배포판을 바로 사용하려면 팀 계정으로 [학생 웹앱](https://kit-54-218-78-97.sslip.io)에 로그인하세요.

## 처음 실행하기

Node.js 22.23.2와 Python 3.12(64비트)를 설치한 후 아래 두 명령으로 시작합니다.

```sh
git clone https://github.com/limkskr/ax-project.git
cd ax-project/student-app
```

**macOS 또는 Linux**

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r workers/knowledge/genaius/requirements-cpu.txt
.venv/bin/python scripts/prepare-search.py
cp -n apps/api/.env.example apps/api/.env
```

**Windows PowerShell**

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r workers/knowledge/genaius/requirements-cpu.txt
.\.venv\Scripts\python.exe scripts/prepare-search.py
if (!(Test-Path apps/api/.env)) { Copy-Item apps/api/.env.example apps/api/.env }
```

1. 준비 스크립트가 CPU용 Qwen3-Embedding-0.6B와 EmbeddingGemma 2의 지정된 버전(합계 약 2.5 GiB)을 받아 6개 파일의 SHA-256을 확인합니다. 최초 실행에는 인터넷과 모델 저장 공간이 필요합니다. 이후에는 같은 파일과 색인을 재사용합니다.
2. `apps/api/.env`를 열어 `GROQ_API_KEY=`에 본인의 [Groq 키](https://console.groq.com/keys)를 입력하세요. 기본 답변 모델은 `qwen/qwen3.8-27b`입니다.
3. `npm run dev:web`을 실행하세요. 첫 실행에 앱 패키지를 설치하고 API(3001)와 Expo(8081)를 시작합니다. [로컬 앱](http://localhost:8081)을 열어 기본정보 → 교수 → 새 대화 → 자유질문으로 이동하세요.
4. **“모의 프로젝트 실습실은 며칠 전까지 예약해야 해?”**라고 물어보세요. 예제 근거는 ‘사용일 이틀 전까지’입니다. 후속 질문으로 “그럼 취소는 언제까지야?”를 보내면 ‘사용일 전날까지’라는 별도 문단을 찾을 수 있습니다. 가상 공지에는 학교 공식 원문이 없어 앱의 공식 출처 링크 목록에서는 제외합니다.

UI만 수정할 때는 Python·키 설정을 생략하고 `npm run dev:web`을 실행해도 됩니다. 실기기는 같은 개발망에서 `npm run dev`가 표시하는 Expo 주소를 사용합니다. 기본 개발 API는 LAN에서 접근할 수 있으므로 신뢰하는 네트워크에서 실행하세요. API만 시작하려면 `npm run api`를 사용합니다. 상태 확인은 [로컬 API 상태](http://localhost:3001/api/health)의 `pipelines.genaius`에서 합니다. `indexReady`는 색인 상태이며 실제 LLM 호출과 임베딩까지 확인하려면 위 질문을 보내세요.

## AWS와 같은 10개 공지로 평가하기

개발 예제는 가상 공지 1건·2문단입니다. AWS 검증판은 고정공지 10건·793개 검색 단위를 사용합니다. **80개 사전 작성 질문과 AWS 답변을 비교할 때는 팀 전용 색인**을 사용하세요. 팀 담당자에게 `genaius-pinned-index.zip`을 비공개로 받아 로컬 API를 종료한 후 아래처럼 풉니다. ZIP은 다운로드 폴더 등 Git 작업 폴더 바깥에 두세요.

```sh
# macOS/Linux · student-app 폴더에서 실행
mkdir -p apps/api/data/genaius/index
unzip -o ~/Downloads/genaius-pinned-index.zip -d apps/api/data/genaius/index
```

```powershell
# Windows PowerShell · student-app 폴더에서 실행
Expand-Archive "$HOME/Downloads/genaius-pinned-index.zip" -DestinationPath apps/api/data/genaius/index -Force
```

모델 준비를 아직 하지 않았다면 앞의 준비 스크립트를 실행하세요. 이미 활성 색인이 있으면 예제로 교체하지 않습니다. API를 다시 시작하고 상태의 `index.noticeCount=10`, `index.corpusCount=793`, `index.generation` 값이 `0b83d01f28b863b2ce3501df8af2fac105e2305ec0608b4cfa1f2dcb56030822`인지 확인하세요. 대화방을 만들 때 공지별 시나리오를 고르면 다음 질문이 입력창에 준비됩니다. 답변은 해당 방의 이전 실제 답변을 이어서 생성합니다.

## LLM 교체하기

`apps/api/.env`에서 다음 중 하나를 설정합니다. 앱 재빌드나 문서 재임베딩 없이 질의 재작성·가상 문단 생성·관련성 판정·최종 답변에 선택한 모델을 사용합니다. 팀 모델 서버는 OpenAI 호환 `POST /chat/completions`와 한국어 JSON 응답을 지원해야 합니다.

| 사용 위치 | 설정할 값 |
|---|---|
| Groq | `GENAIUS_PROVIDER=groq`, `GROQ_MODEL`, `GROQ_API_KEY` |
| 같은 컴퓨터에서 실행하는 모델 | `GENAIUS_PROVIDER=local`, `GENAIUS_LOCAL_BASE_URL=http://127.0.0.1:11434/v1`, `GENAIUS_LOCAL_MODEL` |
| 다른 컴퓨터나 클라우드의 팀 모델 | 아래 HTTPS 예시 사용. API 주소에는 서버의 버전 경로까지 입력 |

```dotenv
GENAIUS_PROVIDER=openai-compatible
GENAIUS_REMOTE_BASE_URL=https://llm.example.org/v1
GENAIUS_REMOTE_MODEL=team-model-id
GENAIUS_REMOTE_API_KEY=
```

인증이 필요한 팀 서버라면 마지막 줄에 그 서버의 전용 키를 입력합니다. 모델 서버가 `response_format`을 지원하지 않으면 `GENAIUS_REMOTE_RESPONSE_FORMAT=prompt`, 토큰 상한 필드가 다르면 `GENAIUS_REMOTE_TOKEN_FIELD=max_completion_tokens`를 설정합니다. 로컬 서버는 다음 요청부터 파일을 다시 읽습니다. AWS에서 팀 전체의 모델을 바꾸는 절차는 [운영 안내](infra/aws/README.md)에 있습니다.

## 무엇을 수정하고 어디서 확인하나요?

| 수정할 내용 | 파일 |
|---|---|
| 교수 선택, 자유·멀티턴 대화방, 진행 단계 UI | [학생 앱 화면](apps/mobile/src/screens/) · [대화 상태](apps/mobile/src/state/) |
| 공지별 멀티턴 질문 목록 | [평가 질문](apps/mobile/src/evaluation/questions.json) |
| LLM 단계와 프롬프트 | [파이프라인](apps/api/src/genaius/pipeline.mjs) · [프롬프트](apps/api/src/genaius/prompts.mjs) |
| BM25, 후보 합치기, 이중 임베딩 재정렬과 순위 결합 | [검색기](apps/api/src/genaius/retrieval.mjs) · [색인과 임베딩](workers/knowledge/genaius/) |
| 모델 공급자·JSON 출력 검사·재시도 | [모델 연결](apps/api/src/groq.mjs) · [단계별 호출](apps/api/src/genaius/model.mjs) |

개발 중에는 **앱의 대화창에서 진행 단계·답변·출처**를 확인합니다. 로컬 실행 기록은 `apps/api/data/genaius/review-sync/`에 보관합니다. 별도 JSON 기록이 필요하면 `GENAIUS_TRACE_DIR`에 비공개 로컬 폴더의 절대 경로를 지정하세요. AWS 실행은 [팀 검수 사이트](https://kit-professor-ai-review.legendimgod.chatgpt.site/rag-evaluation/dialogues)에 실시간 반영됩니다. 로컬 실험을 해당 사이트에 보내려면 운영자의 검수 전송 자격증명이 필요하며, 이를 비워두어도 로컬 대화와 테스트는 작동합니다.

## 테스트

```sh
npm --prefix apps/mobile ci
npm test
npm run check
```

자동 테스트는 모의 LLM을 사용합니다. 실제 LLM·두 임베딩 모델·색인을 함께 확인하려면 위 자유질문을 실행하세요. 학교 공지 검증에는 같은 질문·색인 세대·모델 설정을 사용하고 검수 기록의 단계별 소요 시간과 출처를 비교하세요.

개인 키는 `apps/api/.env`에만 두세요. `EXPO_PUBLIC_*` 값은 학생 기기의 번들에 들어갑니다. SSH 키, 팀 로그인 목록, 실행 이력, 모델 캐시, 실제 공지 색인은 Git에서 제외합니다. GitHub 커밋과 AWS 배포는 별도로 진행합니다.
