# 구조 변경 진행 상황 (`next` 브랜치)

평소 배포는 사내 방식(버킷 루트) 그대로 두고, 위험한 기능만 kkanari로 카나리 배포하는 구조로 바꾸는 중이다.
기준 문서는 2차 검토 문서(2026-12-22)의 21번, 22번, 24번과 "진행 순서"다. 이 파일은 어디까지 했는지만 적는다.

`main`은 옛 구조(모든 배포를 kkanari로) 그대로다. 다 되면 `next`를 `main`에 합친다.

## 방식

- 옛 CLI는 `packages/cli/legacy/`로 옮겼다. 빌드와 테스트에서 빠져 있다. 새 구조로 옮길 때 참고만 하고, 옮긴 것은 지운다.
- 새 CLI는 `packages/cli/src/`에 테스트와 함께 새로 만든다. 옛 진행 기록(`state.json`)에 맞춰 고쳤다가 다시 KVS로 옮기는 두 번 일을 피하려는 것이다.

## 알파 (가장 작은 한 바퀴)

목표: 개인 AWS의 시험용 사이트에서 `canary` → 5% → `set` → `rollback`, 그리고 `canary` → 사내 배포(`aws s3 sync`) → `finish`.

| 단위 | 상태 |
|---|---|
| 옵션 오타 막기 (18-6) | 완료 (`main`) |
| IPv6 대역 제거, 봇 이름 (9번, 18-15) | 완료 (`main`) |
| 엣지 함수: 루트 통과, KVS 값 v2, 만료, `_canary/now`, 없는 버전 표시 (21-2, 21-4, 18-10, H15) | 완료. 요청 8,358B, 응답 2,138B |
| 설정 파일: `routing.mode` 제거(SPA만), 기본 폴더 `_kk`, 유효 시간 | 완료  |
| KVS 두 키(`<key>`, `<key>.run`)와 `UpdateKeys`, 호출 수 세기 (24-1, 24-3) | 완료  |
| 계산만 하는 `applyAction`: canary, set, rollback, finish | 완료  |
| 공통 쓰기 경로 `runAction`: R1(본 것과 다르면 멈춤), R2, 재시도 4번, 이력 파일 | 완료  |
| S3: 릴리스 올리기, 앱 소유자(`owner.json`), 이력, 루트 `index.html` ETag | 완료  |
| 명령: `canary`, `set`, `rollback`, `finish`, `status`, `history`. `deploy`·`promote`·`revert`는 안내 후 2 | 완료  |
| 다음 명령 안내 한곳에서 만들기 (R5)와 그 명령을 실제로 실행하는 테스트 | 완료  |
| KVS 호출 수 예산 테스트 (24-5의 ①) | 완료  |
| 최소 Terraform (함수 옵션 `id`·`now`, 첫 "카나리 없음" 값, 역할의 `UpdateKeys`) | 완료 (실제 적용) |
| 새 구조의 README | 완료 (`README.md`, `README.ko.md`) |
| 개인 AWS에서 한 바퀴 | 완료 (2026-12-22, 아래 실측) |

알파에 넣지 않는 것: 자동 진행과 스케줄러, 지표와 자동 롤백, 알림, `ui`, 미리 보기와 대상, GitHub Actions.
`<key>.run`의 형식은 처음부터 24-1대로 쓰고 `pl`, `gd`는 `null`로 둔다. 유효 시간은 24시간이고 `set`을 하면 다시 24시간이 된다.

## 베타 (알파 뒤, `legacy/`에서 옮기는 순서)

| 단위 | 상태 |
|---|---|
| `doctor`: KVS, 버킷(사내 배포·폴더 주인·정책), 배포(함수 연결·옵션·KVS 연결·오리진·캐시 키), 사이트(함수 응답·설정 확인값·브라우저 캐시·카나리 화면), 저장소(`sync --delete`), `--preflight`, `--fix`(첫 값만) | 완료. 실제 AWS에서 확인 |
| `canary`가 올린 파일을 사이트 주소로 받아 **내용**까지 비교 (SPA 오류 응답이 200을 주는 경우) | 완료 |
| 테스트용 가짜 사이트(`src/testing/site.ts`): 실제 엣지 함수의 판단을 그대로 돌린다 | 완료 |
| 지표 판정: 카나리와 나머지(전체 − 카나리) 비교, 나머지 표본이 모자라면 판정 보류, 이상한 값은 "읽지 못함" (4번, 17-3) | 완료 |
| 지표 공급자(HTTP, CloudWatch, Sentry, Datadog RUM, custom): release 없이 부르면 전체. 요청마다 10초 제한 | 완료 (실제 Sentry·Datadog으로는 확인하지 못함) |
| 일정과 기준을 시작할 때 KVS에 저장 (`pl`, `gd`) | |
| `tick`: 만료 정리, 유효 시간 연장, 지표 판정, 자동 롤백, 단계 올리기, 승인 대기 | |
| `approve`·`pause`·`resume`, `canary --watch` | |
| 알림 | |
| `ui` | |
| `--plan`, 스케줄러 Lambda + Terraform | |
| `segment`·`fix`·`preview`, `approve`·`pause`·`resume`, `list`·`prune` | |
| `init`(CloudFormation), `attach`·`detach`, `link`, `simulate` | |

