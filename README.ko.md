# kkanari

[English](README.md) · **한국어**

> ⚠️ **아직 개발 중이다.** 정식 출시 전이고 **npm에 올라가 있지 않다.** 명령, 패키지 이름, 설정 항목이 바뀔 수 있다. 아직 운영 환경에 쓰지 않는다.

<p align="center">
  <img src="docs/media/kkanari-ui-demo.gif" width="320" alt="kkanari ui: canary를 10%에서 50%로 올리고, 일부러 넣은 오류로 자동 롤백되는 모습">
  <br>
  <sub>실제 AWS 테스트 계정에서 찍었다. <a href="docs/media/kkanari-ui-demo.mp4">MP4 (1080×1920)</a></sub>
</p>

정적 프론트엔드를 AWS에 카나리 배포하는 도구. 새 빌드를 방문자 5%에게 먼저 내보내고, 오류율을 보고, 전체로 넓히거나 되돌린다. 몇 초 안에 반영되고 재빌드도 캐시 무효화도 없다.

S3, CloudFront, CloudFront Functions, CloudFront KeyValueStore만 쓴다. 띄워 둘 서버나 컨테이너가 없다.

```bash
kkanari deploy            # 빌드 → 업로드 → 5%에 먼저
kkanari set 25            # 비율 변경. 1분 안팎에 모든 방문자에게, 재빌드 없음
kkanari promote           # 전체 전환
kkanari rollback          # 카나리 중단
kkanari revert            # 전환한 뒤에 문제를 발견했을 때 직전 stable로
```

> **이름**: 까나리액젓처럼 조금씩 넣어 가며 간을 본다. 카나리 배포가 하는 일이다.

## 동작 원리

1. 빌드 결과를 버전마다 다른 폴더(`releases/<id>/`)에 올린다. 한 번 올린 폴더는 바뀌지 않는다.
2. CloudFront Function이 **캐시 조회 전에** 요청 주소를 버전 폴더로 바꾼다.
3. "어느 버전에 몇 %"는 CloudFront KeyValueStore의 값 하나에 둔다.

비율 변경·전환·롤백은 그 값 하나를 고치는 일이다. 버전마다 경로가 달라 CDN 캐시가 저절로 갈리고, 무효화할 것이 없고, 새 HTML은 자기 릴리스의 자산만 가리킨다.

한 방문자는 한 버전을 계속 본다(쿠키로 고정하고, 쿠키가 막혀 있어도 같은 값이 계산된다). 검색 봇과 `/robots.txt` 같은 경로는 항상 stable을 받는다.

## 지원 범위

빌드하면 정적 파일만 나오고, 그 파일을 S3에서 CloudFront로 서빙하는 프론트엔드면 된다. React 전용이 아니다.

| | |
|---|---|
| 된다 | Vite 앱 (React, Vue, Svelte, Solid, 순수 TS — Vite 플러그인), Next.js `output: 'export'` (설정 헬퍼), 그 밖의 정적 빌드 (자산 경로를 직접 설정) |
| 인프라 | 직접 만든 S3 + CloudFront. Terraform, CloudFormation, 콘솔 어느 것으로 관리해도 된다 |
| 안 된다 | 서버 렌더링 앱 (Next.js SSR·Server Actions·ISR, Nuxt SSR, SvelteKit·Remix 서버 모드), Amplify Hosting, Vercel, 백엔드가 렌더링하는 HTML, HTML을 캐시하는 서비스 워커, viewer 이벤트에 Lambda@Edge가 있는 배포 |

## 현재 상태

**실제 AWS 계정에서 확인한 것** (서울 리전, 2026-12-20)

- 배포·비율 변경·전환·롤백·되돌리기가 15초 안팎부터 방문자에게 반영되기 시작해 1분 안팎에 모두에게 퍼진다 (엣지 노드마다 반영 시점이 조금씩 다르다)
- 로컬 관제 화면(`kkanari ui`)에서 비율을 50%로 바꾸면 실제 방문자 400명 기준 49~53%가 되고, 일부러 넣은 오류율 5%가 "기준 초과"로 뜬 뒤 자동 롤백된다
- 50% 카나리를 방문자 400명으로 재니 47.3%. 방문자마다 캐시가 갈리지 않았다
- 10% → 30% → stable 자동 진행. 사람 개입 없음
- 오류율 5% 릴리스를 첫 판단에서 자동 롤백 (CloudWatch 지표로도 확인)
- 배포·롤백·전환을 10번 넘게 한 뒤에도 **Terraform 드리프트 0**
- 빠른 시작용 CloudFormation 템플릿이 배포되고 트래픽을 받는다

