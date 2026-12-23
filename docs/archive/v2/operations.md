# 운영

## 평소 배포

```
10:00  PR 머지 → kkanari deploy --watch → c3d4e5f 5%
10:30  watch: 지표 정상 → 25%
11:30  watch: 다음 단계는 승인 필요 → Slack 알림, 작업 종료
11:42  승인자가 control 워크플로에서 approve → c3d4e5f가 stable
```

`rollout.steps`가 없으면 `deploy`는 5%로 시작하고, 이후는 `set`·`promote`·`rollback`으로 직접 조절한다.

## 상황별

| 상황 | 명령 |
|---|---|
| canary에 문제가 있다 | `kkanari rollback --reason "결제 버튼 오류"` |
| **promote한 뒤에** 문제를 발견했다 | `kkanari revert` — 직전 stable로 돌아간다 |
| 더 예전 버전으로 가야 한다 | `kkanari list` → `kkanari promote <id>` |
| 잠깐 진행을 멈추고 지켜보고 싶다 | `kkanari pause` … `kkanari resume` |
| 비율을 직접 정하고 싶다 | `kkanari set 40` (자동 진행은 멈춘다) |
| 급해서 바로 전체에 내보낸다 | `kkanari deploy --weight 100` 또는 진행 중이면 `kkanari promote` |
| 진행 중인 canary를 새 커밋으로 바꾼다 | `kkanari deploy --replace` |
| QA가 미리 본다 | `https://shop.com/?__canary=canary` (`=stable`, `=<id>`, 해제는 `=off`). 앱 안 패널을 켜 두면 버튼으로 한다 |
| PR을 실제 도메인에서 본다 | `kkanari deploy --preview --release pr-123` → `?__canary=pr-123` → `kkanari preview rm pr-123` |
| 사내에 먼저 내보낸다 | 설정의 첫 단계를 `{ segments: ['internal'], pause: '1d' }`로 ([대상 지정 배포](#대상-지정-배포-링-배포)) |
| 진행 중인 canary를 특정 대상에게만 더 연다 | `kkanari segment on qa` (끄기는 `off`) |
| 옛 앱 웹뷰를 옛 프론트에 묶어 둔다 | `kkanari fix app-old <릴리스>` … `kkanari unfix app-old` |
| 지금 누가 무엇을 보는지 모르겠다 | `kkanari status`, `kkanari simulate /경로 --cookie <방문자 ID>` |
| 뭔가 이상하다 | `kkanari doctor`, `kkanari doctor --live https://shop.com/` |

`rollback`과 `revert`의 차이: `rollback`은 **canary를 멈춘다**(stable은 그대로). `revert`는 **stable을 바꾼다**.

## 자동 롤백이 동작하려면

1. 앱에서 오류 수집 도구의 release에 릴리스 ID를 넣는다.

   ```ts
   import { release } from '@kkanari/runtime'
   Sentry.init({ dsn: '…', release })
   ```

2. `kkanari.config.ts`에 `guard`를 넣는다.
3. `tick`·`watch`가 도는 곳에 토큰이 있다 (Sentry는 `SENTRY_AUTH_TOKEN`, Datadog은 `DD_API_KEY`·`DD_APP_KEY`, CloudWatch는 권한만).

도구별 설정은 [metrics.md](metrics.md)에 있다.

동작하지 않는 경우

| 상태 | 뜻 | 조치 |
|---|---|---|
| `판단 보류  표본 40/200` | canary 표본이 `minSamples`보다 적다. 올리지도 내리지도 않는다 | 기다리거나, 트래픽이 적은 서비스면 `minSamples`를 낮추거나 수동으로 운영한다 |
| `지표를 읽지 못함` | 공급자 호출 실패. 3회 연속이면 알림이 간다 | 토큰과 공급자 상태를 본다. **이 동안 자동 롤백은 없다** |
| 표본이 계속 0 | release 태그가 안 붙는다 | 1번을 확인한다. `release`가 `local`이면 플러그인이 빠진 것이다 |

오류가 명백하면(예: 세션 50개 중 30개 오류) `minSamples`를 기다리지 않고 롤백한다.

## 권한

역할을 둘로 나눈다. Terraform 모듈과 `init`의 템플릿이 만들어 준다.

**배포 역할** — `deploy`

| 동작 | 대상 |
|---|---|
| `s3:PutObject`, `s3:GetObject` | `<bucket>/<prefix>/*` |
| `s3:DeleteObject` | `<bucket>/<prefix>/_stable/*` |
| `s3:ListBucket` | `<bucket>` |
| `cloudfront-keyvaluestore:DescribeKeyValueStore`, `GetKey`, `PutKey` | KVS |
| `cloudwatch:GetMetricData` | `*` (`deploy --watch`가 CloudWatch 지표를 읽을 때) |

**제어 역할** — `set`, `approve`, `promote`, `rollback`, `revert`, `pause`, `resume`, `tick`, `watch`, `status`, `list`

| 동작 | 대상 |
|---|---|
| `s3:GetObject` | `<bucket>/<prefix>/*` |
| `s3:PutObject`, `s3:DeleteObject` | `<bucket>/<prefix>/_canary/*`, `<bucket>/<prefix>/_stable/*` |
| `s3:ListBucket` | `<bucket>` |
| KVS 세 동작 | KVS |
| `cloudwatch:GetMetricData` | `*` (guard가 CloudWatch 지표를 쓸 때) |

제어 역할은 릴리스 폴더에 쓸 수 없다. 다만 stable 미러(`_stable/`)에는 쓸 수 있고 미러는 KVS 장애 때 모든 방문자에게 나가므로, 승인 권한도 좁게 준다.

`prune`에는 `<prefix>/*`의 `s3:DeleteObject`가 더 필요하다. 따로 둔다.

CI에서 역할을 받을 때는 **리전 STS 엔드포인트**를 쓴다. KVS API는 SigV4A 서명을 쓰고, 전역 엔드포인트(`sts.amazonaws.com`)가 주는 토큰은 거절된다. `aws-actions/configure-aws-credentials`에 `aws-region`을 주면 된다.

### 버킷 정책

CloudFront(OAC)에는 `<prefix>/*`의 `s3:GetObject`만 주고, `<prefix>/_canary/*`와 `<prefix>/*/_release.json`은 거부한다. 진행 상태와 배포 기록이 엣지 함수 연결이 빠졌을 때도 방문자에게 나가지 않게 하기 위해서다. `init` 템플릿에는 들어 있고, 직접 관리하는 버킷은 [infra/terraform/README.md](../infra/terraform/README.md#버킷-정책)의 예시를 따른다. 자세한 내용은 [security.md](security.md)에 있다.

## 화면으로 보기

```bash
kkanari ui
```

터미널에 나온 주소(`http://127.0.0.1:<포트>/?token=…`)를 연다. 지금 나가는 버전과 방문자 100칸, 단계, canary·stable 오류율과 판정, 기록, 릴리스를 5초마다 새로 읽고, 비율 변경·승인·전체 전환·멈춤·롤백·되돌리기를 버튼으로 한다. 버튼은 CLI와 같은 코드를 타므로 결과도 같다. 기록에는 실행자 뒤에 `(ui)`가 붙는다.

- 자동 진행과 자동 롤백은 하지 않는다. 그건 CI의 tick이나 `kkanari watch`가 한다. 화면을 닫아도 계속 돈다.
- 이 컴퓨터(127.0.0.1)에서만 열린다. 주소에 든 일회용 토큰이 있어야 하고, 화면을 연 뒤 주소창에서 토큰을 지운다. 다른 사이트가 이 화면으로 요청을 보내 롤백시키지 못하게 `Origin`·`Host`를 확인한다.
- 포트는 기본으로 비어 있는 임의 포트다. `--port 3000`처럼 흔한 포트를 고르면 다른 개발 서버와 부딪힐 수 있다. 실제로 3000번을 다른 서버가 모든 주소로 잡고 있을 때, kkanari는 오류 없이 떴는데 브라우저는 다른 서버를 열었다.
- 배포(`deploy`), 정리(`prune`), 인프라 변경(`attach`)은 화면에서 하지 않는다.

## 앱 안 패널

운영 사이트 화면 구석에 뜨는 배지다. 이 화면의 채널(stable·canary·preview·fallback)과 릴리스 ID를 보여 주고, **내 브라우저 하나만** canary·stable로 고정하거나 풀어 준다. 다른 방문자에게는 영향이 없고, AWS 권한도 필요 없다.

| | `kkanari ui` | 앱 안 패널 |
|---|---|---|
| 바꾸는 범위 | 모든 방문자 | 내 브라우저 하나 |
| 누가 | 배포 담당 개발자 | QA, 기획자, 개발자 |
| 권한 | AWS 자격증명, 지표 API 키 | 없음 |

켜는 법

```ts
// vite.config.ts
canary({ panel: true })
```

- `?__kkanari_debug=1`로 들어오면 뜨고, 그 탭에서는 계속 뜬다. `?__kkanari_debug=0`이나 패널의 ×로 끈다.
- 고정된 화면이면 쿼리 없이도 뜬다. 고정을 풀 수단이 보여야 하기 때문이다.
- 일반 방문자는 로더(1KB 이하)만 받고, 패널 본체는 켤 때만 받는다. 로더는 `<script src>`로 불러서 인라인 스크립트를 막은 CSP에서도 동작한다.
- 버튼은 `?__canary=canary|stable|off`로 이동한다. 엣지가 그 순간의 릴리스 ID로 쿠키를 심으므로, 고정한 canary가 롤백되면 고정도 저절로 풀린다.
- 고정 쿠키는 도메인마다 따로다. `www`와 맨 도메인을 같이 쓰면 각각 고정한다.
- Next.js나 다른 빌드 도구에서는 직접 붙인다: `import('@kkanari/runtime/panel').then((m) => m.autoMountPanel())`.

엣지 함수가 이 기능 이전 버전이면 채널이 "알 수 없음"으로 나오거나 고정 버튼이 동작하지 않는다. Terraform을 다시 적용하거나 `kkanari attach`로 함수를 바꾼다.

## 대상 지정 배포 (링 배포)

비율 대신 "누구"로 먼저 연다. 사내(사무실·VPN 출구 IP)에 하루 → 일반 방문자 5% → 25% → 승인 후 100% 같은 순서다.

```ts
// kkanari.config.ts
segments: {
  internal: { ip: ['203.0.113.0/24', '198.51.100.7'] },
  qa: { header: { name: 'x-qa', value: 'on' } },
  'app-old': { userAgent: 'MyApp/[0-5]\\.' },   // 앱 6.0 미만의 웹뷰
},
rollout: {
  steps: [
    { segments: ['internal'], pause: '1d' },   // 비율 0, 사내만
    { weight: 5, pause: '30m' },               // 사내는 계속 canary
    { weight: 25, pause: '1h' },
    { weight: 100, approval: true },
  ],
},
```

- 조건(IP 대역, User-Agent 정규식, 헤더, 쿠키) 중 하나라도 맞으면 그 대상이다.
- IP 대역은 IPv4만 받는다(엣지 함수 크기 한도). IPv6로 접속한 사내 사용자는 IP로 구분되지 않고 일반 방문자처럼 비율에 따라 버전을 받는다. 회사 망과 CloudFront 배포가 모두 IPv6를 쓰면 헤더나 쿠키 조건을 쓴다. 설정에 IPv6 대역을 적으면 검증에서 거절한다.
- 켜진 대상은 이후 단계에도 이어진다. 5% 단계에서 직원이 다시 추첨으로 돌아가지 않는다.
- rollback·promote·revert는 켜진 대상을 끈다.
- 대상만 켠 단계(비율 0)는 표본이 적은 게 정상이라, tick이 "표본 부족"으로 멈추지 않고 대기 시간이 지나면 넘어간다. 오류율이 규칙을 넘으면 그대로 롤백한다. 사람이 보고 넘기려면 다음 단계에 `approval: true`를 둔다.
- 대상 정의는 엣지 함수 옵션에 들어간다. Terraform 모듈 변수 `segments`(또는 `kkanari attach --prepare`)로 함수에도 같은 값을 넣어야 하고, 다르면 `kkanari doctor`가 알린다.
- 한도: 대상 6개, IP 대역 모두 합쳐 12개, 경로 glob(`pagePatterns`+`alwaysStable`) 50개. CloudFront Functions의 요청당 실행량 한도와 코드 10KB 한도 때문이다(실측, [poc-checklist.md](poc-checklist.md#대상-지정-배포-2026-12-22)). 넘으면 설정 검증에서 막는다.

**고정 대상.** `kkanari fix app-old a1b2c3d`는 그 대상을 특정 릴리스에 묶는다. 카나리·전환과 상관없이 유지되고, `prune`은 그 릴리스를 지우지 않는다. 새 프론트가 옛 앱의 네이티브 브리지와 맞지 않을 때 쓴다. `kkanari unfix app-old`로 푼다.

**주의.**

- 접근 제어가 아니다. 헤더·쿠키는 누구나 붙일 수 있다. canary에 공개 전 기능이 있으면 피처 플래그와 인증으로 막는다.
- IP는 사무실·VPN 출구만 잡힌다. 재택·모바일 데이터로 접속한 직원은 빠진다. 개인 단위로 확실히 넣으려면 `?__canary=canary`(또는 앱 안 패널)를 함께 안내한다.
- 사내 사용 패턴은 일반 방문자와 달라서 오류율 비교가 흔들릴 수 있다.

## 알림

`notify.slack`(또는 `notify.webhook`)을 켜면 배포·전환·롤백·승인 요청을 보낸다.

```bash
SLACK_WEBHOOK_URL=https://hooks.slack.com/… kkanari notify --test
```

설정된 채널마다 시험 메시지를 하나 보내고 결과를 보여 준다. 하나라도 실패하면 종료 코드 1이다. AWS는 필요 없다. GitHub Actions에서는 수동 제어 워크플로의 `notify-test`로 CI의 Secrets까지 한 번에 확인한다.

알림이 빠지거나 실패해도 **명령은 끝까지 한다.** 알림 때문에 롤백이 막히면 안 되기 때문이다. 대신

- 출력 맨 끝에 "알림 문제"로 따로 보여 주고, `--json`에는 `notifyFailed`로 낸다.
- CI(`CI` 환경변수가 있을 때)에서는 종료 코드 6으로 끝내 작업을 실패로 표시한다. 롤백(5) 같은 더 중요한 종료 코드는 덮지 않는다.
- `kkanari doctor`는 kkanari를 실행하는 워크플로가 알림 환경변수를 넘기지 않으면 경고한다.

## 롤아웃 중에 머지하면

`init`이 만든 배포 워크플로는 `kkanari deploy --if-busy=skip`을 쓴다. 다른 canary가 진행 중이면 올리지 않고 성공으로 끝낸다. 롤아웃이 끝난 뒤 다음 머지가 최신 커밋을 내보낸다. 롤아웃이 끝났는데 최신 커밋이 아직 안 나갔으면 tick이 알린다.

| `--if-busy` | 다른 canary가 진행 중일 때 |
|---|---|
| `fail` (기본) | 종료 코드 3 |
| `skip` | 올리지 않고 성공 |
| `preview` | 미리 보기로만 올린다 (`?__canary=<id>`로 확인) |
| `replace` | 진행 중인 canary를 버리고 교체 (`--replace`와 같다) |

## 릴리스 정리

```bash
kkanari prune --dry-run
kkanari prune
```

남기는 것: stable, canary, 직전 stable, 미리 보기, 최근 `retention.keep`개, 최근 `retention.minAgeDays`일 안에 트래픽을 받았던 릴리스, 올라가는 중일 수 있는 폴더(24시간).

마지막 항목이 중요하다. 탭을 열어 둔 사용자는 며칠 뒤에도 그 릴리스의 JS 조각을 요청할 수 있다. 폴더를 지우면 화면 이동이 실패한다. 앱에 `reloadOnChunkError()`를 넣어 두면 그때 한 번 새로고침해 지금 버전을 받는다.

버킷에 버전 관리가 켜져 있으면 `prune`이 지운 파일과 stable 미러가 덮어쓴 파일은 **이전 버전으로 남는다.** `init` 템플릿은 이전 버전을 30일 뒤 지우는 수명 주기 규칙을 넣는다. 직접 관리하는 버킷이면 같은 규칙(`NoncurrentVersionExpiration`)을 넣는다. 버전 관리는 실수로 지운 릴리스를 되살리는 데 쓸모가 있으므로 끄지 않는다.

stable 미러는 전환할 때마다 다시 복사한다. 두 전환이 겹쳐 미러가 KVS와 다른 릴리스를 담게 되면, 복사 뒤 KVS를 다시 읽어 맞추고, 그래도 어긋나면 다음 tick이 맞춘다.


## KVS에 장애가 나면

엣지 함수가 KVS를 못 읽으면 모든 방문자를 `<prefix>/_stable/` 폴더로 보낸다. canary는 나가지 않는다.

이 폴더는 stable이 바뀔 때마다 CLI가 새 stable과 같게 만든다. 복사가 실패하면 명령이 경고를 내고, `kkanari status`가 계속 알린다. `kkanari doctor --fix`로 다시 맞춘다.

### 상태 값이 지워지거나 손상됐다면

값이 없거나, JSON이 아니거나, 형식 버전(`v`)이 함수보다 높으면 함수는 읽지 않고 `_stable`로 보낸다. 방문자는 마지막 stable을 계속 받는다.

이때 `kkanari status`는 "읽을 수 없음"과 복구 명령을 보여 주고, `kkanari doctor`는 실패로 표시한다. `kkanari deploy`는 멈춘다. 상태가 없다고 첫 배포로 처리하면 새 릴리스가 카나리 없이 모든 방문자에게 나가기 때문이다.

```bash
kkanari promote <미러에 있는 릴리스>   # 상태를 다시 만든다. status가 ID를 알려 준다
kkanari deploy                          # 그 뒤 평소대로
```

버킷을 물려받아 정말 처음 배포하는 경우에만 `kkanari deploy --first`를 쓴다. 고정 대상(`fix`)과 미리 보기 목록은 복구되지 않으므로 다시 지정한다.

## 사람이 KVS를 직접 고쳤다면

콘솔에서 KVS 값을 직접 고쳐도 동작한다(급할 때의 마지막 수단이다). 다음 명령이나 tick이 진행 상태를 KVS에 맞춘다. 단계 정보는 잃으므로 "수동 조작 중"이 되고 자동 진행은 멈춘다.

값 형식은 [design.md의 5.1](design.md#51-kvs-값)에 있다. 형식이 틀리면 함수는 `_stable`로 물러난다.

## 종료 코드

| 코드 | 의미 | CI에서 |
|---|---|---|
| 0 | 성공 | |
| 1 | 일반 오류 (빌드 실패, 네트워크, 권한) | 실패 |
| 2 | 설정·입력 오류 | 실패 |
| 3 | 상태 충돌 (이미 카나리 진행 중, 없는 릴리스 등) | 실패. 사람이 봐야 한다 |
| 4 | 동시 수정 충돌이 반복됨 | 다시 실행 |
| 5 | guard 실패로 롤백됨 | 실패로 두어 눈에 띄게 한다 |
| 6 | 명령은 끝까지 했지만 알림을 보내지 못했다 (CI에서만) | 알림 설정을 고친다. 롤백·전환 자체는 반영됐다 |

스택 트레이스는 `KKANARI_DEBUG=1`일 때만 나온다.
