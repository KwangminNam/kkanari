# 고정 주소의 파일 나누기 (`routing.mode: 'files'`)

kkanari는 기본으로 **내 사이트의 화면(HTML)** 을 나눈다(`spa`). 이 문서는 다른 경우를 다룬다. **남의 사이트가 `<script src>`로 불러 가는 파일**처럼 HTML이 내 것이 아닐 때다.

```html
<!-- 가맹점의 페이지. 이 HTML은 내가 바꿀 수 없다 -->
<script src="https://js.example.com/v1/payment.js"></script>
```

`files` 방식에서는 주소(`/v1/payment.js`)는 그대로 두고, 뽑힌 방문자에게만 그 주소의 내용을 새 파일로 준다. 적어 두지 않은 주소는 화면이든 파일이든 붙이기 전과 같다.

> 이 방식은 `files` 브랜치에 있다. 첫 버전이고, 파일 하나로 끝나는 SDK를 기준으로 만들었다.

## 설정

```ts
// kkanari.config.ts
export default defineConfig({
  app: 'payment-sdk',
  provider: { /* spa와 같다 */ },
  routing: {
    mode: 'files',
    files: ['/v1/payment.js'], // 비율로 나눌 주소. 10개까지
  },
  build: { command: 'npm run build', outDir: 'dist' },
})
```

Terraform 모듈에도 같은 값을 준다. `doctor`가 둘이 같은지 본다.

```hcl
module "canary" {
  source = "…/infra/terraform"
  files  = ["/v1/payment.js"]
}
```

빌드 결과 폴더에는 **주소와 같은 경로로** 파일이 있어야 한다. 위 설정이면 `dist/v1/payment.js`다. `index.html`은 없어도 된다. 릴리스 ID는 빌드 명령에 환경 변수 `KKANARI_RELEASE`로 넘어온다. 오류 보고에 릴리스 ID를 실으려면 SDK가 이 값을 코드에 넣어야 한다.

## 명령

명령은 `spa`와 같다.

```bash
kkanari canary --weight 5         # 5%에게 새 파일
kkanari set 30 <id>
kkanari rollback <id>             # 모두 기존 파일
kkanari finish <id>               # 기존 파일을 새 버전으로 올린 뒤에 끝낸다
```

| | `spa` | `files` |
|---|---|---|
| 뽑힌 방문자가 받는 것 | `/_kk/<id>/index.html` | `/_kk/<id>/v1/payment.js` (주소는 `/v1/payment.js` 그대로) |
| "사내 배포"로 보는 것 | 버킷 루트의 `index.html` | 버킷의 `v1/payment.js` |
| `finish`의 조건 | `index.html`이 시작한 뒤 바뀌었다 | 적어 둔 파일 가운데 하나라도 시작한 뒤 바뀌었다 |
| 미리 보기 | `?__canary=<id>` 링크 → 리다이렉트와 고정 쿠키 | 주소에 `?__canary=<id>`를 붙인 **그 요청만** 그 버전. 쿠키를 쓰지 않는다. 없는 버전(끝났다, ID가 틀렸다, 아직 퍼지지 않았다)이면 **404**다. 말없이 기존 파일을 주지 않는다 |
| 응답의 쿠키 | 카나리가 나가는 동안 방문자 쿠키 | 붙이지 않는다 |

미리 보기는 시험용 페이지의 스크립트 주소를 이렇게 바꿔서 본다.

```html
<script src="https://js.example.com/v1/payment.js?__canary=a1b2c3d"></script>
```

## 시작하기 전에 막는 것

