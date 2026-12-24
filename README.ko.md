# kkanari

[English](README.md) · **한국어**

> ⚠️ **개발 중이고, 이 브랜치(`next`)는 구조를 바꾸는 중이다.** 아직 배포하지 않았고 **npm에도 없다.** 명령, 설정 항목, 저장 형식이 계속 바뀐다. 운영 환경에 쓰지 않는다.

정적 프론트엔드(S3 + CloudFront)에서 위험한 기능만 일부 방문자에게 먼저 내보내는 도구다.

**평소 배포는 지금 방식 그대로 둔다.** 사내 배포가 버킷 루트에 쓰고, kkanari는 거기에 쓰지 않는다. 위험한 기능이 있을 때만 그 빌드를 방문자 몇 %에게 먼저 보내고, 지켜본 뒤 끄거나 평소 배포로 내보낸다.

```bash
kkanari canary --weight 5   # 빌드 → /_kk/<id>/에 올리기 → 방문자 5%가 받는다
kkanari canary --plan slow  # 설정에 적어 둔 일정(rollout.plans) 가운데 하나를 골라 시작한다
kkanari set 25              # 비율을 바꾼다. 다시 빌드하지 않고 캐시도 지우지 않는다
kkanari rollback            # 끈다. 모두 사내 배포로 돌아간다
kkanari finish              # 사내 배포가 이 기능을 내보낸 뒤 카나리를 끝낸다
kkanari watch               # 일정대로 올리고, 오류율이 나쁘면 롤백한다
kkanari approve <id> --to <비율> / pause / resume
kkanari canary --preview    # 올리기만 한다. 링크(?__canary=<id>)를 연 사람만 본다
kkanari segment on qa       # 설정에 적은 대상(사내 IP, 헤더, 쿠키)은 비율과 상관없이 카나리를 본다
kkanari fix qa <릴리스>     # 대상을 릴리스에 고정한다 (unfix로 푼다)
kkanari ui                  # 같은 조작을 브라우저 화면에서 (이 컴퓨터에서만 열린다)
kkanari status              # 지금 방문자가 무엇을 보는지
kkanari list                # 올라가 있는 릴리스와 어디에 쓰이는지
kkanari prune               # 쓰이지 않는 옛 릴리스를 지운다 (지울 것을 보여 주고 물은 뒤)
kkanari history             # 언제 누가 무엇을 했는지
kkanari doctor              # 설정·KVS·버킷·배포·사이트가 서로 맞는지 점검
```

> **이름.** 까나리액젓은 맛을 보며 조금씩 넣는다. 카나리 배포가 하는 일이 그것이다. 발음도 "카나리"와 비슷하다.

## 기능 플래그가 있는데 왜 쓰나

코드에서 `if (flag)`로 갈라지는 기능은 기능 플래그가 더 낫다. 대상을 세밀하게 고를 수 있고 배포 없이 꺼진다. kkanari는 **플래그로 감쌀 수 없는 변경**을 위한 것이다.