로컬 테스트를 모두 통과한 상태에서 실제 AWS가 결함들을 찾아냈고(외부 검토가 제기한 보안 결함 2개 포함) 모두 고쳤다. 그중 하나는 CloudFront 자바스크립트 런타임이 받지 않는 `await` 위치 때문에 모든 요청이 503이 나는 결함이었다. 자세한 내용: [docs/poc-checklist.md](docs/poc-checklist.md)

**아직 확인하지 않은 것**: Sentry·Datadog 지표 공급자, GitHub Actions 워크플로, 실제 브라우저(뒤로 가기 캐시, 모바일 Safari), 순수 Vite·Next.js static export 밖의 프레임워크

로컬 테스트 363개 통과.

## 빠른 시작 (새 프로젝트)

새 React(Vite) 앱을 만들어 아래 순서를 그대로 따라 실제 AWS에 배포해 확인했다(2026-12-20). 걸린 시간도 그때 잰 값이다.

이미 S3 + CloudFront로 운영 중인 앱이면 이 절차가 아니라 [docs/adoption.md](docs/adoption.md)를 따른다. 이 절차는 버킷과 CloudFront 배포를 **새로** 만든다.

### 0. 준비물

**꼭 필요한 것**

- Node 20 이상
- AWS 자격증명. AWS SDK가 읽을 수 있으면 된다 (`aws configure`, `AWS_PROFILE`, SSO, 환경변수 등)
- pnpm: kkanari를 소스에서 빌드할 때만 필요하다. npm에 올라가면 필요 없어진다

**처음 한 번만**

- 인프라를 만들 권한 (CloudFormation, S3, CloudFront, IAM). 이후 배포·롤백은 훨씬 좁은 권한으로 된다. 팀이라면 3단계만 인프라 담당자가 해도 된다

**있으면 편한 것**

- AWS CLI v2: 3단계(스택 생성)와 사이트 주소 확인에 쓴다. 없으면 CloudFormation 콘솔에서 템플릿 파일을 올려도 된다
- git: 있으면 릴리스 이름이 커밋 해시(`7adc3a8`)가 되어 알아보기 쉽다. 커밋하지 않은 변경이 있으면 `7adc3a8-3f2a1c`처럼 뒤에 지문이 붙고, git이 없으면 배포 시각(`r20261220-213455`)이 이름이 된다

### 1. kkanari 설치 (소스에서)

아직 npm에 없어서 이 레포를 빌드해 패키지 파일(tarball)로 설치한다.

```bash
git clone https://github.com/KwangminNam/kkanari.git
cd kkanari
pnpm install && pnpm build
mkdir -p /tmp/kkanari-pkgs
for p in edge cli vite runtime next; do (cd packages/$p && pnpm pack --pack-destination /tmp/kkanari-pkgs); done
```

앱 폴더에서:

```bash
# edge는 cli가 의존하는 패키지라 함께 설치해야 한다
npm install -D /tmp/kkanari-pkgs/kkanari-edge-0.1.0.tgz \
               /tmp/kkanari-pkgs/kkanari-cli-0.1.0.tgz \
               /tmp/kkanari-pkgs/kkanari-vite-0.1.0.tgz
npm install    /tmp/kkanari-pkgs/kkanari-runtime-0.1.0.tgz   # 선택: 앱에서 릴리스 ID를 읽을 때

npx kkanari --help
```

### 2. 설정 파일과 인프라 템플릿 만들기

```bash
npx kkanari init --app my-shop --bucket my-shop-releases-<계정ID> --with-distribution
```

| 옵션 | 뜻 |
|---|---|
| `--app` | 앱 이름. 리소스 이름 앞에 붙는다 |
| `--bucket` | 새로 만들 S3 버킷 이름. **전 세계에서 하나뿐이어야 한다.** 계정 ID를 붙이면 겹치지 않는다. 생략하면 `<app>-releases` |
| `--with-distribution` | CloudFront 배포까지 새로 만든다 (새 프로젝트는 이것을 쓴다) |
| `--region` | 버킷 리전. 기본값은 `AWS_REGION` 또는 `ap-northeast-2` |
| `--github org/repo` | GitHub Actions용 배포·제어 IAM 역할까지 만든다. 계정에 GitHub OIDC 공급자가 이미 있어야 한다 |
| `--metrics` | 자동 롤백에 쓸 오류 수집 도구: `sentry`, `datadog-rum`, `cloudwatch`, `http`, `none`. 생략하면 물어본다 |

