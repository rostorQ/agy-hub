# Agy Hub (v1.0)

OCI Ampere A1 (Linux ARM64) Docker + **Cloudflare DNS + Nginx Proxy Manager (NPM)** 환경에서 운영하는 개인용 푸시 알림 허브 & Agy 원격 컨트롤 센터입니다.

## 주요 기능 (Phase 1~4 전체 구현)
1. **PIN 잠금 메인 화면**: 6~12자리 숫자 키패드 + 키보드 입력, Argon2id 해싱, `CF-Connecting-IP`/`X-Forwarded-For` 기반 5회 실패 시 지수 백오프 잠금, `HttpOnly + Secure + SameSite=Strict` 쿠키 세션, 즉시 잠금, PIN 변경, 인증 감사 로그
2. **토픽별 푸시 저장 & Rich 뷰어**: `POST /api/push` 수신 API, Markdown(GFM 표·코드 복사·이미지 확대), JSON 카드, FTS5 + 한글 부분 검색, 고정/보관/모두 읽음, 실시간 SSE 반영
3. **안드로이드 PWA & Web Push 알람**: VAPID 키 자동 생성, Chrome "홈 화면에 추가" 설치, 브라우저 종료 상태 푸시 수신 및 알림 클릭 시 해당 메시지로 바로 이동, 토픽별 무음, 방해금지 시간(DND, KST, 긴급 예외)
4. **Agy 원격 명령 콘솔 & 파일 연동**: 웹에서 `agy` 명령 실행 및 `--conversation` 대화 이어하기, 실시간 스트리밍 출력, 파일 업로드(`/workspace/_uploads/`), 생성 아티팩트 미리보기(`/workspace/_artifacts/`), 완료 시 자동 안드로이드 푸시 알람

---

## 1. 설치 및 실행 (Docker + NPM)

### ① 환경 변수 설정
```bash
cd /workspace/agy-hub
cp .env.example .env
openssl rand -hex 32   # 출력값을 .env의 SESSION_SECRET에 입력
```
`.env`에서 `APP_DOMAIN`, `SESSION_SECRET`(필요 시 `APP_PORT`)을 설정합니다.

### ② 컨테이너 빌드 및 실행
```bash
docker compose up -d --build
```

### ③ 초기 PIN 설정 (필수, 서버 CLI)
```bash
docker compose run --rm agy-hub python -m app.cli set-pin
```

### ④ Cloudflare DNS + NPM 연결
1. **Cloudflare DNS**: 서브도메인 A 레코드 → OCI 공인 IP (Proxy 주황 구름 ON 가능)
2. **NPM → Proxy Hosts → Add Proxy Host**:
   - **Domain Names**: `hub.yourdomain.com`
   - **Scheme**: `http` / **Forward**: 서버 내부 IP(또는 동일 Docker 네트워크 시 `agy-hub`) / **Port**: `8000`
   - **Websockets Support**: ON
   - **SSL 탭**: SSL 적용 + **Force SSL** ON + **HTTP/2 Support** ON
   - **Advanced 탭** (실시간 SSE 스트리밍 필수):
     ```nginx
     proxy_buffering off;
     proxy_cache off;
     proxy_read_timeout 3600s;
     ```

---

## 2. 안드로이드 PWA 설치 & 푸시 알림 활성화
1. 안드로이드 Chrome에서 `https://<보유-도메인>` 접속 후 PIN 입력
2. Chrome 메뉴(⋮) → **홈 화면에 추가** (앱처럼 전체 화면 실행)
3. 하단 **설정** 탭 → **이 기기 알림 켜기** 클릭 → 알림 허용 → **테스트 알림**으로 수신 확인

---

## 3. 외부 스크립트에서 푸시 보내기 (텔레그램 대체)
웹 UI → **설정 & 보안 → API 키 관리**에서 `push:write` 권한 키를 발급받은 뒤 사용합니다.

```bash
# curl 예시
curl -X POST https://hub.yourdomain.com/api/push \
  -H "Authorization: Bearer <발급받은_API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{
    "topic": "system",
    "title": "서버 백업 완료",
    "body": "| 항목 | 결과 |\n|---|---|\n| DB | 성공 |\n| 용량 | 124MB |",
    "format": "markdown",
    "priority": "normal",
    "tags": ["backup", "oci"]
  }'

# Python CLI 헬퍼 예시
export AGY_HUB_URL="http://127.0.0.1:8000"
export AGY_PUSH_TOKEN="<발급받은_API_KEY>"
python3 /workspace/agy-hub/worker/send_push.py \
  --topic alerts --priority high --title "디스크 경고" --body "사용률 **92%** 도달"
```

---

## 4. Agy 원격 명령 브릿지 워커 실행 (다중 Agy 3대 지원)
`agy`가 3개(서로 다른 컨테이너/서버/워크스페이스)라면 **각 `agy` 환경에서 `AGY_WORKER_ID`만 다르게 지정해 워커를 실행**하면 웹 콘솔에 3개가 자동으로 표시되고 원하는 Agy를 골라 명령을 보낼 수 있습니다.

1. 웹 UI → **설정 & 보안 → API 키 관리**에서 **`agy:worker`** 권한으로 키 발급 (1개 공용 또는 Agy별 3개 발급)
2. 각 `agy` 환경마다 설정 파일 생성 (예: `.env.agy1`, `.env.agy2`, `.env.agy3`):
   ```bash
   cd /workspace/agy-hub/worker
   cp .env.worker.example .env.agy1
   # AGY_HUB_URL=https://hub.yourdomain.com (같은 서버면 http://127.0.0.1:8000)
   # AGY_WORKER_TOKEN=<발급받은_키>
   # AGY_WORKER_ID=agy-1       (2번은 agy-2, 3번은 agy-3)
   # AGY_WORKER_NAME=Agy 1번   (웹 UI에 표시될 이름, 예: 개발Agy / 운영Agy / 리서치Agy)
   # AGY_WORKDIR=/workspace
   chmod +x run_bridge.sh agy_bridge.py send_push.py
   ```
3. 각 Agy 환경에서 워커 실행:
   ```bash
   nohup /workspace/agy-hub/worker/run_bridge.sh /workspace/agy-hub/worker/.env.agy1 > bridge-1.log 2>&1 &
   nohup /workspace/agy-hub/worker/run_bridge.sh /workspace/agy-hub/worker/.env.agy2 > bridge-2.log 2>&1 &
   nohup /workspace/agy-hub/worker/run_bridge.sh /workspace/agy-hub/worker/.env.agy3 > bridge-3.log 2>&1 &
   ```
4. 웹 UI → **Agy 콘솔**에서 연결된 3대의 Agy 중 원하는 대상을 클릭(또는 **자동(빈 Agy)**)해 명령을 전송할 수 있습니다. 이전 대화의 **이어하기**를 누르면 해당 대화를 실행했던 Agy가 자동으로 선택됩니다.