| 상황 | 결과 |
|---|---|
| 빌드 결과에 `routing.files`의 파일이 없다 | 올리지 않는다 |
| 적지 않은 JS·CSS(조각)가 있고, 적어 둔 파일이 그것을 **상대 주소**로 부른다 (Vite·Rollup의 코드 나누기) | 올리지 않는다. 브라우저가 그 조각을 버킷 맨 위에서 찾아 카나리 방문자만 깨진다. 파일 하나로 묶는다 |
| 적어 둔 JS나 CSS가 **빌드 결과에 있는 다른 파일**(이미지, 폰트, JSON, CSS, 조각)을 도메인 없는 주소로 부른다. `url(./logo.svg)`, `url(logo.svg)`, `url(/v1/logo.svg)`, `"./config.json?v=3"`, `@import "./theme.css"` 모두 같다 | 올리지 않는다. 주소를 전체 주소로 쓰거나(`KKANARI_BASE` 뒤에 경로), 파일 안에 넣는다(`data:`). 버킷 맨 위에 이미 있고 바뀌지 않은 파일이면 `build.exclude`로 빌드 결과에서 뺀다. 빌드 결과에 없는 파일을 가리키는 주소는 막지 않는다 |
| 빌드 결과에 HTML이 있다 (iframe으로 여는 화면 등) | 올리지 않는다. 릴리스 폴더의 HTML은 주소로 받을 수 없어(404) 카나리에서만 깨진다. HTML은 이 방식으로 나눌 수 없다 |
| 파일 이름에 공백이나 한글처럼 주소에서 `%`로 바뀌는 글자가 있다 (`spa`도 같다) | 올리지 않는다. 릴리스 폴더에서는 `%`가 든 주소가 400으로 거절된다. 이름을 영문·숫자·`-`·`_`·`.`으로 바꾼다 |
| 적지 않은 JS·CSS가 있고, 적어 둔 파일에 카나리 폴더의 **전체 주소**(`https://<사이트>/_kk/<id>/`)가 없다 | 올리지 않는다. `KKANARI_BASE`를 쓰는 법을 알려 준다. 쓰지 않는 파일이면 `build.exclude`에 적는다 |
| 적지 않은 JS·CSS가 있고, 적어 둔 파일에 그 전체 주소가 있다 (webpack의 `output.publicPath`, esbuild의 `publicPath`) | 통과 |
| `routing.files`의 주소가 `routing.alwaysStable`에 걸린다 | 설정을 거절한다. 그 주소는 항상 기존 파일이 나가서 카나리가 나가지 않는다 |
| 버킷에 기존 파일이 없다 | 시작하지 않는다 |

### 조각을 나눠 불러오는 SDK

`files` 방식에서는 빌드에 **전체 주소**를 넘긴다: `KKANARI_BASE=https://<provider.siteUrl>/_kk/<id>/`. SDK는 남의 사이트에서 실행되므로 도메인이 없는 주소(`/_kk/<id>/`)는 그 사이트의 주소가 되기 때문이다. `provider.siteUrl`이 없으면 넘기지 못한다.

- 조각은 주소를 바꾸지 않고 릴리스 폴더에서 그대로 나간다. 롤백한 뒤에도 폴더가 남아 있어, 열어 둔 화면은 자기 버전의 조각을 계속 받는다.
- 남의 사이트에서 `import()`나 `fetch`로 조각을 받으려면 CORS 헤더가 있어야 한다(아래 "CORS가 필요한 불러오기"). webpack처럼 `<script>`로 조각을 넣는 도구는 없어도 된다.
- 실제 AWS에서 본 것(2026-12-24): webpack으로 만든 SDK를 배포 역할로 100% 내보내고, 다른 출처의 페이지에서 Chrome으로 불렀다. `/v1/payment.js`가 카나리였고, `PaymentSDK.pay()`가 조각을 `/_kk/ck1/v1/chunks/…`에서 받아 실행됐다. 롤백 뒤 `/v1/payment.js`는 기존 파일이 됐고 옛 조각 주소는 계속 200이었다.
- 검사는 빌드 결과에서 글자를 찾는 것이다: 적지 않은 파일의 **이름**이 적어 둔 파일(과 JS·CSS 조각) 안에 나오는 곳을 모두 찾아, 그 앞에 붙은 경로가 릴리스 폴더가 아닌 곳을 가리키면 막는다. `\uXXXX`, `\/`, `%20` 같은 표기는 풀어서 본다. 전체 주소를 둘로 나눠 쓴 것(`base + "heavy.js"`)도 막는다(글자만으로는 상대 주소와 구분할 수 없다). 한 덩어리(`"https://…/_kk/<id>/v1/heavy.js"`)로 쓰면 통과한다. webpack과 esbuild의 `publicPath`는 그대로 통과한다. 주소를 실행 중에 조립하는 SDK(`dir + name + ".svg"`)는 잡지 못한다. 주석 안의 주소도 걸린다(지나치게 막는 쪽이다). 미리 보기(`?__canary=<id>`)로 먼저 확인한다.
- 도구별 결과는 README의 "빌드 도구" 표에 있다.