`init`은 **오류 수집 도구를 하나 물어본다.** `package.json`에서 Sentry·Datadog·CloudWatch RUM을 찾으면 그것을 기본값으로 보여 준다. 고른 도구에 맞춰 설정 파일의 `guard`를 채우고, 앱에 넣을 한 줄과 넣어야 할 비밀값을 알려 준다. 물을 수 없는 환경(CI 등)에서는 찾은 도구를, 못 찾으면 "안 씀"을 고른다.

**"안 씀"이어도 된다.** 비율 조정, 미리 보기, 전환, 롤백은 모두 동작한다. 오류율을 자동으로 보지 않으므로 비율을 올릴 때마다 사람이 확인하고 `kkanari approve`하도록 설정된다.

만들어지는 파일

| 파일 | 내용 |
|---|---|
| `kkanari.config.ts` | 설정 파일. KVS ARN과 배포 ID는 아직 `REPLACE_ME`다 (4단계에서 채운다) |
| `kkanari-stack.json` | CloudFormation 템플릿: 버킷, KeyValueStore, 엣지 함수 2개, CloudFront 배포 |
| `.github/workflows/kkanari-*.yml` | 배포, 수동 제어(버튼), 자동 진행(5분마다) 워크플로 |

### 3. 인프라 만들기 (약 4분)

```bash
aws cloudformation deploy --template-file kkanari-stack.json \
  --stack-name my-shop-canary --capabilities CAPABILITY_NAMED_IAM --region ap-northeast-2
```

### 4. 만든 리소스를 설정 파일에 채우기

```bash
npx kkanari link --stack my-shop-canary
```

스택 출력에서 KVS ARN과 배포 ID를 읽어 `kkanari.config.ts`에 적는다.

### 5. 빌드 플러그인 넣기

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { canary } from '@kkanari/vite'

export default defineConfig({
  plugins: [react(), canary()],
})
```

빌드 결과의 JS·CSS 주소가 이 릴리스의 폴더(`/releases/<id>/…`)를 가리키게 한다. 브라우저 주소는 그대로라 라우터 설정은 바꾸지 않는다. 플러그인을 빠뜨리면 `deploy`가 올리기 전에 막는다.

Vite가 아니면 빌드 도구의 자산 경로 설정(webpack `publicPath` 등)을 환경변수 `KKANARI_BASE`로 둔다. Next.js는 [아래](#nextjs)를 본다.

### 6. 첫 배포 (약 5초, 사이트 반영 약 10초)

```bash
npx kkanari deploy
```

커밋하지 않아도 배포된다. 첫 릴리스는 비교할 stable이 없어 **바로 stable**이 된다. 주소는 스택 출력의 `DistributionDomainName`이다.

```bash
aws cloudformation describe-stacks --stack-name my-shop-canary --region ap-northeast-2 \
  --query "Stacks[0].Outputs[?OutputKey=='DistributionDomainName'].OutputValue" --output text
