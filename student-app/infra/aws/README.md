# 오리건 EC2에서 학생 실험판 운영

Ubuntu 24.04 LTS x86_64 전용 인스턴스 한 대에서 Caddy가 팀원별 로그인과 HTTPS를 처리한다. 브라우저는 같은 호스트의 학생 앱과 `/api`를 사용한다. Node API는 루프백에서 실행하며, 두 임베딩은 Linux CPU에서 계산한다. 언어모델은 운영자가 지정한 팀 서버 또는 Groq에 연결한다. 배포 뒤에는 개발용 맥과 GCP 터널을 끌 수 있다.

## 호스트 준비

- AWS 리전은 오리건 `us-west-2`를 선택한다. 2 vCPU, RAM 8 GiB, 암호화한 gp3 30 GiB를 시작 사양으로 잡는다. 보안 그룹은 TCP 80·443을 허용하고 SSH 22는 운영자의 IP로 제한한다. 애플리케이션 포트 3001은 외부에 열 필요가 없다.
- 인스턴스에 고정 공인 IPv4를 연결한다. 팀 도메인의 A 레코드를 이 IP로 지정하거나 `kit-공인IP.sslip.io`를 사용한다. 후자의 예시는 `kit-203-0-113-12.sslip.io`이며 실제 IP를 넣어야 한다. 인스턴스 중지·시작 후에도 주소를 유지하려면 Elastic IP를 유지한다. 공인 IPv4와 EBS 요금은 인스턴스를 중지한 동안에도 발생할 수 있다.
- 운영자는 SSH로 접속하고 팀원은 브라우저 HTTPS 주소만 사용한다. 외부 CA가 호스트를 검증한 뒤 Caddy가 인증서를 발급하고 갱신한다. Caddy와 모델 API에 필요한 HTTPS 송신을 허용한다. [Caddy 자동 HTTPS](https://caddyserver.com/docs/automatic-https) · [sslip.io 주소](https://sslip.io/)

## 로컬 패키징

프로젝트 루트에서 Node 22.23.2와 설치된 모바일 의존성을 사용한다. 처음 받은 개발 사본은 먼저 `npm --prefix apps/mobile ci`를 실행한다. 현재 검색 세대와 두 체크포인트가 있는 원본 작업공간에서 다음을 실행한다.

```sh
python3 infra/aws/build.py release output/aws/kit-release.tar.gz
python3 infra/aws/build.py models output/aws/kit-models.tar
(cd output/aws && shasum -a 256 kit-release.tar.gz kit-models.tar > SHA256SUMS)
```

첫 파일은 Expo 정적 웹, 실행 API, 카탈로그, 고정 색인 한 세대, CPU 검색기와 설치 스크립트를 담는다. 두 번째 파일은 모델별 가중치, 토크나이저, 설정 파일 총 여섯 개를 담는다. 모델 파일이 같은 버전이면 업데이트 때 재전송할 필요가 없다. 배포 패키지와 체크섬 목록은 운영자 SSH 경로로 옮긴다. 셸 예시의 `kit-oregon`은 운영자 SSH 설정에 등록한 호스트 별칭이다.

```sh
ssh kit-oregon 'mkdir -p -m 700 ~/kit-upload'
scp output/aws/{kit-release.tar.gz,kit-models.tar,SHA256SUMS} kit-oregon:kit-upload/
ssh kit-oregon
cd ~/kit-upload
sha256sum -c SHA256SUMS
release_dir=$(mktemp -d)
tar -xzf kit-release.tar.gz -C "$release_dir"
```

## 모델 설정과 첫 실행

서버에서 처음 한 번 아래 파일을 만들고 `sudoedit`로 값을 입력한다. 업데이트할 때는 기존 파일을 그대로 사용한다. 각 값은 systemd 환경파일의 `이름=값` 형식이다.

```sh
sudo install -d -m 0700 /etc/kit-ai
sudo touch /etc/kit-ai/provider.env
sudo chmod 0600 /etc/kit-ai/provider.env
sudoedit /etc/kit-ai/provider.env
```

팀 모델 서버를 사용하는 예시에서 주소와 모델 ID는 운영자가 확인한 값으로 바꾼다.

```dotenv
GENAIUS_PROVIDER=openai-compatible
GENAIUS_REMOTE_BASE_URL=https://llm.example.org/v1
GENAIUS_REMOTE_MODEL=team-model-id
GENAIUS_REMOTE_API_KEY=
```

서버가 Bearer 인증을 사용하면 전용 키도 입력한다. 모델이 요구하는 경우 `GENAIUS_REMOTE_RESPONSE_FORMAT=prompt` 또는 `GENAIUS_REMOTE_TOKEN_FIELD=max_completion_tokens`를 설정한다. Groq를 선택하면 `GENAIUS_PROVIDER=groq`, `GROQ_API_KEY`, `GROQ_MODEL`을 입력한다. 검수 사이트로 자동 동기화하려면 서버 환경파일에 기존 `GENAIUS_REVIEW_TOKEN`과 `GENAIUS_REVIEW_WRITE_KEY`가 필요하다. 자격증명이 없는 경우 검수 기록은 해당 인스턴스의 전용 SQLite에 대기한다. 완료한 실행의 JSON은 `/var/lib/kit-ai-runtime/traces`에 저장한다. 검수 재전송 큐는 같은 디렉터리 아래 `review-sync`에 둔다. 원본 실행 기록 조회는 서버 안에서 운영자만 할 수 있다.

```sh
# 호스트 이름과 첫 팀원 ID를 실제 값으로 바꾼다. 팀원 비밀번호는 프롬프트에서 입력한다.
sudo bash "$release_dir/infra/aws/install.sh" kit-203-0-113-12.sslip.io "$PWD/kit-models.tar" teamlead
```

설치기는 Node·Caddy의 고정 다운로드 해시와 모델 여섯 파일의 해시를 확인한다. 현재 색인을 읽고 두 CPU 검색 경로가 예상 공지를 반환하는지 검사한 뒤 새 릴리스를 활성화한다. API와 Caddy를 systemd에 등록하고 공개 인증서로 연결했을 때 웹·API가 모두 HTTP 401로 로그인 요청을 보내는지 확인한다.

## 팀원 접속과 확인

```sh
sudo bash /opt/kit-ai/current/infra/aws/team-user.sh set minji
sudo bash /opt/kit-ai/current/infra/aws/team-user.sh remove minji
```

`set`은 계정 생성과 비밀번호 변경에 사용한다. 팀원에게 HTTPS 주소와 개별 계정을 비공개로 전달한다. 브라우저에서 로그인한 뒤 기본정보 → 교수 선택 → 새 대화 → 자유 질문을 열고 “겨울방학 계절수업 수강료 납부 기간은?”을 보낸다. 답변·근거 카드·완료된 단계가 보여야 선택한 언어모델까지 연결된 것이다. `/api/health`는 모델 설정과 색인 상태를 검사한다.

```sh
curl -sS -o /dev/null -w '%{http_code}\n' "https://$KIT_HOST/api/health"
curl --user teamlead "https://$KIT_HOST/api/health"
sudo systemctl status kit-ai caddy
sudo journalctl -u kit-ai -u caddy -n 60
```

위 확인 명령은 `KIT_HOST`에 실제 DNS 호스트명을 설정하고 실행한다. 첫 요청은 401, 두 번째는 비밀번호 입력 후 JSON의 `pipelines.genaius.configured`가 true여야 한다. 비공개 검수 사이트의 사용 권한은 별도다. 릴리스 교체 후에도 모델 환경파일과 팀 계정은 각각 `/etc/kit-ai`와 `/etc/caddy/kit-team`에 남는다. 모델·검수 키를 변경한 뒤에는 `sudo systemctl restart kit-ai`로 반영한다.
