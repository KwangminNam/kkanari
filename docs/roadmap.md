# 앞으로 할 일

kkanari는 개발 중이다. 지금까지 된 것과 확인된 것은 [poc-checklist.md](poc-checklist.md)에 있다. 이 문서는 다음에 할 일이다. 위에 있을수록 먼저 한다.

## 다음

| 할 일 | 왜 | 메모 |
|---|---|---|
| **기존 환경 이관 리허설** | 실제 사용자 대부분이 가는 경로인데 끝까지 해 본 적이 없다 | 테스트 계정에 "옛 방식" 사이트(루트 파일, 403→`/index.html` 오류 응답, `s3 sync` CI)를 만들고, 초당 여러 요청을 보내며 [adoption.md](adoption.md) 순서대로 옮긴다. 전환 중 실패 요청 0건이 목표 |
| **기본 수집기 PoC** (외부 도구 없이 자동 롤백) | 오류 수집 도구가 없는 팀도 자동 롤백을 쓰게 한다 | 런타임이 비콘(`/releases/_beacon?r=<릴리스>&e=0\|1`)을 보내고, 엣지 함수가 바로 응답하고, CloudFront 로그 → CloudWatch Logs 지표 필터 → 이미 있는 `cloudwatch` 공급자로 읽는다. 확인할 것: 로그 전달 방식과 지연, 비용, 성능, 개인정보 고지 |
| GitHub Actions 워크플로 실측 | `init`이 만드는 세 워크플로를 실제로 돌려 본 적이 없다 | OIDC 역할, `production` 환경 승인, cron 지연, 자동 롤백 시 종료 코드 5 |
| 실제 브라우저 테스트 (Playwright) | 지금은 curl로만 확인했다 | 뒤로 가기 캐시, 탭을 열어 둔 채 롤백, 모바일 Safari, `reloadOnChunkError` |

## 그다음

| 할 일 | 메모 |
|---|---|
| Sentry·Datadog 실제 계정으로 확인 | Datadog은 버전 검색어(`version:`)와 오류 종류 속성(`@issue.id`)이 문서로 확인되지 않았다 |
| Next.js static export 실제 배포 | App Router의 RSC 페이로드(`.txt`)가 전환 뒤 열린 탭에서 어떻게 되는지 |
| Vue·Svelte 예제와 실측 | "React 전용이 아니다"의 근거 |
| `static` 모드 404 페이지 | 사용자 지정 오류 응답이 `_stable/404.html`을 가져올 때 요청 함수를 다시 거치는지 (거치면 `.html` 차단에 걸린다) |
| 기존 viewer-request 함수와 자동 합치기 | 지금은 손으로 합친다 ([adoption.md](adoption.md#기존-함수와-합치기)) |
| `attach --prepare` 실측 | 테스트 환경은 Terraform이 만들어서 CLI가 KVS·함수를 만드는 경로를 안 거쳤다 |
| 서울 밖 엣지의 반영 시간 | 서울에서만 쟀다 (약 12~15초) |

## 출시 전에

| 할 일 | 메모 |
|---|---|
| 라이선스 정하기 | 지금은 없다. 정하기 전까지는 남이 코드를 쓸 수 없다 |
| npm 공개 | `@kkanari` 조직 만들기, 패키지 5개 배포, README의 "소스에서 설치" 절 정리 |
| CLI 영어 출력 | 지금은 메시지가 한국어뿐이다 |
| Node 22로 올리기 | AWS SDK가 2027년 1월부터 Node 22 이상을 요구한다고 경고한다 |
| 취약점 제보 창구 | [security.md](security.md) 끝에 "미정"으로 남아 있다 |
| 전문 보안 감사 | 받은 적 없다. 2026-12-21에 외부 코드 검토(지적 18개)는 받았고, 그중 보안 항목은 실측한 뒤 고쳤다 |
