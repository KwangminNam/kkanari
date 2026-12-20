# kkanari

[English](README.md) · **한국어**

> ⚠️ **아직 개발 중이다.** 정식 출시 전이고 **npm에 올라가 있지 않다.** 명령, 패키지 이름, 설정 항목이 바뀔 수 있다. 아직 운영 환경에 쓰지 않는다.

정적 프론트엔드를 AWS에 카나리 배포하는 도구. 새 빌드를 방문자 5%에게 먼저 내보내고, 오류율을 보고, 전체로 넓히거나 되돌린다. 몇 초 안에 반영되고 재빌드도 캐시 무효화도 없다.

S3, CloudFront, CloudFront Functions, CloudFront KeyValueStore만 쓴다. 띄워 둘 서버나 컨테이너가 없다.

```bash
kkanari deploy            # 빌드 → 업로드 → 5%에 먼저
kkanari set 25            # 비율 변경. 15초 안팎에 반영, 재빌드 없음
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

- 배포·비율 변경·전환·롤백·되돌리기가 약 12~15초 안에 방문자에게 반영된다
- 50% 카나리를 방문자 400명으로 재니 47.3%. 방문자마다 캐시가 갈리지 않았다
- 10% → 30% → stable 자동 진행. 사람 개입 없음
- 오류율 5% 릴리스를 첫 판단에서 자동 롤백
- 배포·롤백·전환을 10번 넘게 한 뒤에도 **Terraform 드리프트 0**
- 빠른 시작용 CloudFormation 템플릿이 배포되고 트래픽을 받는다

로컬 테스트를 모두 통과한 상태에서 실제 AWS가 결함 5개를 찾아냈고 모두 고쳤다. 그중 하나는 CloudFront 자바스크립트 런타임이 받지 않는 `await` 위치 때문에 모든 요청이 503이 나는 결함이었다. 자세한 내용: [docs/poc-checklist.md](docs/poc-checklist.md)

**아직 확인하지 않은 것**: Sentry 지표 공급자, GitHub Actions 워크플로, 실제 브라우저(뒤로 가기 캐시, 모바일 Safari), 순수 Vite·Next.js static export 밖의 프레임워크

로컬 테스트 292개 통과.

## 빠른 시작 (새 프로젝트)

> 아직 npm에 없다. 써 보려면 이 레포를 받아 소스에서 CLI를 실행한다 ([개발](#개발) 참고).

```bash
# 1. 설정 파일, GitHub Actions 워크플로, CloudFormation 템플릿을 만든다
kkanari init --app shop --with-distribution --github my-org/shop

# 2. 인프라를 만든다
aws cloudformation deploy --template-file kkanari-stack.json \
  --stack-name shop-canary --capabilities CAPABILITY_NAMED_IAM

# 3. 만들어진 리소스를 설정 파일에 채운다
kkanari link --stack shop-canary
```

앱에는 빌드 플러그인을 넣는다.

```ts
// vite.config.ts
import { canary } from '@kkanari/vite'
export default defineConfig({ plugins: [react(), canary()] })
```

```ts
// 오류 수집 도구에 릴리스 ID를 넘긴다 (자동 롤백에 필요)
import { release } from '@kkanari/runtime'
Sentry.init({ dsn: '…', release })
```

Next.js는 static export만 된다.

```js
// next.config.js
const { withCanary } = require('@kkanari/next')
module.exports = withCanary({ output: 'export' })
```

배포한다. 첫 배포는 비교할 stable이 없어 바로 stable이 된다.

```bash
kkanari deploy
kkanari status
```

이미 S3 + CloudFront로 운영 중이면 [docs/adoption.md](docs/adoption.md)를 따라 무중단으로 붙인다.

## 패키지

| 패키지 | 내용 |
|---|---|
| `@kkanari/cli` | `kkanari` 명령, `defineConfig` |
| `@kkanari/edge` | 엣지 판단 로직(순수 함수)과 CloudFront Function 소스 |
| `@kkanari/vite` | Vite 플러그인 |
| `@kkanari/next` | `next.config` 헬퍼 (static export 전용) |
| `@kkanari/runtime` | 앱에서 읽는 릴리스 ID. 의존성 0 |
| `infra/terraform` | Terraform 모듈: KVS, 함수 2개, IAM |

## 문서

| 문서 | 내용 |
|---|---|
| [docs/design.md](docs/design.md) | 현재 설계. 요청 처리, 데이터, 명령, 자동 진행, 코드 구조 |
| [docs/design-changes.md](docs/design-changes.md) | 원본 설계에서 고친 것과 더한 것, 그 이유 |
| [docs/adoption.md](docs/adoption.md) | 운영 중인 환경에 무중단으로 붙이는 절차 |
| [docs/operations.md](docs/operations.md) | 상황별 명령, 권한, 자동 롤백, 장애 대응 |
| [docs/poc-checklist.md](docs/poc-checklist.md) | 실제 AWS 실측 결과와 남은 확인 항목 |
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

아직 정하지 않았다.