`doctor`에 아직 없는 것: 예상 비용 계산(24-5의 ③), 스케줄러 생존 시각, 지표 연결 확인. 스케줄러와 지표를 옮길 때 함께 넣는다.

## 실측 (개인 AWS, 2026-12-22)

시험용 배포에 Terraform을 적용하고(추가 2, 변경 4, 삭제 0) 버킷 루트에 평범한 Vite 빌드를 사내 배포 삼아 올린 뒤 실제 명령으로 돌렸다.

| 본 것 | 결과 |
|---|---|
| 카나리 없음 | 화면·파일 응답에 쿠키와 `x-canary-*`가 없다. 원본의 `Cache-Control` 그대로 |
| `canary --weight 5` | 빌드 → 올림 8개 → 방문자 4,000명 중 5.05%. 두 번째 요청에서 쪽이 바뀐 사람 0 |
| `set 50` | 2,000명 중 47.7%. 틀린 ID를 주면 3으로 끝나고 바꾸지 않는다 |
| `rollback` | 약 51초에 모든 엣지 반영. 고정 쿠키가 남은 사람은 `__cv_pin=-`(60초)를 받고 루트로 간다 |
| 유효 시간 5분 | 만료 시각 1초 안에 모두 루트. 엣지 함수의 `Date.now()`가 쓸 만하다. 명령은 "유효 시간이 지나 꺼짐"이라고 한다 |
| 만료 뒤 안내된 `canary --release … --weight …` | 그대로 실행된다 |
| `finish` | 루트 배포 전 3으로 거절, `aws s3 sync`로 루트를 바꾼 뒤 성공 |
| 동시에 `set` 3개 | 셋 다 0. 다시 읽고 써서 끝난다 (`UpdateKeys` + `IfMatch`) |
| KVS 값 손상 | 방문자 500명 모두 루트, `_canary/now`는 `null`. `set`·`rollback`은 1, `rollback --force`로 덮어쓴다 |
| KVS 키 삭제 | `status`·`rollback`·`canary` 모두 "확인하지 못했다", 쓰지 않는다. `terraform apply`가 첫 값을 다시 넣는다 |
| 막힌 주소 | `/_kk/<id>/index.html`·`_release.json`·폴더 404, `_canary/*` 403, `_canary/now` 200 `no-store` |
| 문서 17-2 | SPA 오류 응답으로 나가는 루트 화면에는 쿠키가 안 붙고(viewer-response가 안 돈다), 파일 응답에 붙는다. 설계대로다 |

**함수 떼기 연습 (2026-12-22).** Terraform으로 함수 두 개를 떼고 `doctor --preflight`를 돌린 뒤 다시 붙였다.

| 뗀 상태에서 본 것 | 결과 |
|---|---|
| `/_kk/_canary/owner.json`, `/_kk/_canary/history/`, `/_kk/<id>/_release.json` | 버킷 정책이 막아 내용이 보이지 않는다(오류 응답이 루트 화면을 준다) |
| `/_kk/<id>/index.html` | **카나리 빌드가 열린다.** 함수가 막던 것이라 뗀 동안에는 주소를 아는 사람이 볼 수 있다. 버킷 정책으로는 막을 수 없다(막으면 카나리가 깨진다). `doctor --preflight`가 알린다 |
| `doctor --preflight` | 실패 0. 다시 붙인 뒤 `doctor`도 실패 0 |
| `doctor` (붙인 상태) | Terraform의 대상 정의와 설정 파일이 다른 것을 실제로 잡았다. 설정의 키를 틀리게 주면 `--fix`가 값을 넣지 않는다 |

실측에서 고친 것: 남은 시간이 "23시간 60분"으로 나오던 것, 값이 없을 때 `status`가 0으로 끝나던 것, "지금 카나리 없음이다"라는 문장.

실측하지 않은 것: KVS API 호출 수(가짜 AWS에서만 센다), 실제 브라우저, 역할 정책으로 제한된 자격 증명(관리자 자격 증명으로 돌렸다).

## 아직 안 맞는 곳

- `_canary/now`는 만료된 카나리도 KVS 값 그대로 보여 준다. 읽는 쪽(`ui`, `tick`)이 `e`를 지금 시각과 비교해야 한다.
- AWS SDK가 Node 20에서 버전 경고를 찍는다(2027년 1월부터 Node 22 필요). `engines`를 올릴지 정해야 한다.
- 앱 소유자 확인은 `owner.json`만 본다. 주인 파일이 지워졌을 때 다른 앱이 차지하는 것(H1)은 아직 막지 않는다.
- `provider.originPath`(버킷을 여러 서비스가 나눠 쓰는 경우)는 아직 없다. 버킷 루트의 `index.html`을 사내 배포로 본다.
- `@kkanari/runtime`의 패널은 "없는 버전" 표시(`__cv_pin=-`)를 아직 읽지 않는다.
- `docs/`의 다른 문서는 옛 구조를 설명한다.