- **내 앱이 쓰는** 라이브러리 버전 올리기 (React, 결제 SDK, 디자인 시스템). 한 번들에 두 버전을 같이 넣기 어렵다. 내가 만든 SDK를 남에게 배포하는 것과는 다르다([지원 범위](#지원-범위))
- 빌드 도구와 설정 변경 (번들러 교체, 번들 분할, 폴리필)
- 넓은 리팩터링 (상태 관리나 라우터 교체)
- 플래그 분기를 걷어내는 배포

플래그는 코드의 한 분기를 나누고, 카나리는 빌드 전체를 나눈다. 그래서 코드를 고치지 않아도 되고, 분기 바깥에서 난 문제도 잡힌다.

## 동작 방식

1. `kkanari canary`가 파일 경로를 `/_kk/<id>/`로 잡아 앱을 빌드하고 그 폴더에 올린다. 올린 폴더는 바뀌지 않는다.
2. CloudFront Function이 **화면** 요청을 본다. 카나리로 정해진 방문자면 경로를 `/_kk/<id>/index.html`로 바꾼다. 나머지 방문자와 모든 파일 요청(JS, CSS, 이미지)은 경로를 바꾸지 않고 버킷 루트로 보낸다. 카나리가 나가는 동안에는 방문자 쿠키(`__cv`)가 없는 요청의 응답에 그 쿠키를 붙인다. IP가 바뀌어도 같은 쪽에 남게 하려는 것이다. 카나리가 없으면 아무것도 붙이지 않는다.
3. "어느 카나리를 몇 %에게"는 CloudFront KeyValueStore의 값 하나다. 비율 변경과 롤백은 이 값을 고치는 일이다.

**카나리가 없으면 함수는 아무것도 바꾸지 않는다.** 경로도, 쿠키도, 헤더도 그대로다. 응답이 kkanari를 붙이기 전과 같다.

그 밖의 성질:

- 방문자는 한쪽에 머문다(쿠키. 쿠키가 막혀 있으면 IP와 브라우저 정보로 정한다). 검색 봇은 항상 사내 배포를 받는다.
- 카나리 전에 열어 둔 탭이 깨지지 않는다. 파일 주소는 바꾸지 않기 때문이다.
- 카나리에는 유효 시간이 있다(기본 30분). 스케줄러나 `kkanari watch`가 계속 늘리고, `set`을 해도 늘어난다. 아무것도 늘리지 않으면 엣지가 스스로 끈다.
- 카나리를 시작한 뒤 루트의 `index.html`이 바뀌지 않았으면 `finish`를 거절한다. 기능이 방문자에게서 말없이 사라지는 것을 막는다.
- 명령을 실행하는 사이에 상태가 바뀌었으면 아무것도 하지 않고 그렇게 말한다. `rollback`만 예외로, 지금 나가는 것을 끄고 달랐다고 알린다.
- KeyValueStore에 값이 없으면 "카나리가 없다"가 아니라 "확인하지 못했다"고 하고 1로 끝난다.

## 지원 범위

| | |
|---|---|
| 이 브랜치에서 지원 | S3 + CloudFront로 서비스하는 SPA(React, Vue, Svelte, 순수 TS)와, 남의 사이트가 불러 가는 고정 주소 파일(SDK). 빌드 도구는 아래 "빌드 도구" |
| 인프라 | 가지고 있는 S3 + CloudFront. `infra/terraform` 모듈이 KeyValueStore, 함수 두 개, IAM 정책을 더한다 |
| 지원하지 않음 | 서버 렌더링 앱, Amplify Hosting, Vercel, 백엔드가 만드는 HTML, HTML을 캐시하는 서비스 워커, viewer 이벤트의 Lambda@Edge, viewer-request에 이미 붙은 CloudFront Function(직접 합쳐야 한다) |
| 버킷 구조 | `index.html`이 버킷 맨 위에 있어야 한다. `shop/index.html`처럼 폴더 안에 있거나 CloudFront의 Origin Path를 쓰는 구성은 아직 지원하지 않는다. `kkanari doctor`가 알려 준다 |

### 카나리로 나눌 수 있는 것

kkanari는 **내 사이트의 HTML**을 나눈다. 뽑힌 방문자에게 새 `index.html`을 주면 새 JS와 CSS는 그 안의 주소를 따라온다. 기준은 방문자가 접속할 때마다 내 S3 + CloudFront에서 받아 가는가다.

| 경우 | 카나리 |
|---|---|
| 내 SPA. 앱이 쓰는 패키지의 새 버전, `index.html`의 스크립트 주소를 바꾼 것도 포함 | 된다 |
| 남의 사이트가 불러 가는 고정 주소 파일(`<script src="https://js.example.com/v1/sdk.js">`), 그런 파일을 불러오는 껍데기 npm 패키지 | `routing.mode: 'files'`로 된다. [docs/files.md](docs/files.md) |
| 코드가 전부 든 npm 패키지 | 안 된다. 코드가 쓰는 쪽의 JS 안에 들어가 내 CloudFront를 지나지 않는다. 그 패키지를 쓰는 사이트가 자기 빌드를 카나리한다 |
| 남의 서버에 있는 파일 | 안 된다. 내 CloudFront를 지나지 않는다 |
| 서버가 화면을 만드는 Next.js (SSR, ISR) | 지원하지 않는다. HTML을 서버가 만들어 서버도 두 벌이 필요하다 |
| 한 화면을 이루는 서비스마다 다른 비율(마이크로 프론트엔드) | 지원하지 않는다. 앱 하나 단위로 나눈다 |

### 빌드 도구

어떤 도구로 만들었는지가 아니라 **빌드 결과**를 보고 판단한다. 규칙은 하나다: 빌드할 때 넘겨주는 `KKANARI_BASE`를 파일 주소의 앞부분으로 쓴다. 아래는 [examples/bundlers](examples/bundlers)의 같은 소스를 도구 넷으로 빌드해 자동 테스트로 확인한 것이다(`packages/cli/test/bundlers.test.ts`).

| 도구 | 화면 (`spa`) | 파일 하나짜리 SDK (`files`) | 조각을 나누는 SDK (`files`) |
|---|---|---|---|
| Vite | 된다. `@kkanari/vite` 플러그인 | 된다 | 막는다. 조각을 상대 주소로 불러 카나리 방문자에게만 깨진다. 파일 하나로 묶는다 |
| webpack | 된다. `output.publicPath`에 `KKANARI_BASE` | 된다 | 된다. `output.publicPath`에 `KKANARI_BASE` (실제 AWS와 Chrome에서도 확인) |
| Rollup | 된다. HTML의 시작 파일 주소에 `KKANARI_BASE`를 붙인다 | 된다 | 막는다. Vite와 같다 |
| esbuild | 된다. Rollup과 같다 | 된다 | 된다. `publicPath`에 `KKANARI_BASE` |

앱 안 패널과 릴리스 ID 넣기는 `@kkanari/vite`, `@kkanari/next`에서만 해 준다. 안 되는 빌드는 올리기 전에 막고 이유를 알려 준다. 글자를 찾는 검사라 모든 경우를 잡지는 못하므로, 미리 보기 링크로 먼저 확인한다.

## 상태

이 브랜치에는 새 구조의 가장 작은 한 바퀴가 있다. 진행 상황은 [docs/restructure.md](docs/restructure.md)에 적는다.

**실제 AWS 계정에서 잰 것** (서울, 2026-12-22):

- 카나리가 없을 때 화면과 파일 응답에 kkanari의 쿠키나 헤더가 없고, 원본의 `Cache-Control`이 그대로다
- 5% 카나리가 가상 방문자 4,000명 중 5.05%, 50%가 2,000명 중 47.7%로 나왔다. 두 번째 요청에서 쪽이 바뀐 방문자는 없었다
- `rollback`은 약 51초에 우리가 볼 수 있는 모든 엣지에 반영됐다
- 유효 시간을 5분으로 둔 카나리는 명령 없이 만료 시각 1초 안에 나가지 않게 됐다
- `finish`는 루트 배포 전에는 거절되고 뒤에는 됐다
- 스케줄러를 설치하고 터미널을 닫은 상태에서 카나리가 5% → 25%로 올라간 뒤 승인을 기다렸다. 카나리가 없을 때 Lambda의 KVS API 호출은 0번이었다
- 5% → 25% → 50%(승인) → 100% 일정이 `canary --watch`로 스스로 올라가다 승인에서 멈췄고, 오류율을 나쁘게 하자 다음 확인에서 롤백됐다(종료 코드 5)
- KeyValueStore 값을 깨뜨리면 모든 방문자가 사내 배포를 받았다. 값을 지우면 명령이 쓰지 않고 1로 끝났고, `terraform apply`로 복구됐다

**이 브랜치에 아직 없는 것**: CLI에서 보내는 Slack·웹훅 알림, CloudFormation 빠른 시작, GitHub Actions, 설치 명령(`init`, `attach`, `detach`). `main` 브랜치는 모든 배포를 kkanari로 하던 이전 구조다.

로컬 테스트: `pnpm test`.

## 써 보기

CloudFront로 서비스하는 S3 버킷과, 버킷 루트에 이미 배포된 앱이 있어야 한다. Terraform, Node 20 이상, pnpm이 필요하다.

**1. 인프라.** 모듈을 넣고 함수 두 개를 기본 캐시 동작에 연결한다.

```hcl
module "canary" {
  source      = "github.com/KwangminNam/kkanari//infra/terraform?ref=next"
  name        = "shop"
  app         = "shop"
  bucket_name = aws_s3_bucket.web.bucket
}

# aws_cloudfront_distribution의 default_cache_behavior 안
function_association {
  event_type   = "viewer-request"
  function_arn = module.canary.viewer_request_function_arn
}
function_association {
  event_type   = "viewer-response"
  function_arn = module.canary.viewer_response_function_arn
}
```

버킷 정책은 CloudFront가 `_kk/*`를 읽게 하고, `_kk/_canary/*`와 `_kk/*/_release.json`은 막아야 한다. [poc/terraform/main.tf](poc/terraform/main.tf)가 SPA 오류 응답(403 → `/index.html`)까지 들어 있는 전체 예시다.

**2. 소스에서 설치** (아직 npm에 없다). 패키지를 빌드하고 파일로 묶은 뒤, 그 파일을 앱에 설치한다.

```bash
git clone -b next https://github.com/KwangminNam/kkanari && cd kkanari
pnpm install && pnpm build
mkdir -p packed && for p in edge runtime cli vite; do (cd packages/$p && pnpm pack --pack-destination ../../packed); done

cd /내/앱/폴더
npm install -D /kkanari/폴더/packed/kkanari-{edge,runtime,cli,vite}-0.1.0.tgz
npx kkanari --help        # 이제 `npx kkanari`로 명령을 칠 수 있다
```

네 파일을 한 번에 설치한다. `@kkanari/cli`와 `@kkanari/vite`가 나머지 둘에 기대는데 npm에는 아직 아무것도 없기 때문이다. pnpm을 쓰면 앱의 `package.json`에 아래를 먼저 넣고, `cli`와 `vite` 파일만 `pnpm add -D`한 뒤 `pnpm exec kkanari`로 친다.

```json
{ "pnpm": { "overrides": {
  "@kkanari/edge": "file:/kkanari/폴더/packed/kkanari-edge-0.1.0.tgz",
  "@kkanari/runtime": "file:/kkanari/폴더/packed/kkanari-runtime-0.1.0.tgz"
} } }
```

아래의 명령은 `kkanari …`로 적는다. 앱 폴더에서 `npx kkanari …`(또는 `pnpm exec kkanari …`)로 친다.

**3. 설정.** 앱 폴더의 `kkanari.config.ts`:

```ts
import { defineConfig } from '@kkanari/cli'

export default defineConfig({
  app: 'shop', // 모듈의 app과 같게
  provider: {
    type: 'aws',
    region: 'ap-northeast-2',
    bucket: 'my-bucket',
    kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/…', // 모듈 출력 kvs_arn
    siteUrl: 'https://shop.example.com',
    distributionId: 'E1234567890ABC', // CloudFront 배포 ID. doctor가 함수 연결과 캐시 설정을 볼 때 쓴다
  },
  build: { command: 'pnpm build', outDir: 'dist' }, // 평소 쓰는 빌드 명령 (npm run build 등)
})
```

Terraform 모듈에 `segments`(대상 지정)나 `files`를 주었다면 설정 파일에도 **같은 내용으로** 적는다. 다르면 `kkanari doctor`가 "함수에 들어 있는 옵션이 설정 파일과 다르다"고 알려 준다. 값은 모듈을 적용한 사람(플랫폼 팀)에게 받는다.

**4. 빌드 플러그인.** `vite.config.ts`:

```ts
import { defineConfig } from 'vite'
import { canary } from '@kkanari/vite'

export default defineConfig({ plugins: [canary()] })
```

**5. AWS에 로그인하고, 점검하고, 카나리 실행.**

kkanari는 내 컴퓨터에 이미 있는 AWS 로그인(`aws sso login`, 또는 `AWS_PROFILE`로 정한 프로필)을 쓴다. 키를 묻거나 저장하지 않는다. 로그인이 없거나 역할에 권한이 빠져 있으면, 명령이 무엇이 빠졌고 Terraform의 어느 출력을 붙이면 되는지 알려 준다. 자세히는 [docs/adoption.md](docs/adoption.md)의 "권한".

```bash
kkanari doctor                # 아무것도 바꾸지 않는다. 알려 주는 것부터 고친다
kkanari canary --weight 5     # 다음에 칠 수 있는 명령을 알려 준다
kkanari set 50
kkanari rollback              # 또는: 평소 방식으로 기능을 배포한 뒤 kkanari finish
```

바꾼 것은 약 1분 안에 모든 방문자에게 반영된다. 카나리를 직접 보려면 `https://<사이트>/?__canary=canary`를 연다. `?__canary=stable`을 열면 사내 배포로 돌아간다.

## 터미널 없이 돌리기

`kkanari watch`는 터미널을 켜 둔 동안만 돈다. Terraform 모듈로 스케줄러를 설치하면 EventBridge Scheduler가 1분마다 Lambda를 부르고, 그 Lambda가 같은 `tick`을 돌린다.

```hcl
module "canary" {
  # …
  scheduler = {
    enabled  = true
    site_url = "https://shop.example.com"   # 카나리가 없을 때 KVS API를 부르지 않게 한다
    email    = "oncall@example.com"         # 구독 확인 메일의 링크를 눌러야 온다
    # metrics = { type = "sentry", org = "acme", project = "shop-web", environment = "production" }
    # secrets = { SENTRY_AUTH_TOKEN = "/shop/sentry-token" }   # SSM 파라미터의 이름. 값은 넣지 않는다
  }
}
```

- 롤백했을 때, 멈췄을 때, 단계를 올렸을 때, 승인이 필요할 때, 지표를 읽지 못할 때 이메일을 보낸다.
- CloudWatch 알람 두 개가 Lambda를 밖에서 본다: 5분 동안 세 번 실패했다, 10분 동안 한 번도 돌지 않았다. 스케줄러가 죽으면 카나리의 유효 시간이 끝나 엣지가 스스로 끈다.
- 롤백은 실패가 아니라 정상 실행이다. Lambda는 KVS를 읽지 못했거나 롤백을 쓰지 못했을 때만 실패한다.
- 단계와 기준은 KeyValueStore에서 읽는다(카나리를 시작할 때 저장한 것). 판단에 설정 파일이나 S3의 파일을 쓰지 않는다.
- 유효 시간의 기본값이 30분이라, 스케줄러가 죽어도 카나리가 30분 넘게 남지 않는다. 스케줄러도 `watch`도 없으면 카나리는 30분 뒤 끝난다. 손으로만 쓴다면 `rollout.lease`를 더 길게 주거나 `false`로 끈다.

## 요금

kkanari의 요금은 거의 전부 **CloudFront KeyValueStore API 호출**이다. 함수 밖에서 부르면 1,000번에 1달러다(실제 청구서로 확인). 이 API를 주기적으로 부르면 쌓이므로 kkanari는 그러지 않는다.

| 상황 | KVS API 호출 | 어림 |
|---|---|---|
| 카나리 없음 (스케줄러, `tick`) | 0번. 엣지 함수에 대신 묻는다 | 한 달 $0 |
| 카나리가 나가고 지켜보는 중 (모듈의 스케줄러, `watch`) | 처음 2번, 그 뒤 10분마다 유효 시간 연장과 한 시간에 한 번 확인 | 하루 약 $0.6 |
| 카나리가 나가는 동안 `kkanari tick`을 cron 등으로 **매번 새로 실행** | 돌 때마다 2번. 앞에서 읽은 것을 기억하지 못한다 | 1분 간격이면 하루 약 $2.9. 모듈의 스케줄러나 `watch`를 쓴다 |
| `provider.publicStatus: false`이거나 `siteUrl`이 없음 | 볼 때마다 2번 | 1분 간격이면 하루 약 $3.5 |
| 사람이 치는 명령 | 2~6번 | 한 번에 1센트 미만 |
| `kkanari ui`를 켜 둠 | 열 때 2번, 그 뒤로는 엣지로 읽는다. 탭이 가려지거나 10분 동안 조작이 없으면 읽기를 멈춘다 | 한 시간에 1센트 안팎 |

`kkanari watch`는 시작할 때 하루 예상 요금을, 끝날 때 실제로 부른 횟수를 말한다.

이와 별개로, 함수를 붙이면 **카나리가 있든 없든 그 동작을 지나는 모든 요청**에 CloudFront Functions와 KeyValueStore 읽기 요금이 붙는다. 요청 100만 건에 약 $0.23이고, 한 달 200만 건까지는 무료다.

## 보안

**kkanari에는 서버도, 계정도, 중앙 서비스도 없다.** 내 컴퓨터나 CI에서 돌고, 내 AWS 계정하고만 통신하고, 내 S3 버킷의 도구 폴더와 KeyValueStore에만 쓴다. kkanari 쪽으로 가는 데이터는 없다.

- **자격 증명을 받거나 저장하지 않는다.** AWS CLI와 같은 방식으로 읽는다.
- **역할로 실행할 때는 지역 STS 주소에서 자격을 받는다.** 전역 주소(`sts.amazonaws.com`)에서 받은 임시 자격은 KeyValueStore가 `Authentication failed`로 거절한다(실측). `AWS_REGION`을 정하면 된다. GitHub Actions의 `configure-aws-credentials`는 `aws-region`을 주면 된다.
- **사내 배포를 바꿀 수 없다.** 모듈이 만드는 IAM 정책은 도구 폴더 아래에 새 파일을 올리는 것만 허용한다. 삭제는 없고, 루트의 `index.html`은 읽기만 한다.
- **내부 파일은 방문자에게 가지 않는다.** 이력과 소유자 파일은 엣지 함수와 버킷 정책이 둘 다 막는다. 카나리 HTML은 폴더 주소로 열 수 없다.
- **방문자 쿠키에 IP가 들어가지 않는다.** 설치마다 다른 비밀값을 섞은 해시이고 `HttpOnly`다.
- `/_kk/_canary/now`는 지금 카나리의 ID, 비율, 만료 시각을 공개로 돌려준다(salt는 넣지 않는다). 모듈의 `public_status = false`와 설정의 `provider.publicStatus: false`로 끈다.

주의: Terraform state에 엣지 함수의 비밀값이 들어 있다. 공개하지 않는다. 외부 보안 감사는 받지 않았다.

## 패키지

| 패키지 | 내용 |
|---|---|
| `@kkanari/cli` | `kkanari` 명령과 `defineConfig` |
| `@kkanari/edge` | 엣지 라우팅 로직(순수 함수)과 CloudFront Function 소스 |
| `@kkanari/vite` | Vite 플러그인 |
| `@kkanari/runtime` | 앱에서 쓰는 릴리스 ID와 채널. 의존성 없음 |
| `@kkanari/scheduler` | Lambda 진입점. 묶어서 `infra/terraform/scheduler/index.mjs`로 둔다 |
| `infra/terraform` | Terraform 모듈: KeyValueStore, 함수 두 개, IAM, 선택으로 스케줄러 |

## 문서

| 문서 | 내용 |
|---|---|
| [docs/adoption.md](docs/adoption.md) | 운영 중인 사이트에 붙이는 순서, 권한, 떼는 법 |
| [docs/operations.md](docs/operations.md) | 카나리를 내보내는 날의 순서, 일정, 대상 지정, 종료 코드, 일이 틀어졌을 때 |
| [docs/metrics.md](docs/metrics.md) | 자동 롤백의 기준과 지표 도구 연결 |
| [docs/design.md](docs/design.md) | 엣지 함수의 판단 순서, KVS 값의 형식, 요금 |
| [infra/terraform/README.md](infra/terraform/README.md) | Terraform 모듈의 변수와 출력 |
| [docs/restructure.md](docs/restructure.md) | 어디까지 만들었고 실제 AWS에서 무엇을 확인했는지 |

이전 구조의 문서는 `docs/archive/v2/`에 있다.

## 개발

```bash
pnpm install
pnpm test          # 전부 빌드한 뒤 테스트
pnpm typecheck
node packages/cli/dist/bin.js --help
```

- Node 20 이상과 pnpm이 필요하다.
- `packages/edge/src/route.ts`는 컴파일된 **그대로** CloudFront Function에 들어간다. 그래서 보수적인 문법만 쓴다(구조 분해, 전개, 옵셔널 체이닝, `for…of`, 클래스, 호출 인자 안의 `await` 없음). 테스트가 빌드 결과에서 이것을 검사한다.
- `@kkanari/edge`를 빌드하면 `infra/terraform/functions/`도 다시 만들어진다. 함께 커밋한다.

## 라이선스

[MIT](LICENSE)
