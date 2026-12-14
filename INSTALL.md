# Agy Hub 설치 및 운영 가이드 (`hub.rostor.kr`)

- **도메인**: `https://hub.rostor.kr` (Cloudflare DNS + NPM)
- **프로젝트 경로**: `/workspace/agy-hub`
- **준비 완료 상태**: `.env` 및 `worker/.env.agy1~3` 생성 완료 (`APP_DOMAIN=hub.rostor.kr`, `APP_PORT=7683`, `SESSION_SECRET` 최초 기동 시 자동 생성)

---

## 1단계. 메인 서버(OCI) Docker 빌드 · 실행 · 초기 PIN 설정

```bash
cd /workspace/agy-hub

# 1. ARM64 네이티브 빌드 및 백그라운드 실행
docker compose up -d --build

# 2. 정상 기동 확인 ("status":"ok" 확인)
curl -s http://127.0.0.1:7683/api/health

# 3. 초기 PIN 설정 (6~12자리 숫자 2회 입력)
docker compose run --rm set-pin
```

---

## 2단계. Cloudflare DNS + NPM 연결

### 2-1. Cloudflare DNS
- **Type**: `A` / **Name**: `hub` / **IPv4**: OCI 공인 IP / **Proxy**: ON (주황 구름 가능)

### 2-2. NPM → Proxy Hosts → Add Proxy Host
1. **Details 탭**
   - **Domain Names**: `hub.rostor.kr`
   - **Scheme**: `http`
   - **Forward Hostname / IP**: OCI 내부 IP (또는 Docker 게이트웨이 `172.17.0.1` / 동일 Docker 네트워크 연결 시 `agy-hub`)
   - **Forward Port**: `7683` *(동일 Docker 네트워크로 `agy-hub` 직접 연결 시에만 내부 포트 `8000`)*
   - **Block Common Exploits**: ON
   - **Websockets Support**: ON
2. **SSL 탭**
   - SSL 인증서 선택/발급 + **Force SSL**: ON + **HTTP/2 Support**: ON
3. **Advanced 탭** *(실시간 SSE 스트리밍 필수)*
   ```nginx
   proxy_buffering off;
   proxy_cache off;
   proxy_read_timeout 3600s;
   ```

> **NPM 502 에러 시**: `docker network ls`로 NPM 네트워크 이름 확인 후 `/workspace/agy-hub/docker-compose.yml`에 `npm-net`을 연결하고 NPM Forward Hostname을 `agy-hub`로 변경하세요.

접속 확인: 브라우저에서 `https://hub.rostor.kr` → 1단계 PIN으로 입장.

---

## 3단계. 안드로이드 PWA 설치 & 푸시 알림 켜기

1. 안드로이드 **Chrome**에서 `https://hub.rostor.kr` 접속 후 PIN 로그인
2. Chrome 우측 상단 메뉴(`⋮`) → **홈 화면에 추가**
3. 하단 **설정** 탭 → **안드로이드 / 웹 푸시 알림 (PWA)**:
   - 기기 별칭 입력 → **이 기기 알림 켜기** → 알림 허용
   - **테스트 알림** 버튼 클릭해 푸시 수신 확인

---

## 4단계. Agy 워커 3대 연결

### 4-1. Worker용 API 키 발급
1. `https://hub.rostor.kr` → **설정 & 보안 → API 키 관리**
2. 이름 입력 (예: `agy-workers`), 권한 **`agy:worker`** 체크 → **키 발급** 후 키 복사 (`agyk_...`)

### 4-2. 같은 OCI 서버의 Agy 실행 (1번 · 2번)
`/workspace/agy-hub/worker/.env.agy1`, `.env.agy2`의 `AGY_WORKER_TOKEN=`에 발급받은 키를 붙여넣고 실행합니다(필요 시 `AGY_WORKER_NAME`, `AGY_WORKDIR` 수정):
```bash
cd /workspace/agy-hub/worker
chmod +x run_bridge.sh agy_bridge.py send_push.py

nohup ./run_bridge.sh ./.env.agy1 > bridge-1.log 2>&1 &
nohup ./run_bridge.sh ./.env.agy2 > bridge-2.log 2>&1 &
```

### 4-3. 별도(원격) 서버의 Agy 실행 (3번)
별도 서버로 `/workspace/agy-hub/worker/agy_bridge.py`와 `.env.agy3`를 복사한 뒤, `.env.agy3`의 `AGY_WORKER_TOKEN=`에 키를 넣고 실행합니다(이미 `AGY_HUB_URL=https://hub.rostor.kr` 설정 완료):
```bash
set -a && source .env.agy3 && set +a
nohup python3 agy_bridge.py > bridge-3.log 2>&1 &
```

몇 초 후 웹 **Agy 콘솔**에 연결된 Agy들이 초록 불(온라인)로 표시되면 선택해서 명령·파일·결과 회신을 주고받을 수 있습니다.

---

## 5단계. 외부 스크립트 푸시 테스트 (텔레그램 대체)

웹 **설정 & 보안 → API 키 관리**에서 **`push:write`** 권한 키를 발급받은 뒤 테스트:
```bash
curl -X POST https://hub.rostor.kr/api/push \
  -H "Authorization: Bearer <push:write_키>" \
  -H "Content-Type: application/json" \
  -d '{"topic":"system","title":"설치 완료","body":"| 항목 | 상태 |\n|---|---|\n| hub.rostor.kr | 정상 |"}'
```