## 권한

Terraform 모듈에 `files`를 주면, 모듈이 만드는 배포·제어 정책이 버킷의 그 파일들을 읽을 수 있게 된다(`index.html` 대신). `canary`, `finish`, `doctor`가 기존 파일이 있는지와 바뀌었는지를 볼 때 읽는다.

## 알아 둘 것

- **방문자를 쿠키로 가르지 않는다.** 남의 사이트에서 불러 가는 요청에는 내 쿠키가 오지 않는다. IP, User-Agent, Accept-Language로 만든 값으로 뽑는다. 같은 사람도 IP가 바뀌면(와이파이 ↔ 이동통신) 받는 버전이 바뀔 수 있다.
- **대상 지정(`segments`)은 IP와 User-Agent 조건만 쓸모가 있다.** 헤더와 쿠키 조건은 남의 페이지에서 붙일 수 없다.
- **브라우저 캐시만큼 늦게 들어온다.** 기존 파일을 오래 캐시한 방문자는 그 시간이 지나야 카나리에 들어온다. 실제 비율이 설정보다 낮게 나온다. 카나리 응답에는 `Cache-Control: no-cache`를 붙여 롤백이 바로 보이게 한다. `doctor`가 기존 파일의 캐시 시간을 알려 준다.
- **지표는 SDK가 직접 보낸다.** 오류는 남의 페이지에서 난다. SDK가 릴리스 ID와 함께 보내야 자동 롤백이 카나리와 나머지를 비교할 수 있다. `@kkanari/runtime`의 패널은 쓰지 않는다.
- **여러 파일을 함께 나누면 섞일 수 있다.** 주소마다 따로 뽑지는 않으므로 같은 방문자는 같은 버전을 받지만, 브라우저 캐시 때문에 새 JS와 옛 CSS가 잠깐 함께 쓰일 수 있다. 첫 버전은 파일 하나를 기준으로 한다.
- **`integrity`(SRI)를 쓰는 페이지에서는 쓸 수 없다.** 내용이 바뀌면 브라우저가 막는다.
- **한 설치는 한 방식이다.** 같은 배포에서 화면도 나누고 파일도 나누는 것은 지원하지 않는다.

## 확인한 것 (실제 AWS, 2026-12-24)

| 한 것 | 결과 |
|---|---|
| `doctor` (카나리 없음 / 100%) | 정상 16 / 17. 화면 대신 `/v1/payment.js`를 받아 본다 |
| `canary --preview` 뒤 `?__canary=<id>` | 그 요청만 새 파일, `x-canary-channel: preview`. 쿼리 없는 요청은 기존 파일 |
| `canary --weight 100` | `/v1/payment.js`가 새 파일, `Cache-Control: no-cache`, `Set-Cookie` 없음. `/`와 다른 파일은 헤더·쿠키 그대로 |
| 30% (User-Agent를 바꿔 120명) | 31명이 새 파일. 같은 방문자는 5번 모두 같은 결과 |
| `rollback` | 1~2분 뒤 30명 모두 기존 파일 |
| `finish` | 기존 파일이 그대로면 거절. 버킷의 파일을 새로 올린 뒤에는 끝남 |
| 다른 출처의 페이지에서 `<script src>` (Chromium) | 카나리 100%에서 새 SDK가 로드됨. 롤백 뒤 새로고침하면 기존 SDK |

