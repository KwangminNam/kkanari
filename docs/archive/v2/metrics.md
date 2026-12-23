# 자동 롤백용 지표 연결

자동 롤백(`guard`)은 "canary 릴리스와 stable 릴리스의 오류율"을 비교한다. 그러려면 오류 수집 도구가 **릴리스별로** 표본 수와 오류 수를 알려 줄 수 있어야 한다. 그래서 어느 도구든 두 가지가 필요하다.

1. 앱이 수집 도구에 **릴리스 ID를 넘긴다.** `@kkanari/runtime`의 `release` 값이다.
2. `kkanari.config.ts`의 `guard.provider`에 그 도구를 적는다.

| 도구 | `type` | 상태 |
|---|---|---|
| CloudWatch 지표 | `cloudwatch` | ✅ 실제 AWS에서 자동 진행·자동 롤백 확인 |
| Sentry | `sentry` | 단위 테스트만 (요청 형식·응답 해석·쪽 넘기기). 실제 계정으로는 확인하지 않음 |
| Datadog RUM | `datadog-rum` | 단위 테스트만. 실제 계정으로는 확인하지 않음 |
| 직접 만든 HTTP 엔드포인트 | `http` | 단위 테스트만 |
| 직접 짠 코드 | `custom` | 실제 AWS에서 자동 진행·자동 롤백 확인 (실측에 썼다) |