# → dxxxxxxxxxxxx.cloudfront.net
```

### 7. 두 번째 배포: 카나리

코드를 고치고 다시 배포하면 이번에는 **방문자 5%에게만** 나간다.

```bash
npx kkanari deploy
npx kkanari status
```

```
stable   7adc3a8
canary   dea9baa   5%   단계 1/3
next     25%
```

여기서 할 수 있는 것

| 하고 싶은 것 | 방법 |
|---|---|
| 내 브라우저에서 새 버전 보기 | `https://<주소>/?__canary=canary` (stable은 `=stable`, 해제는 `=off`, 특정 릴리스는 `=<ID>`) |
| 비율 바꾸기 | `npx kkanari set 50` |
| 사내(IP 대역 등)에 먼저 내보내기 | 설정에 `segments`와 `{ segments: ['internal'], pause: '1d' }` 단계 ([대상 지정 배포](docs/operations.md#대상-지정-배포-링-배포)) |
| 모두에게 내보내기 | `npx kkanari promote` |
| 카나리 중단 | `npx kkanari rollback` |
| 전환한 뒤 문제를 발견해 되돌리기 | `npx kkanari revert` |
| 보관 중인 릴리스 보기 | `npx kkanari list` |
| 실제 비율과 설정 점검 | `npx kkanari doctor --live https://<주소>/` |

비율 변경은 15초 안팎부터 반영되기 시작해 1분 안팎에 모든 방문자에게 퍼진다.

명령 대신 화면으로 보고 조작하려면 `npx kkanari ui`를 실행해 터미널에 나온 주소를 연다. 이 컴퓨터(127.0.0.1)에서만 열리고, 주소에 든 일회용 토큰이 있어야 한다.

QA·기획자가 운영 사이트에서 지금 화면이 어느 버전인지 보고 canary·stable을 오가려면 앱 안 패널을 켠다. 빌드 플러그인에 `canary({ panel: true })`를 주고, 사이트를 `?__kkanari_debug=1`로 연다. 일반 방문자에게는 뜨지 않고 800B 정도의 로더만 받는다. 패널은 **내 브라우저 하나만** 바꾼다. 비율·승인·롤백은 `kkanari ui`의 몫이다. 이 기능은 엣지 함수가 최신이어야 한다(Terraform 다시 적용 또는 `kkanari attach`).

> **단계(5% → 25% → 100%)는 저절로 올라가지 않는다.** 누군가 주기적으로 `kkanari tick`을 실행해야 한다. 방법은 둘이다.
> - 배포하고 이어서 지켜보기: `npx kkanari deploy --watch` (1분마다 판단, 승인 단계에서 멈춘다)
> - 만들어진 GitHub Actions 워크플로 `kkanari-tick.yml` (5분마다)
>
> 둘 다 없으면 `set`·`promote`로 직접 올린다. 설정 파일의 `rollout.steps`에서 단계와 대기 시간을 바꾼다.

### 8. 자동 롤백 켜기 (선택)

2단계에서 도구를 골랐다면 `guard`는 이미 채워져 있다. 앱에 릴리스 ID를 넘기는 한 줄만 넣는다. 나중에 켜려면 설정 파일의 `guard`에 도구를 적는다.

| 도구 | 앱에서 | `guard.provider.type` |
|---|---|---|
| CloudWatch 지표 | 릴리스 차원(`Release`)을 붙여 세션·오류 지표를 남긴다 | `cloudwatch` |
| Sentry | `Sentry.init({ dsn, release })` | `sentry` |
| Datadog RUM | `datadogRum.init({ …, version: release })` | `datadog-rum` |
| 그 밖의 도구 (New Relic, 사내 로그 등) | 릴리스별 숫자를 돌려주는 엔드포인트나 모듈을 둔다 | `http`, `custom` |

```ts
import { release } from '@kkanari/runtime'   // 이 빌드의 릴리스 ID
```

canary 오류율이 stable보다 통계적으로 확실히 높으면 `tick`/`watch`가 자동으로 롤백한다. 몇 세션의 우연으로는 롤백하지 않는다. CloudWatch로는 실제 AWS에서 자동 진행과 자동 롤백까지 확인했다. Sentry·Datadog 연동은 아직 실제 계정으로 확인하지 않았다.

도구별 설정 예시와 주의할 점: [docs/metrics.md](docs/metrics.md)

### 9. GitHub Actions로 옮기기 (선택)

1. `init`을 `--github org/repo`와 함께 다시 실행해 IAM 역할이 든 템플릿을 만들고 스택을 갱신한다. 계정에 GitHub OIDC 공급자(`token.actions.githubusercontent.com`)가 있어야 한다.
2. 스택 출력의 `DeployRoleArn`, `ControlRoleArn`을 저장소 변수 `KKANARI_DEPLOY_ROLE`, `KKANARI_CONTROL_ROLE`에 넣는다.
3. 수동 제어 워크플로는 `production` 환경을 쓴다. 저장소 설정에서 이 환경에 승인자를 지정하면 승인·전환·롤백을 누를 수 있는 사람을 제한한다.

(워크플로는 아직 실제 GitHub에서 돌려 보지 않았다)

### 10. 다 쓴 뒤 지우기

```bash
aws cloudformation delete-stack --stack-name my-shop-canary --region ap-northeast-2
```

버킷은 실수로 지우지 않도록 스택을 지워도 **남는다**(버전 관리도 켜져 있다). 콘솔의 S3 화면에서 버킷을 "비우기"(모든 버전 포함)한 뒤 삭제한다.

### Next.js

static export만 된다.

```js
// next.config.js
const { withCanary } = require('@kkanari/next')
module.exports = withCanary({ output: 'export' })
```

`init`은 `package.json`에서 `next`를 감지하면 설정 파일의 `routing`을 `{ mode: 'static' }`, `build.outDir`를 `out`으로 둔다. (Next.js 연동은 단위 테스트만 했고 실제 배포는 아직이다)

## 보안

**kkanari는 서버도, 계정도, 중앙 서비스도 없다.** 내 컴퓨터나 내 CI에서 돌고, 내 AWS 계정에만 접근하고, 내 S3 버킷과 KeyValueStore에만 쓴다. kkanari 쪽으로 보내지는 데이터는 없다.

- **자격증명을 받지도 저장하지도 않는다.** AWS CLI와 같은 방식(AWS SDK 기본 방식)으로 읽고, 파일에 쓰거나 화면에 찍거나 AWS 밖으로 보내지 않는다. 그 자격증명이 원래 할 수 있는 일보다 더 할 수 있는 것은 없다.
- **설정 파일에 비밀을 적을 수 없다.** `token`, `secret` 같은 항목은 검증에서 거부한다. 토큰은 환경변수 이름만 적는다.
- **밖으로 나가는 요청은 정해져 있다.** 내 AWS 계정, 설정에서 켠 Sentry·Slack·webhook, `doctor --live`가 확인하는 내 사이트뿐이다. 사용 통계(텔레메트리)는 없다.
- **권한이 좁다.** 처음 인프라를 만들 때만 넓은 권한이 필요하다. 이후 배포 역할은 릴리스를 올리고 KVS 값만 바꾸며, 승인·롤백용 제어 역할은 릴리스 폴더에 아예 쓸 수 없다. GitHub Actions는 OIDC 단기 자격증명을 쓰므로 저장소에 액세스 키를 넣지 않는다.
- **방문자에게 내부 파일이 나가지 않는다.** 진행 상태와 배포 기록은 엣지 함수와 버킷 정책이 이중으로 막는다(함수를 뗀 상태에서도 막히는 것을 실측했다). 옛 릴리스를 주소로 직접 여는 것과 경로 조작도 막는다.
- **방문자 쿠키에 IP가 그대로 들어가지 않는다.** 설치마다 다른 비밀값과 함께 해시한 값이고 `HttpOnly`다.

주의할 점: `init`이 만든 `kkanari-stack.json`과 Terraform 상태 파일에는 엣지 함수의 비밀값이 들어 있어 공개 저장소에 올리지 않는다. 외부 보안 감사는 받지 않았다.

자세한 내용: [docs/security.md](docs/security.md)

## 패키지

| 패키지 | 내용 |
|---|---|
| `@kkanari/cli` | `kkanari` 명령, `defineConfig` |
| `@kkanari/edge` | 엣지 판단 로직(순수 함수)과 CloudFront Function 소스 |
| `@kkanari/vite` | Vite 플러그인 |
| `@kkanari/next` | `next.config` 헬퍼 (static export 전용) |
| `@kkanari/runtime` | 앱에서 읽는 릴리스 ID·채널과 앱 안 패널(`/panel`). 의존성 0 |
| `infra/terraform` | Terraform 모듈: KVS, 함수 2개, IAM |

## 문서

| 문서 | 내용 |
|---|---|
| [docs/design.md](docs/design.md) | 현재 설계. 요청 처리, 데이터, 명령, 자동 진행, 코드 구조 |
| [docs/design-changes.md](docs/design-changes.md) | 원본 설계에서 고친 것과 더한 것, 그 이유 |
| [docs/adoption.md](docs/adoption.md) | 운영 중인 환경에 무중단으로 붙이는 절차 |
| [docs/operations.md](docs/operations.md) | 상황별 명령, 권한, 자동 롤백, 장애 대응 |
| [docs/poc-checklist.md](docs/poc-checklist.md) | 실제 AWS 실측 결과와 남은 확인 항목 |
| [docs/metrics.md](docs/metrics.md) | 자동 롤백용 지표 연결: CloudWatch, Sentry, Datadog, HTTP, 직접 짠 코드 |
| [docs/security.md](docs/security.md) | 자격증명, 밖으로 나가는 요청, 저장하는 것, 권한, 방문자 쪽 보안 |
| [docs/roadmap.md](docs/roadmap.md) | 앞으로 할 일 |
| [docs/archive/design-v1.md](docs/archive/design-v1.md) | 원본 설계 문서. 배경, 레퍼런스, 차별점, 테스트 케이스 목록 |
| [infra/terraform/README.md](infra/terraform/README.md) | Terraform 모듈 |

## 개발

```bash
pnpm install
pnpm test          # 전체 빌드 후 테스트
pnpm typecheck
node packages/cli/dist/bin.js --help
```

- Node 20 이상, pnpm.
- `packages/edge/src/route.ts`는 컴파일된 뒤 **그대로** CloudFront Function에 들어간다. 그래서 문법을 보수적으로 쓴다(구조 분해, 전개 연산자, 옵셔널 체이닝, `for…of`, 클래스, 함수 인자 자리의 `await` 금지). 테스트가 빌드 결과를 검사한다.
- `@kkanari/edge`를 빌드하면 `infra/terraform/functions/`도 갱신된다. 함께 커밋한다.

## 라이선스

[MIT](LICENSE)