| 파일 두 개(`/v1/payment.js`, `/v1/payment.css`)를 30%로 | User-Agent를 바꾼 80명 모두 JS와 CSS가 같은 버전. 새 버전은 25명 |
| 스케줄러(Lambda)와 CloudWatch 지표 | 카나리의 오류율을 75%로 넣자 약 2분 뒤 자동 롤백. 이력에 "카나리 오류율 75.00% (40개 중 30개)가 상한 20.00%를 넘었다" |

### 모듈이 만든 역할로 (2026-12-24)

관리자 권한이 아니라 Terraform 모듈의 배포·제어 정책만 가진 역할로 했다. 나누는 파일은 `/v1/payment.js`, `/v1/payment.css` 둘이다.

| 역할 | 한 것 | 결과 |
|---|---|---|
| 배포 | `canary --id rl1 --weight 100 --wait` (빌드, 업로드, 기존 파일 읽기, KVS, 이력) | 됨. 두 파일 모두 새 버전이 나감 |
| 제어 | `set 50 rl1` | 됨 |
| 제어 | `finish rl1` (기존 파일이 그대로) | 거절. 기존 파일을 읽어 판단했다 |
| 제어 | `rollback rl1 --wait` | 됨 |
| 제어 | `doctor` | "버킷에 /v1/payment.js, /v1/payment.css이 있다" |
| - | 롤백 뒤 `?__canary=rl1`, `?__canary=typo999` | 404, `Cache-Control: no-store` |
| - | `?__canary=stable` | 200, 기존 파일 |

모듈의 `ReadRootIndex` 문장이 `index.html` 대신 이 두 파일을 가리키는 것을 정책 출력으로 확인했다.

### CORS가 필요한 불러오기 (`type="module"`, `fetch`, `crossorigin`)

처음 시험 환경에서는 Chrome이 막았다. **kkanari 때문이 아니었고, 원인은 CloudFront의 응답 헤더 정책이었다.** (2026-12-24에 찾음)

- **원인.** Managed-SimpleCORS 정책은 요청에 허용하지 않은 헤더가 하나라도 있으면 `Access-Control-Allow-Origin`을 붙이지 않는다. `curl`로 확인했다: `Origin`만 보내면 붙고, `priority: u=1`이나 `x-foo: 1`을 더하면 빠진다(`sec-fetch-*`는 상관없다). Chrome은 `fetch`와 모듈 요청에 `priority`를 붙인다. 그래서 `<script src>`는 되고 `fetch`, `type="module"`, `import()`만 막혔다.
- **고친 방법.** 정책을 요청 헤더를 허용하는 것(Managed-CORS-With-Preflight)으로 바꿨다. 그 뒤 `curl`에서 `priority`가 있어도 헤더가 붙었고, Chrome 156에서 남의 출처의 페이지가 `fetch`, `import()`, `<script type="module">`, `<script crossorigin>`으로 `/v1/payment.js`를 모두 받았다.
- **`doctor`가 미리 알려 준다.** `files` 방식이면 적어 둔 주소마다 `Origin`만 넣은 요청과 `priority`를 더한 요청을 보내 본다. 둘 다 붙으면 정상, 뒤의 것만 빠지면 경고(고치는 법 포함), 둘 다 없으면 "`<script src>`로만 부를 수 있다"고 알린다.
- kkanari 쪽에서 확인한 것: 카나리 응답과 기존 응답 모두 CloudFront가 붙인 CORS 헤더를 그대로 내보낸다(`curl`에 `Origin`을 넣어 확인). 함수는 응답 헤더를 지우지 않는다.
- 확인하지 않은 것: 정책을 바꾼 뒤 **카나리가 나가는 동안**의 브라우저 동작(기존 파일로만 봤다), 버킷의 CORS 설정을 쓰는 구성, 자격 증명을 함께 보내는 요청(`credentials: 'include'`. `*`로는 안 된다).

하지 않은 것: Safari와 Firefox, 실제 방문자 IP가 여럿일 때의 분포, 페르소나 심사.
