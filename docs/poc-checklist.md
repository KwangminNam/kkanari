# 실측 결과와 남은 확인 항목

2026-12-20에 실제 AWS 계정(ap-northeast-2, 서울 엣지 ICN53)에서 돌려 본 결과다. 테스트 환경 구성은 [`poc/terraform/main.tf`](../poc/terraform/main.tf)에 있다.

## 실측에서 찾아 고친 결함

로컬 테스트를 모두 통과한 상태에서 실제 AWS가 찾아낸 것들이다.

| # | 결함 | 영향 | 수정 |
|---|---|---|---|
| 1 | **요청 함수가 CloudFront 런타임에서 실행되지 않았다.** `parseState(await cf.kvs().get(…))`처럼 함수 인자 자리에 `await`를 쓰면 `SyntaxError: await in arguments not supported`. AWS 문서에 없는 제약이다 | 모든 요청이 503. 사이트 전체가 죽는다 | `await` 결과를 변수에 먼저 받는다. 빌드 결과에 이 문법이 없는지 테스트가 검사한다 |
| 2 | **guard를 설정해도 `deploy --watch`에서 자동 롤백이 동작하지 않았다.** 지표 공급자를 만드는 조건이 명령 이름(`status`·`tick`·`watch`)만 봤고, 공급자가 없으면 "guard 없음"으로 취급해 그냥 진행했다 | 오류율 5% 릴리스가 stable까지 올라갔다 | `--watch`일 때도 공급자를 만든다. guard를 설정했는데 공급자가 없으면 "모름"으로 보고 올리지 않는다. 회귀 테스트를 넣었다 |
| 3 | **Terraform 모듈을 새 버킷과 함께 쓰면 plan이 실패했다.** 같은 apply에서 만드는 버킷의 ARN은 plan 때 정해지지 않아 `count`를 계산하지 못한다 | 새 프로젝트에서 모듈을 못 쓴다 | 변수를 `bucket_arn`에서 `bucket_name`으로 바꿨다 |
| 4 | `attach`/`detach`가 전파 완료를 너무 일찍 판단했다. 바꾼 직후 상태가 아직 `Deployed`로 읽히고, `Deployed` 뒤에도 엣지 반영까지 수십 초가 더 걸린다 | 성공했는데 "아직 함수가 있다" 경고가 나왔다 | 첫 확인 전에 10초 기다리고, 엣지 반영을 최대 2분간 다시 본다 |
| 5 | CLI가 `--distribution E123`처럼 띄어 쓴 값 플래그를 읽지 못했다 | `init`이 안내하는 명령이 그대로는 실패했다 | 플래그 해석을 직접 구현했다 |

## 확인된 것

