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
| 설정 파일: `routing.mode` 제거(SPA만), 기본 폴더 `_kk`, 유효 시간 | 완료 (가짜 AWS로만 확인) |
| KVS 두 키(`<key>`, `<key>.run`)와 `UpdateKeys`, 호출 수 세기 (24-1, 24-3) | 완료 (가짜 AWS로만 확인) |
| 계산만 하는 `applyAction`: canary, set, rollback, finish | 완료 (가짜 AWS로만 확인) |
| 공통 쓰기 경로 `runAction`: R1(본 것과 다르면 멈춤), R2, 재시도 4번, 이력 파일 | 완료 (가짜 AWS로만 확인) |
| S3: 릴리스 올리기, 앱 소유자(`owner.json`), 이력, 루트 `index.html` ETag | 완료 (가짜 AWS로만 확인) |
| 명령: `canary`, `set`, `rollback`, `finish`, `status`, `history`. `deploy`·`promote`·`revert`는 안내 후 2 | 완료 (가짜 AWS로만 확인) |
| 다음 명령 안내 한곳에서 만들기 (R5)와 그 명령을 실제로 실행하는 테스트 | 완료 (가짜 AWS로만 확인) |
| KVS 호출 수 예산 테스트 (24-5의 ①) | 완료 (가짜 AWS로만 확인) |
| 최소 Terraform (함수 옵션 `id`·`now`, 첫 "카나리 없음" 값) | |
| 새 구조의 README | |
| 개인 AWS에서 한 바퀴 | |

알파에 넣지 않는 것: 자동 진행과 스케줄러, 지표와 자동 롤백, 알림, `ui`, 미리 보기와 대상, GitHub Actions.
`<key>.run`의 형식은 처음부터 24-1대로 쓰고 `pl`, `gd`는 `null`로 둔다. 유효 시간은 24시간이고 `set`을 하면 다시 24시간이 된다.

## 알파 뒤 (`legacy/`에서 옮길 것)

`tick`·`watch`(planner, guard), 지표 공급자, 알림, `ui`, `doctor`, `attach`·`detach`, `link`, `init`(CloudFormation), `simulate`, `list`·`prune`, `segment`·`fix`·`preview`, `approve`·`pause`·`resume`.

## 아직 안 맞는 곳

- 실제 AWS에서는 아직 한 번도 돌리지 않았다. `UpdateKeys`, 엣지 함수 안의 `Date.now()`, 함수가 직접 만드는 JSON 응답(`_canary/now`)은 실측이 필요하다.
- 앱 소유자 확인은 `owner.json`만 본다. 주인 파일이 지워졌을 때 다른 앱이 차지하는 것(H1)은 아직 막지 않는다.
- `provider.originPath`(버킷을 여러 서비스가 나눠 쓰는 경우)는 아직 없다. 버킷 루트의 `index.html`을 사내 배포로 본다.

- `infra/terraform`의 함수 옵션은 옛 모양(`routing`, `trailing_slash`, `proto = 2`)이다. 최소 Terraform 단위에서 고친다.
- `@kkanari/runtime`의 패널은 "없는 버전" 표시(`__cv_pin=-`)를 아직 읽지 않는다.
- `docs/`의 다른 문서와 README는 옛 구조를 설명한다.
