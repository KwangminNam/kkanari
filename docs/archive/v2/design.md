# kkanari 설계 (v2)

> 정적 프론트엔드(React SPA, Next.js static export)를 AWS에 **점진 배포(카나리)** 하는 설치형 도구
>
> - 상태: 구현됨. 로컬 테스트 292개 통과, 실제 AWS(서울)에서 배포·전환·롤백·자동 롤백·드리프트 0 확인 ([poc-checklist.md](poc-checklist.md))
> - 갱신일: 2026-12-20

이 문서는 지금 코드가 구현한 설계다. 배경·레퍼런스·차별점·지원 범위는 원본([archive/design-v1.md](archive/design-v1.md)의 1~5장)에서 달라지지 않았으므로 옮겨 적지 않았다. 원본에서 바뀐 것과 이유는 [design-changes.md](design-changes.md)에 있다.

## 목차

1. [한눈에](#1-한눈에)
2. [구성 요소](#2-구성-요소)
3. [요청 처리](#3-요청-처리)
4. [핵심 결정](#4-핵심-결정)
5. [데이터](#5-데이터)
6. [설정 파일](#6-설정-파일)
7. [명령](#7-명령)
8. [자동 진행과 자동 롤백](#8-자동-진행과-자동-롤백)
9. [코드 구조](#9-코드-구조)
10. [테스트](#10-테스트)
11. [알려진 한계](#11-알려진-한계)

---

## 1. 한눈에

1. 빌드 결과를 **버전마다 다른 폴더**(`releases/<id>/`)에 올린다. 폴더는 한 번 올리면 바뀌지 않는다.
2. CloudFront Function이 **캐시 조회 전에** 요청 주소를 버전 폴더로 바꾼다.
3. "어느 버전에 몇 %"는 코드가 아니라 **KeyValueStore의 값 하나**에 둔다.

그래서

- 비율 변경, 전환, 롤백은 KVS 값 하나를 고치는 일이다. 재빌드도 캐시 무효화도 없다.
- 버전이 몇 개든 CDN 캐시는 경로로 저절로 갈린다. 캐시 정책을 건드리지 않는다.
- 새 HTML은 새 폴더의 JS만 가리키므로 버전이 섞이지 않는다.

---

## 2. 구성 요소

```
                         ┌───────────────── AWS ──────────────────┐
                         │        KeyValueStore                   │
                         │   state = {stable, canary, weight, …}  │
                         │        │ 요청마다 1회 읽기   ▲ 값 변경   │
                         │        ▼                    │          │
사용자 브라우저 ─ 요청 ──▶│ viewer-request 함수 ─▶ 캐시 ─▶ S3      │◀─ 업로드 ─ kkanari CLI
 (쿠키 __cv)             │ (버전 선택, URI 변경)        releases/   │           (개발자, CI)
       ▲                 │ viewer-response 함수 ◀─────────┘        │
       └─ 쿠키, 캐시 헤더 ─┤ (쿠키 저장, 캐시 헤더)                  │
                         └────────────────────────────────────────┘
       └─ 오류 + release 태그 ─▶ Sentry 등 ─▶ kkanari tick / watch (자동 진행·롤백 판단)
```

| 요소 | 역할 | 소유 |
|---|---|---|
| S3 버킷 | 릴리스 폴더, stable 미러, 진행 상태 | 사용자의 IaC. 객체는 CLI |
| KeyValueStore | 현재 stable·canary·비율 | 그릇은 IaC, **값은 CLI** |
| viewer-request 함수 | 버전 선택, URI 변경, 강제 지정 | IaC |
| viewer-response 함수 | 방문자 쿠키, 캐시 헤더 | IaC |
| CloudFront 배포 | 캐시와 전달 | IaC |
| CLI | 빌드, 업로드, KVS 수정, 판단 | 패키지 |
| 스케줄러 | `kkanari watch`(배포 작업 안) + `kkanari tick`(cron 예비) | CI |
| 런타임 패키지 | 앱에 릴리스 ID 제공 | 패키지 |

**소유권 분리**가 원칙이다. CLI는 인프라 리소스를 만들지도 고치지도 않는다(`attach`/`detach`만 예외이며 IaC가 없는 환경용이다). IaC는 KVS의 값을 관리하지 않는다. 이 경계가 지켜져야 `terraform plan`에 드리프트가 생기지 않는다.

### S3 구조

```
s3://<bucket>/<prefix>/               ← prefix 기본값 releases
├── a1b2c3d/                          ← 릴리스 하나 = 폴더 하나 (불변)
│   ├── index.html
│   ├── favicon.ico
│   ├── assets/main.x7f2.js
│   └── _release.json                 ← 맨 마지막에 올린다. 있으면 "완성된 릴리스"
├── c3d4e5f/
├── _stable/                          ← stable 릴리스의 복사본. KVS를 못 읽을 때와 404 페이지에 쓴다
│   ├── index.html
│   ├── 404.html
│   └── _release.json                 ← 지금 어느 릴리스의 복사본인지
└── _canary/
    └── state.json                    ← 진행 상태 (엣지가 403으로 막는다)
```

도구가 쓰는 것은 모두 `<prefix>/` 아래다. 릴리스 ID는 `_`로 시작할 수 없어 `_stable`, `_canary`와 겹치지 않는다.

---

## 3. 요청 처리

### 3.1 viewer-request

| 순서 | 조건 | 동작 |
|---|---|---|
| 0 | 항상 | 요청에 들어온 `x-canary-*` 헤더를 지운다 |
| 1 | 주소에 `.`·`..` 구간, 인코딩된 슬래시·역슬래시가 있음. 또는 `/`로 나눈 조각이 80개 이상 | 400 |
| 2 | `/<prefix>/_canary…` | 403 |
| 3 | `/<prefix>/…`이고 끝이 `.html`, `_release.json`, `/` | 404 (HTML은 직접 열 수 없다) |
| 4 | `/<prefix>/…`의 그 밖 | 그대로 통과 (열린 탭이 요청하는 자산) |
| 5 | KVS를 못 읽음, 값이 없음, 형식이 틀림 | `_stable` 폴더로 9번 수행 |
| 6 | 쿼리 `__canary=off` | 302. 강제 지정 쿠키를 지우고 같은 주소로 |
| 6' | 쿼리 `__canary=canary`·`stable` | 302. 그 순간의 릴리스 ID로 쿠키를 심는다 (canary가 없으면 쿠키를 지운다) |
| 6'' | 쿼리 `__canary=<id>`, id가 stable·canary·미리 보기 목록 중 하나 | 302. 강제 지정 쿠키를 심고 `__canary`를 뺀 같은 주소로 |
| 7 | 쿠키 `__cv_pin`이 허용 목록에 있음 | 그 릴리스 |
| 7' | 고정 대상(`f`)에 맞음 | 그 대상의 릴리스 (카나리와 상관없이) |
| 8 | canary 없음, `alwaysStable` 경로, stable 고정 User-Agent | stable |
| 8' | 켜진 대상(`g`)에 맞음 | canary (비율과 상관없이) |
| 8'' | 그 외 | `bucket = hash(salt + ':' + 방문자 ID) % 10000`, `bucket < weight × 100`이면 canary |
| 9 | URI 변경 | 아래 표. 요청에 `x-canary-release`, `x-canary-channel`(대상이면 `x-canary-segment`, 강제 지정이면 `x-canary-pinned`)을 붙인다 |

**대상 맞추기**: 함수 옵션 `segments`의 정의 하나에 IP 대역(IPv4 CIDR. IPv6 방문자는 IP 조건에 들지 않는다), User-Agent 정규식, 헤더 값, 쿠키 값을 둘 수 있고, 하나라도 맞으면 그 대상이다. 접근 제어가 아니다. 헤더·쿠키는 누구나 붙일 수 있고, IP는 사무실·VPN 출구만 잡힌다.

**방문자 ID**: 쿠키 `__cv`가 있고 형식이 맞으면 그 값. 아니면 `'d' + sha256(비밀값 | IP | User-Agent | Accept-Language)`의 앞 21자.

**URI 변경** (`R` = 고른 릴리스)

| routing | 요청 | 바뀐 주소 |
|---|---|---|
| 공통 | 마지막 구간에 `.`이 있음 (`pagePatterns`에 맞으면 제외) | `/<prefix>/R` + 요청 경로 |
| `spa` | 그 외 | `/<prefix>/R/index.html` |
| `static` | `/` | `/<prefix>/R/index.html` |
| `static` | `/products`, `/products/` | `/<prefix>/R/products.html` |
| `static` + `trailingSlash` | `/products`, `/products/` | `/<prefix>/R/products/index.html` |

쿼리 문자열은 건드리지 않는다. 인코딩된 경로(한글 등)는 인코딩을 유지한다.

### 3.2 viewer-response

KVS를 읽지 않는다.

- **엣지가 주소를 바꿔 준 응답**이면
  - `cache-control: no-cache`로 덮어쓴다. 보이는 주소(`/products`, `/favicon.ico`)에는 버전이 없어서, 브라우저가 오래 캐시하면 전환·롤백이 반영되지 않는다. CDN 캐시는 그대로다.
  - 요청에 유효한 `__cv` 쿠키가 없었으면 `Set-Cookie: __cv=<방문자 ID>; Path=/; Max-Age=…; Secure; HttpOnly; SameSite=Lax`. ID는 viewer-request와 **같은 식으로 다시 계산**한다.
- `/<prefix>/…`를 직접 요청한 응답(자산)은 건드리지 않는다. S3에 적어 둔 `immutable`이 그대로 나간다.
- 항상 `x-canary-proto: 1`을 붙인다. 함수가 연결돼 있는지와 버전을 밖에서 확인하는 용도다.
- viewer-request가 요청에 붙인 헤더가 **보이면** `x-canary-release`, `x-canary-channel`, `server-timing`도 붙인다.

"엣지가 주소를 바꿔 준 응답"의 판단: 요청 주소가 `/<prefix>/` 밖이다 **또는** 요청에 `x-canary-release` 헤더가 있다. viewer-response가 보는 요청이 원본인지 바뀐 것인지 AWS 문서에 명시가 없어서, 어느 쪽이어도 성립하게 했다.

### 3.3 예

```
1. 브라우저        GET /products          Cookie: __cv=k3f9x2ab…
2. viewer-request
     KVS 읽기      {"s":"a1b2c3d","c":"c3d4e5f","w":2500,"x":"c3d4e5f","p":[]}
     버킷          hash("c3d4e5f:k3f9x2ab…") % 10000 = 1742
     1742 < 2500   → canary
     URI 변경      /products → /releases/c3d4e5f/index.html
3. 캐시 조회       키 = /releases/c3d4e5f/index.html
4. MISS면 S3      releases/c3d4e5f/index.html
5. viewer-response  cache-control: no-cache
6. 브라우저        <script src="/releases/c3d4e5f/assets/main.k2.js">
                   → 2번의 "그대로 통과". 응답은 immutable
```

---

## 4. 핵심 결정

### 4.1 버전 폴더 + 캐시 전 URI 변경

- 대안: 버킷 2개를 오리진으로 교체(ZOZO), 캐시 키 헤더 + Lambda@Edge(토스페이먼츠).
- 전제: 버전 경로를 가리키는 진입점 파일(HTML)이 있다.
- 대가: 빌드가 자산 경로 앞에 `/releases/<id>/`를 붙여야 한다. 플러그인이 처리하고, `deploy`가 업로드 전에 검사한다.

### 4.2 상태는 KVS 키 하나에

- 함수는 요청마다 키 하나를 읽는다. 여러 값이 서로 어긋난 순간을 볼 수 없다.
- 쓰기는 `PutKey` + `IfMatch` 한 번이다. 그새 다른 변경이 있었으면 거절되고, CLI가 다시 읽어 판단부터 다시 한다(최대 4회).
- IaC는 값을 관리하지 않는다. 초기값은 첫 `kkanari deploy`가 넣는다.

### 4.3 사용자 고정

- 버킷은 `hash(salt + 방문자 ID)`다. salt는 배포마다 바뀌어(canary 릴리스 ID) 매번 다른 사람이 먼저 맞는다.
- 한 배포 안에서는 버킷이 고정이라 비율을 올리면 canary 집합이 **늘기만** 한다.
- 쿠키가 없는 첫 요청의 ID와 그 응답이 심는 쿠키 값이 같다. 첫 방문 직후 버전이 뒤집히지 않는다.
- 쿠키 저장이 막혀 있어도 같은 식으로 매번 계산되므로 동작한다. 이때는 IP가 바뀌면 버킷이 바뀐다.

### 4.4 캐시

| 응답 | 브라우저 | CDN |
|---|---|---|
| `/releases/<id>/…` 직접 요청 (자산) | 1년, `immutable` | 1년 |
| 엣지가 주소를 바꾼 응답 (HTML, `/favicon.ico` 등) | `no-cache` (매번 확인) | 1년 (경로에 버전이 있다) |
| `_stable/…` (KVS를 못 읽을 때) | `no-cache` | 60초 |

S3 객체에는 HTML에 `max-age=0, s-maxage=31536000`, 나머지에 `max-age=31536000, immutable`을 적는다. viewer-response가 떨어져 있어도 HTML만큼은 브라우저에 캐시되지 않게 하기 위한 이중 장치다.

### 4.5 실패하면 stable

- KVS 읽기 실패, 키 없음, 값 형식 오류 → `_stable` 폴더.
- weight가 숫자가 아님 → 0으로 본다.
- canary 값이 stable과 같거나 형식이 틀림 → canary가 없는 것으로 본다.
- 판단 로직이 예외를 던짐 → `_stable`로 다시 시도, 그것도 실패하면 요청을 그대로 통과.

### 4.6 없는 릴리스를 가리키지 않는다

KVS를 쓰기 **전에** 결과 상태가 가리킬 릴리스(stable, canary, 미리 보기)에 `_release.json`이 있는지 확인한다. 없으면 종료 코드 3이다. `rollback`은 stable만 확인한다(canary 폴더가 사라졌을 때도 롤백은 돼야 한다).

### 4.7 강제 지정

- `?__canary=<id>`는 **현재 KVS의 stable, canary, 미리 보기 목록**만 받는다. 보관 중인 옛 릴리스는 받지 않는다.
- 릴리스 폴더의 HTML은 직접 열 수 없다(3.1의 3번). 그래서 허용 목록을 우회할 길이 없다.
- 고정해 둔 릴리스가 롤백되면 고정이 저절로 풀린다(허용 목록에서 빠진다).

---

## 5. 데이터

### 5.1 KVS 값

키 이름은 `provider.key`(기본 `state`)다.

```json
{ "v": 1, "s": "a1b2c3d", "c": "c3d4e5f", "w": 2500, "x": "c3d4e5f", "p": [] }
```

| 필드 | 뜻 |
|---|---|
| `s` | stable 릴리스 ID |
| `c` | canary 릴리스 ID 또는 `null` |
| `w` | canary 비율 × 100 (0~10000). 2500 = 25% |
| `x` | salt |
| `p` | 미리 보기를 허용한 릴리스 ID (최대 10개) |
| `g` | 켜진 대상 이름. 대상을 쓰지 않으면 넣지 않는다 |
| `f` | 고정 대상: 이름 → 릴리스 ID. 비어 있으면 넣지 않는다 |

`g`·`f`가 없으면 값 모양이 프로토콜 1과 같다. 옛 함수는 두 필드를 무시하므로 대상 지정만 동작하지 않는다(doctor가 프로토콜 차이를 알린다). 값 전체는 1KB를 넘으면 안 되고, CLI가 쓰기 전에 확인한다.

코드에서는 `ChannelState { stable, canary, weight, salt, previews, segments, fixed }`로 다룬다. 엣지와 CLI가 같은 `parseState`/`serializeState`를 쓴다.

### 5.2 진행 상태 `<prefix>/_canary/state.json`

```ts
interface RolloutState {
  version: 1
  canary: string | null          // 이 기록이 따라가는 canary. KVS와 다르면 낡은 기록이다
  phase: 'idle' | 'progressing' | 'awaiting-approval' | 'paused'
  resumePhase: 'progressing' | 'awaiting-approval' | null
  step: number | null            // steps의 인덱스. -1은 첫 단계 승인 대기, null은 수동 조작 중
  startedAt: string | null
  stepStartedAt: string | null
  guardFailures: number          // 지표 조회 연속 실패 횟수
  previousStable: string | null  // revert가 돌아갈 곳
  history: HistoryEntry[]        // 최근 100개. 누가, 언제, 무엇을
}
```

- "지금 누구에게 무엇이 나가는가"는 여기 없다. KVS만 안다.
- 모든 명령은 시작할 때 KVS와 비교해 낡았으면 고친다(`reconcile`).
- S3 조건부 쓰기(`If-Match`, 처음에는 `If-None-Match: *`)로 동시 수정을 막는다.

### 5.3 릴리스 메타데이터 `<prefix>/<id>/_release.json`

```ts
interface ReleaseMeta {
  id: string; createdAt: string; commit?: string; branch?: string
  actor: string; files: number; bytes: number
  digest?: string   // 파일 목록과 내용의 지문. 같은 ID로 다시 올릴 때 비교한다
}
```

### 5.4 쿠키와 쿼리

| 이름 | 종류 | 값 | 용도 |
|---|---|---|---|
| `__cv` | 쿠키 (HttpOnly) | 방문자 ID | 사용자 고정 |
| `__cv_pin` | 쿠키 (HttpOnly, 세션) | 릴리스 ID | 강제 지정 |
| `__canary` | 쿼리 | 릴리스 ID 또는 `off` | 강제 지정 설정·해제 |

쿠키 이름은 `sticky.cookie`로 바꾼다. 강제 지정 쿠키는 그 이름에 `_pin`을 붙인다.

---

## 6. 설정 파일

```ts
// kkanari.config.ts
import { defineConfig } from '@kkanari/cli'

export default defineConfig({
  app: 'shop',

  provider: {
    type: 'aws',
    region: 'ap-northeast-2',
    bucket: 'shop-web',
    kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/xxxx',
    distributionId: 'E1ABCDEF',   // doctor·attach만 쓴다
    // prefix: 'releases',        // 기본값
    // key: 'state',              // KVS 하나를 여러 앱이 쓰면 앱마다 다르게
  },

  build: {
    command: 'pnpm build',        // KKANARI_BASE, KKANARI_RELEASE와 함께 실행된다
    outDir: 'dist',
    exclude: ['**/*.map'],
  },

  routing: { mode: 'spa' },       // 또는 { mode: 'static', trailingSlash: false }
                                  // pagePatterns: ['/user/*'], alwaysStable: ['/robots.txt', …]

  sticky: { cookie: '__cv', maxAgeDays: 30 },

  rollout: {
    steps: [
      { weight: 5, pause: '30m' },
      { weight: 25, pause: '1h' },
      { weight: 100, approval: true },
    ],
  },

  guard: {
    provider: { type: 'sentry', org: 'my-org', project: 'shop' },   // 토큰은 SENTRY_AUTH_TOKEN
    rules: [{ metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 }],
    minSamples: 200,
    onFail: 'rollback',
  },

  notify: { slack: { webhookEnv: 'SLACK_WEBHOOK_URL' } },

  retention: { keep: 10, minAgeDays: 7 },
})
```

타입 전체는 `packages/cli/src/core/config.ts`에 있다. 눈여겨볼 점:

- 모르는 항목과 자격증명처럼 보이는 항목(`token`, `secret`, `password` …)은 **거부한다.** 토큰은 환경변수 이름으로만 받는다.
- `weight`는 소수 둘째 자리까지다.
- `rollout`을 생략하면 `deploy`는 5%로 시작하고 이후는 전부 수동이다.
- `guard`를 생략하면 자동 롤백이 없다.
- `routing`과 `sticky`는 **엣지 함수에 박히는 값**이다. 함수는 IaC가 만들므로 IaC의 변수와 이 파일이 같아야 한다. `kkanari doctor`가 배포된 함수의 옵션과 비교한다.

### 지표 공급자 (확장점)

```ts
export interface MetricProvider {
  getStats(input: { release: string; since: Date; until: Date }): Promise<ReleaseStats>
}
export interface ReleaseStats {
  samples: number      // 세션 또는 페이지뷰 수
  errored: number      // 오류가 난 표본 수
  issueIds: string[]   // 오류 종류 식별자 (newIssues 규칙용)
}
```

내장 공급자는 `cloudwatch`, `sentry`, `datadog-rum`, `http`이고, `guard.provider: { type: 'custom', module: './metrics.mjs' }`로 이 인터페이스를 default export하는 파일을 지정할 수도 있다. 도구별 설정: [metrics.md](metrics.md)

---

## 7. 명령

| 명령 | 하는 일 | 바꾸는 것 |
|---|---|---|
| `deploy` | 빌드 → 검사 → 업로드 → 카나리 시작. 첫 배포는 바로 stable | S3, KVS, 진행 상태 |
| `deploy --preview` | 올리기만 하고 미리 보기 목록에 추가 | S3, KVS |
| `deploy --watch` | 배포한 뒤 이어서 `watch` | |
| `status` | 현재 상태와 지표 판정 | — |
| `set <percent>` | 비율 직접 지정. 자동 진행은 멈춘다 | KVS, 진행 상태 |
| `approve` | 승인 대기 중인 단계 진행 | KVS, 진행 상태 |
| `promote [id]` | canary(또는 지정한 릴리스)를 stable로 | KVS, 미러, 진행 상태 |
| `rollback` | canary 중단. 멱등이다 | KVS, 진행 상태 |
| `revert` | stable을 직전 stable로 | KVS, 미러, 진행 상태 |
| `pause` / `resume` | 자동 진행 멈춤 / 재개 | 진행 상태 |
| `tick` | 지표를 보고 한 단계 진행하거나 롤백 | KVS, 진행 상태 |
| `watch` | 카나리가 끝나거나 승인 대기에 들 때까지 tick 반복 | |
| `list` | 보관 중인 릴리스 | — |
| `prune` | 오래된 릴리스 폴더 삭제 | S3 |
| `preview rm <id>` | 미리 보기 허용 해제 | KVS |
| `simulate <경로>` | 주소 하나가 어디로 가는지 계산 | — |
| `doctor` | 설정·상태·배포·저장소·실측 점검 | `--fix`일 때만 미러, 진행 상태 |
| `link` | 기존 리소스에서 provider 값을 찾아 설정 파일에 채운다 | 설정 파일 |
| `init` | 설정 파일, 워크플로, CloudFormation 템플릿 생성 | 로컬 파일 |
| `attach` / `detach` | IaC 없는 배포에 함수 연결 / 해제 | **CloudFront 배포** |

공통 옵션: `--config`, `--json`, `--yes`, `--dry-run`.

종료 코드: 0 성공 · 1 오류 · 2 설정·입력 오류 · 3 상태 충돌 · 4 동시 수정 충돌 · 5 guard 실패로 롤백됨.

### 모든 상태 변경의 순서

```
읽기(KVS, 진행 상태) → reconcile → 판단(applyAction, 순수 함수)
  → 릴리스 존재 확인 → KVS 쓰기 → stable 미러 → 진행 상태 쓰기 → 알림
```

KVS를 먼저 쓴다. 실제 사용자에게 영향을 주는 쪽이 진실의 원본이어야 한다. KVS만 쓰고 죽어도 다음 명령이 진행 상태를 고친다. 반대 순서면 "기록은 롤백인데 실제로는 25%"인 상태가 남는다.

### `deploy`의 단계

1. 릴리스 ID 결정. `--release` → `build.releaseId` → git 짧은 해시. 저장소에 커밋하지 않은 변경이 있으면 그 변경의 지문을 붙이고(`<해시>-<6자리>`), git이 없으면 배포 시각(`r<날짜>-<시각>`). 빌드 결과의 자산 주소에 ID가 들어가므로 빌드 **전에** 정한다.
2. **빌드 전에** 지금 배포할 수 있는 상태인지 확인. 진행 중인 canary가 있으면 종료 코드 3 (`--replace`로 교체).
3. `KKANARI_BASE=/<prefix>/<id>/ KKANARI_RELEASE=<id>`로 빌드.
4. 검사: `index.html`이 있는가, HTML의 스크립트·스타일 주소가 `/<prefix>/<id>/`로 시작하는가. 아니면 종료 코드 2.
5. 업로드. 이미 같은 내용으로 올라간 파일은 건너뛴다. `_release.json`을 마지막에.
6. KVS: `canary=<id>`, `salt=<id>`, `weight=<첫 단계>`.

---

## 8. 자동 진행과 자동 롤백

### 8.1 tick 한 번

```
1. canary와 stable의 지표를 읽어 판정한다 (guard가 있을 때)
2. 판정에 따라
     fail          → rollback (onFail: 'pause'면 멈춤). 종료 코드 5
     unavailable   → 아무것도 하지 않는다. 3회 연속이면 알린다
3. paused, awaiting-approval, 수동 조작 중이면 여기서 끝
4. 이 단계의 대기 시간이 안 지났으면 끝
5. insufficient(표본 부족)면 끝
6. 다음 단계가 approval이면 승인 대기로 바꾸고 알린다(한 번만)
7. 다음 단계로 weight 변경. 100이면 promote
```

- 한 번에 한 단계만 움직인다. 아주 늦게 돌아도 그렇다.
- 2번은 **멈춰 있을 때도, 승인을 기다릴 때도, 수동 조작 중에도** 한다.
- tick이 정한 일은 사람이 친 명령과 같은 `applyAction`을 거친다. 자동 롤백과 수동 롤백이 같은 코드다.
- tick 두 개가 겹치거나 수동 명령과 겹치면 KVS의 조건부 쓰기가 하나를 거절한다. 거절된 tick은 조용히 물러난다.

### 8.2 판정

| 판정 | 뜻 | tick의 반응 |
|---|---|---|
| `disabled` | guard 없음 | 시간만 보고 진행 |
| `unavailable` | 지표를 못 읽음 | 보류 |
| `fail` | 규칙 위반이 우연으로 보기 어렵다 | 롤백 또는 멈춤 |
| `insufficient` | 표본이 `minSamples` 미만 | 올리지 않는다 |
| `pass` | 표본이 충분하고 위반이 없다 | 진행 |

**실패 판정**은 정확 이항 검정이다. "canary의 실제 오류율이 기준과 같다면 지금만큼의 오류가 나올 확률"이 `1 - confidence`(기본 0.05)보다 작아야 한다. 표본이 20개 미만이면 판정하지 않는다.

| 규칙 | 기준 |
|---|---|
| `{ metric: 'errorRate', compare: 'stable', maxIncrease }` | `max(stable 오류율 × (1 + maxIncrease), minErrorRate)`. canary 오류율이 `minErrorRate`(기본 0.5%) 미만이면 보지 않는다 |
| `{ metric: 'errorRate', max }` | `max` |
| `{ metric: 'newIssues', max }` | canary에만 있는 오류 종류가 `max`개 초과 (검정 없음) |

오류가 명백하면 `minSamples`를 채우기 전에도 실패한다. stable과 canary가 함께 오르면(백엔드 장애) 상대 비교 규칙은 통과한다.

### 8.3 스케줄러

- **`kkanari deploy --watch`**: 배포 작업이 이어서 지켜본다. `--interval`(기본 1분)마다 tick, `--timeout`(기본 5시간)이 지나면 그만둔다. 승인 대기에 들어가면 끝낸다.
- **cron tick**(GitHub Actions, 5분): 작업 시간 한도를 넘는 긴 배포와 승인 뒤의 진행을 이어받는다. cron은 밀릴 수 있어 `pause`는 "최소 대기 시간"이다.
- 수동 명령은 스케줄러 없이 즉시 실행된다.

---

## 9. 코드 구조

```
packages/
├── edge/                 엣지 판단 로직
│   ├── src/route.ts        순수 함수: route, respond, bucketOf, parseState …
│   ├── src/build.ts        함수 코드에 옵션을 채워 넣기, 다시 꺼내기
│   ├── glue/*.js           CloudFront 이벤트 ↔ route 입출력 번역
│   └── scripts/bundle.mjs  route + glue → 함수 파일 2개 (크기 한도 검사)
├── cli/
│   └── src/
│       ├── core/           순수 로직 (AWS 모름): config, state, planner, guard
│       ├── ports/          core가 바깥에 요구하는 인터페이스
│       ├── commands/       읽기 → 판단 → 쓰기 → 알림 조립
│       ├── aws/            ports의 AWS 구현 (KVS, S3, CloudFormation 템플릿)
│       ├── providers/      Sentry, Slack, webhook
│       ├── testing/        ports의 메모리 구현, 가짜 시계
│       └── bin.ts          인자 해석과 출력
├── vite/                 Vite 플러그인
├── next/                 next.config 헬퍼 (static export 전용)
└── runtime/              앱에서 읽는 릴리스 정보 (의존성 0)
infra/terraform/          Terraform 모듈 (KVS, 함수 2개, IAM)
examples/vite-app/        예제. 테스트가 실제로 빌드한다
```

- 의존 방향: `commands → core → ports ← aws`. AWS를 아는 코드는 `cli/src/aws/`와 `edge/glue/`뿐이다.
- `edge/src/route.ts`는 컴파일된 뒤 **그대로** CloudFront Function에 들어간다. Node 테스트가 검증한 코드와 배포되는 코드가 같다.
- 시간은 주입받는다(`Clock`). 테스트는 가짜 시계로 30분, 1시간을 건너뛴다.

### 핵심 인터페이스

```ts
// edge
route(input: RouteInput, state: ChannelState | null, opts: EdgeOptions, deps: EdgeDeps): RouteResult
respond(input: ResponseInput, opts: EdgeOptions, deps: EdgeDeps): ResponseResult

// core
reconcile(channel, rollout, now): { rollout: RolloutState; drift: string | null }
applyAction(channel, rollout, action, ctx): Outcome       // 무엇을 바꿀지만 돌려준다
evaluate(guard, canaryStats, stableStats): Verdict        // 다섯 가지 판정
decide(channel, rollout, verdict, config, now): Decision  // tick이 할 일

// commands
runAction(ctx, action | (channel, rollout) => action | null): CommandResult
```

`state`가 `null`일 수 있음을 타입에 드러내 "KVS 실패 시 stable" 규칙을 빠뜨릴 수 없게 했다.

---

## 10. 테스트

원본 11장의 케이스 ID(R-01, S-04 …)를 테스트 이름에 넣었다. 지금 있는 층:

| 층 | 대상 | 상태 |
|---|---|---|
| L1 단위 | 엣지 순수 로직, 설정 검증, 상태 전이, 판정, tick 판단 | 있음 |
| L1' 빌드된 함수 | **배포될 함수 파일 그대로**를 Node `vm`에서 실행. `cloudfront` 모듈만 가짜 | 있음 |
| L2 명령 | 메모리 KVS·S3로 명령 전체 (동시 실행, 중간에 죽기 포함) | 있음 |
| L2' 빌드 연동 | 예제 앱을 Vite로 실제 빌드 → 배포 전 검사 → 엣지 로직이 가리킨 파일이 있는지 | 있음 |
| L3 함수 실행기 | CloudFront `TestFunction` API | 손으로 실행함 (자동화 없음) |
| L4 종단 | 실제 배포 + curl | 손으로 실행함. 브라우저 자동화 없음 |
| L5 이관 | 기존 환경에 붙이기와 되돌리기 | **없음** |

L3 이상은 AWS 테스트 계정이 필요하다. L1'의 이벤트 JSON은 `TestFunction`에 그대로 넣을 수 있는 모양이다.

```bash
pnpm test        # 전체 빌드 후 테스트
```

---

## 11. 알려진 한계

| 한계 | 설명 |
|---|---|
| 뒤로 가기 캐시(bfcache) | 메모리에서 복원된 페이지는 엣지를 거치지 않는다. 롤백 직후 canary 화면이 잠깐 다시 보일 수 있다. 다음 이동에서 바뀐다 |
| 서비스 워커 | HTML을 캐시하는 서비스 워커는 엣지의 버전 선택을 우회한다. 지원하지 않는다. `doctor`가 감지한다 |
| 바깥 CDN | CloudFront 앞의 다른 CDN이 HTML을 캐시하면 비율이 무너진다. `doctor --live`가 흔적을 찾는다 |
| 버전 없는 주소의 파일 | 열린 canary 탭이 롤백 뒤에 `/logo.png`를 요청하면 stable의 것을 받는다. 빌드가 해시를 붙이는 자산은 해당 없다 |
| Next.js App Router의 RSC 페이로드 | static export에서 페이지 이동 때 받는 `.txt` 페이로드는 버전 없는 주소다. 전환 뒤 열린 탭이 다른 버전의 페이로드를 받을 수 있다. Next가 빌드 ID 불일치를 감지해 전체 새로고침하는지 **확인 필요** |
| canary 방문자의 404 페이지 | `static` 모드에서 404 페이지는 stable의 것이다 (사용자 지정 오류 응답은 경로가 하나다) |
| 같은 NAT, 같은 브라우저 | 쿠키 없는 첫 방문에서 한 묶음으로 움직인다 |
| 백엔드 API 호환 | v1, v2 프론트가 같은 API를 쓴다. 백엔드가 둘 다 받아야 한다 (expand → contract). 도구 밖이다 |
| SSR | 범위 밖이다 (원본 5.4) |