판정 방식은 도구와 상관없이 같다: [design.md 8.2](design.md#82-판정).

토큰과 키는 설정 파일에 적을 수 없다. 환경변수 **이름**만 적고, `tick`·`watch`가 도는 곳(CI 등)에 그 환경변수를 넣는다.

---

## CloudWatch 지표

같은 AWS 계정 안이라 키를 따로 둘 필요가 없다. `tick`·`watch`를 돌리는 역할에 `cloudwatch:GetMetricData` 권한만 더한다.

```ts
guard: {
  provider: {
    type: 'cloudwatch',
    namespace: 'Shop/Web',
    samplesMetric: 'Sessions',        // 표본 수
    errorsMetric: 'ErrorSessions',    // 오류가 난 표본 수
    // releaseDimension: 'Release',   // 릴리스 ID가 들어 있는 차원 이름 (기본값)
    // dimensions: { Environment: 'production' },  // 함께 걸 고정 차원
    // errorsAre: 'sessions',         // 오류 지표가 "오류 횟수"면 'events'
    // region: 'ap-northeast-2',      // 기본값은 provider.region
  },
  rules: [{ metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 }],
},
```

지표에 **릴리스 ID 차원**이 붙어 있어야 한다. 남기는 방법은 여럿이다.

- 백엔드나 수집용 Lambda가 `PutMetricData`로 남긴다.

  ```json
  { "MetricName": "Sessions",      "Dimensions": [{ "Name": "Release", "Value": "c3d4e5f" }], "Value": 1 }
  { "MetricName": "ErrorSessions", "Dimensions": [{ "Name": "Release", "Value": "c3d4e5f" }], "Value": 1 }
  ```

- 앱 로그를 CloudWatch Logs에 남긴다면, JSON 로그의 `release` 필드를 차원으로 쓰는 **지표 필터**를 만든다.
- CloudWatch Embedded Metric Format(EMF)으로 로그와 지표를 함께 남긴다.

> **CloudWatch RUM의 기본 지표는 그대로 쓸 수 없다.** AWS 문서 기준으로 RUM 지표(`AWS/RUM`의 `SessionCount`, `JsErrorCount` 등)에는 앱 버전 차원이 없고, 추가 차원도 브라우저·국가·기기 같은 것뿐이다. "오류가 난 세션 수" 지표도 없다. RUM을 쓴다면 위 방법으로 릴리스 차원이 붙은 지표를 따로 남긴다.

오류 지표가 "오류가 난 세션 수"가 아니라 "오류 횟수"라면 `errorsAre: 'events'`로 둔다. 표본 수를 넘지 않게 잘라서 쓰지만, 한 세션에서 여러 번 나는 오류가 과장된다. 가능하면 세션 단위로 센다.

CloudWatch로는 오류 **종류**를 알 수 없어 `newIssues` 규칙은 쓸 수 없다(설정 검증에서 거부한다).

---

## Sentry

```ts
// 앱
import * as Sentry from '@sentry/react'
import { release } from '@kkanari/runtime'

Sentry.init({ dsn: '…', release })
```

```ts
// kkanari.config.ts
guard: {
  provider: {
    type: 'sentry',
    org: 'my-org',
    project: 'shop',
    // tokenEnv: 'SENTRY_AUTH_TOKEN',   // 기본값
    // host: 'https://sentry.io',       // 자체 설치면 그 주소
    // environment: 'production',
  },
  rules: [
    { metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 },
    { metric: 'newIssues', max: 0 },
  ],
},
```

- 표본 = 세션 수(Release Health), 오류 = 정상이 아닌 세션(errored, crashed, abnormal), 오류 종류 = 그 릴리스의 이슈 ID
- 앱에서 세션 추적이 켜져 있어야 한다.
- `init`은 `newIssues` 규칙을 주석으로만 넣는다. 실제 Sentry로 검증하기 전이라 기본으로 켜지 않는다.

### `newIssues` 규칙을 켤 때

"canary에만 있는 오류 종류"를 센다. 오판을 줄이려고

- stable의 오류 종류는 카나리 구간이 아니라 **최근 7일**(`guard.issueBaseline`)까지 넓혀 본다. 드물게 나는 기존 오류가 마침 canary에서만 났다고 새 오류로 세지 않는다.
- 오류 종류 목록이 상한(Sentry 1,000개, Datadog 1,000개)에서 잘렸으면 이 규칙으로는 판정하지 않는다.
- 이 규칙은 통계 검정 없이 개수로 판정한다. 트래픽이 적으면 `max`를 1 이상으로 둔다.

---

## Datadog RUM

```ts
// 앱
import { datadogRum } from '@datadog/browser-rum'
import { release } from '@kkanari/runtime'

datadogRum.init({ applicationId: '…', clientToken: '…', site: 'datadoghq.com', service: 'shop', version: release })
```

```ts
// kkanari.config.ts
guard: {
  provider: {
    type: 'datadog-rum',
    applicationId: '…',
    // site: 'datadoghq.com',           // EU면 'datadoghq.eu', 그 밖에 'us5.datadoghq.com', 'ap1.datadoghq.com' 등
    // apiKeyEnv: 'DD_API_KEY',         // 기본값
    // appKeyEnv: 'DD_APP_KEY',         // 기본값. rum_apps_read 권한이 있어야 한다
    // extraQuery: 'env:production',
  },
  rules: [{ metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 }],
},
```

- "Aggregate RUM events" API(`POST /api/v2/rum/analytics/aggregate`)로 센다.
- 표본 = `@type:session` 수, 오류 = 그중 `@session.error.count:>0`인 세션 수, 오류 종류 = `@type:error`를 `@issue.id`로 묶은 값

> **확인하지 못한 부분이 있다.** Datadog 문서에서 엔드포인트, 요청·응답 형식, `@session.error.count`는 확인했다. 그러나 브라우저 RUM에서 버전을 거르는 검색어(`version:<릴리스>`로 보인다)와 오류 종류 속성 이름(`@issue.id`)은 문서에 명시가 없었다. RUM 탐색기에서 실제 이름을 확인하고 다르면 바꾼다.
>
> ```ts
> versionQuery: '@version:{release}',   // {release}가 릴리스 ID로 바뀐다
> issueFacet: '@error.issue_id',
> ```

---

## 직접 만든 HTTP 엔드포인트

내장되지 않은 도구(New Relic, Grafana, 사내 로그 등)는 릴리스별 숫자를 돌려주는 엔드포인트를 하나 두면 연결된다.

```ts
guard: {
  provider: {
    type: 'http',
    url: 'https://metrics.internal.example.com/kkanari?app=shop',
    headersEnv: { Authorization: 'METRICS_TOKEN' },   // 헤더 값은 환경변수에서 읽는다
  },
  rules: [{ metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 }],
},
```

kkanari가 보내는 요청과 받아야 하는 응답

```
GET <url>?release=c3d4e5f&since=2026-12-20T01:00:00.000Z&until=2026-12-20T01:30:00.000Z

200
{ "samples": 4812, "errored": 10, "issueIds": ["abc", "def"] }
```

- `samples`: 그 구간에 그 릴리스의 표본(세션·페이지뷰) 수
- `errored`: 그중 오류가 난 표본 수 (`samples` 이하)
- `issueIds`: 오류 종류 식별자. 생략해도 된다(`newIssues` 규칙을 안 쓸 때)
- 200이 아니거나 형식이 틀리면 판정을 보류한다. 올리지도 내리지도 않는다.

---

## 직접 짠 코드

엔드포인트를 두기 어려우면 설정 파일 옆에 모듈을 두고 SDK를 직접 부른다.

```ts
guard: {
  provider: { type: 'custom', module: './kkanari-metrics.mjs' },
  rules: [{ metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 }],
},
```

```js
// kkanari-metrics.mjs
export default {
  /** @param {{ release: string, since: Date, until: Date }} input */
  async getStats({ release, since, until }) {
    // 예: 사내 로그 저장소, New Relic NerdGraph, BigQuery 등에서 조회한다
    const { sessions, errorSessions } = await queryMyLogs({ release, since, until })
    return { samples: sessions, errored: errorSessions, issueIds: [] }
  },
}
```

예외를 던지면 판정을 보류한다. 3번 연속 실패하면 알림이 간다.

---

## 연결됐는지 확인하기

**잘못 연결돼도 오류가 나지 않는다.** 릴리스 ID가 안 넘어가거나 검색어가 틀리면 지표 도구는 오류가 아니라 0을 돌려준다. 그러면 canary가 망가져도 롤백되지 않고 "표본 부족"에 머문다. 그래서 두 가지로 잡는다.

- `kkanari doctor`가 stable 릴리스의 최근 24시간 지표를 조회해 표본이 0이면 경고한다. stable에는 트래픽이 있으니 0이면 연결 문제다. 카나리를 시작하기 전에 돌린다.
- canary가 1시간(`guard.insufficientAlert`) 넘게 표본 부족이면 tick이 한 번 알린다. stable에는 표본이 있는데 canary만 0이면 "릴리스 ID가 안 붙고 있다"고 알린다.

```bash
kkanari doctor
kkanari status
```

```
guard    정상  오류율 0.21% (stable 0.20%), 표본 4,812
```

`판단 보류 표본 0/200`이 계속되면 릴리스 ID가 수집 도구에 안 넘어가고 있는 것이다. 앱의 `release` 값이 `local`이면 빌드 플러그인이 빠진 것이다.