| 항목 | 결과 |
|---|---|
| 빌드된 함수가 `cloudfront-js-2.0`에서 실행된다 | ✅ (결함 1을 고친 뒤) |
| 함수 안의 `require('crypto').createHash('sha256')` | ✅ |
| `cf.kvs().get(key, { format: 'json' })` | ✅ |
| 함수 실행 비용 (compute utilization) | 요청 함수 14, 응답 함수 10 (한도 100). 목표 50 이하 |
| KVS가 비었을 때 `_stable` 폴더로 물러난다 | ✅ |
| **응답 함수가 요청 함수가 붙인 헤더를 본다** (원본 설계의 가장 큰 미확인 가정) | ✅ 응답에 `x-canary-release`·`x-canary-channel`·`Server-Timing`이 붙는다 |
| 쿠키 심기, `no-cache` 덮어쓰기, 자산의 `immutable` 유지 | ✅ |
| `/_canary/` 403, 릴리스 폴더 HTML 직접 요청 404, 경로 조작(`../`, `%2e%2e`, `%2f`) 400 | ✅ |
| KVS 쓰기 (`PutKey` + SigV4A + `IfMatch`) | ✅ 추가 설정 없이 동작 |
| S3 조건부 쓰기 (`If-None-Match`, `If-Match`), stable 미러 복사 | ✅ |
| 같은 내용의 재배포는 건너뛴다 | ✅ 6개 모두 건너뜀 |
| 비율 정확도 (`doctor --live`, 400 표본, 설정 50%) | 47.3%, 오차 범위 안 |
| 같은 쿠키는 같은 버전 | ✅ |
| 쿠키가 달라도 HTML 캐시가 갈리지 않는다 | ✅ 두 번째 요청부터 `Hit from cloudfront` |
| 자동 진행 10% → 30% → stable (대기 1분) | ✅ 사람 개입 없이 131초 |
| 자동 롤백 (canary 오류율 5%, stable 0.2%) | ✅ 첫 판단(4초)에 롤백, 종료 코드 5 (결함 2를 고친 뒤) |
| CloudWatch 지표로 자동 진행·자동 롤백 (`PutMetricData`로 `Release` 차원 지표를 넣음) | ✅ 정상 릴리스 10% → 30% → stable (135초), 오류 세션 5% 릴리스는 지표를 넣은 뒤 첫 판단에 롤백. 판정에 찍힌 값(1000개 중 50개, stable 0.20%)이 넣은 값과 같다 |
| 롤백된 릴리스의 JS 조각을 나중에 요청 (열린 탭) | ✅ 200 |
| 강제 지정: 허용 목록 밖은 무시, 미리 보기 302 + 고정 쿠키, `?__canary=off` 해제 | ✅ |
| `link --from-terraform`, `link --stack` | ✅ |
| `doctor` (상태·배포·저장소·실측) | ✅ 17개 정상 |
| `detach` → 루트로 (403), `attach` → 백업 저장 후 연결 | ✅ 63초 (결함 4를 고친 뒤) |
| **배포·전환·롤백을 10번 넘게, `detach`/`attach`까지 한 뒤 `terraform plan`** | ✅ **No changes (드리프트 0)** |
| `init --with-distribution`의 CloudFormation 템플릿 | ✅ 한 번에 `CREATE_COMPLETE`, 이어서 link → 첫 배포 → 응답 → doctor 12개 정상 |

### 반영 시간

| 동작 | 실측 |
|---|---|
| KVS 값 변경 → 서울 엣지 반영 | 약 12~15초 (원본 목표 10초보다 조금 길다) |
| 새 KVS에 첫 키를 넣은 뒤 반영 | 수 분 |
| 같은 엣지 안의 노드 사이 | 몇 초 동안 노드마다 다른 값을 볼 수 있다. 미리 보기 302가 한 번은 안 나오고 다음에 나왔다 |
| CloudFront 배포 설정 변경 (`attach`) | 약 1분 |

원본 G2("10초 안에")는 "15초 안팎"으로 고친다. 사용자가 체감하는 롤백 시간이다.

## 아직 확인하지 않은 것

| # | 항목 | 이유 |
|---|---|---|
| 1 | Sentry·Datadog 지표 공급자 | 계정이 없다. 자동 롤백 로직은 `custom`·`cloudwatch` 공급자로 실측했다. 남은 것은 각 API의 응답 형식이다. Datadog은 버전 검색어와 오류 종류 속성 이름도 문서로 확인하지 못했다 (`packages/cli/src/providers/`) |
| 2 | GitHub Actions 워크플로 (OIDC 역할, cron 지연) | 저장소가 없다 |
| 3 | `attach --prepare` (KVS·함수를 CLI가 만들기) | 테스트 환경은 Terraform이 만들었다 |
| 4 | 서울 밖 엣지의 반영 시간 | 서울에서만 쟀다 |
| 5 | 실제 브라우저(bfcache, 서비스 워커, 모바일 Safari) | curl로만 확인했다 |
| 6 | 사용자 지정 오류 응답이 `/<prefix>/_stable/404.html`을 가져올 때 요청 함수를 다시 거치는지 | 거친다면 `.html` 직접 요청 차단(404)에 걸린다. `static` 모드에서만 문제다 |
| 7 | Next.js static export(App Router)에서 전환 뒤 열린 탭의 RSC 페이로드 | 예제가 Vite뿐이다 |
| 8 | KMS 암호화 버킷 | 업로드 이어 가기가 MD5를 못 써 전부 다시 올린다. 동작은 맞고 느릴 뿐이다 |

## 법무

- `__cv` 쿠키는 IP·User-Agent의 해시(설치별 비밀값 포함)다. 쿠키 고지와 동의 대상인지 확인한다.
