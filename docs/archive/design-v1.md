# fe-canary 설계 문서

> 정적 프론트엔드(React, Next.js static export)를 AWS에 **점진 배포(카나리)** 하는 설치형 도구
>
> - 상태: 초안 (구현 전)
> - 작성일: 2026-12-15
> - 도구 이름 `fe-canary`, 패키지 이름 `@fe-canary/*`, 명령 `canary`는 모두 **가칭**이다.

이 문서의 코드는 인터페이스를 정하기 위한 것이고 아직 실행해 검증하지 않았다. 검증이 필요한 항목은 [10. 미확인 사항과 PoC 체크리스트](#10-미확인-사항과-poc-체크리스트)에 모았다.

---

## 목차

1. [요약](#1-요약)
2. [배경과 문제](#2-배경과-문제)
3. [목표와 비목표](#3-목표와-비목표)
4. [레퍼런스](#4-레퍼런스)
5. [차별점](#5-차별점)
6. [아키텍처](#6-아키텍처)
7. [핵심 설계 결정](#7-핵심-설계-결정)
8. [인터페이스](#8-인터페이스)
9. [사용 시나리오](#9-사용-시나리오)
10. [미확인 사항과 PoC 체크리스트](#10-미확인-사항과-poc-체크리스트)
11. [테스트 계획](#11-테스트-계획)
12. [로드맵](#12-로드맵)
13. [용어](#13-용어)

---

## 1. 요약

프론트엔드 배포는 보통 "모든 사용자에게 한 번에" 나간다. 백엔드는 쿠버네티스와 Argo Rollouts로 카나리 배포를 하지만, S3 + CloudFront에 올리는 정적 프론트엔드에는 같은 일을 해 주는 설치형 도구가 없다. 필요한 회사는 직접 만들어 쓰고(토스페이먼츠, ZOZO), 나머지는 Vercel로 옮긴다.

`fe-canary`는 이 빈자리를 채운다.

- 앱 개발자는 **플러그인 한 줄, 설정 파일 하나**만 추가한다.
- 배포는 `canary deploy` 한 번이고, 비율 변경·100% 전환·롤백은 **재빌드 없이 몇 초 안에** 반영된다.
- 인프라는 사용자의 AWS 계정에 만든다. S3, CloudFront, CloudFront Function, CloudFront KeyValueStore만 쓰고 서버나 컨테이너는 없다.

핵심 아이디어는 세 가지다.

1. 빌드 결과를 **버전마다 다른 폴더**(`releases/<id>/`)에 올린다.
2. CloudFront Function이 **캐시 조회 전에** 요청 주소를 버전 폴더로 바꾼다.
3. "어느 버전에 몇 %"는 코드가 아니라 **KeyValueStore**에 둔다.

---

## 2. 배경과 문제

### 2.1 한 번에 나가는 배포의 위험

- 테스트 환경과 실사용 환경은 다르다. 특정 브라우저, 특정 데이터에서만 나는 오류는 배포 후에야 보인다.
- 전체 배포에서는 오류가 **모든 사용자**에게 간다. 5%에만 먼저 내보내면 피해가 20분의 1이다.
- 롤백이 "다시 빌드해서 다시 배포"이면 수 분이 걸린다.

### 2.2 프론트엔드 카나리가 어려운 이유

| 어려움 | 설명 |
|---|---|
| 버전 선택 시점 | "v1을 줄까 v2를 줄까"는 앱 코드가 실행되기 **전에** 정해야 한다. 앱 안에 설치하는 라이브러리만으로는 불가능하다. |
| CDN 캐시 | CDN은 "URL 하나 = 응답 하나"다. 같은 URL에 사람마다 다른 버전을 주면 캐시가 깨지거나 비율이 무너진다. (토스페이먼츠 1차안의 실패 원인) |
| 버전 섞임 | HTML은 새 버전, JS는 옛 버전을 받으면 `ChunkLoadError`가 난다. |
| 사용자 고정 | 새로고침할 때마다 버전이 바뀌면 안 된다. |
| 판단 지표 | 백엔드는 HTTP 5xx로 판단하지만 프론트엔드 오류는 브라우저 안에서 난다. 버전별 오류율을 따로 모아야 한다. |

### 2.3 피처 플래그와의 관계

Hackle 같은 피처 플래그는 **코드 안의 분기**를 켜고 끈다. 카나리는 **빌드 전체**를 나눈다. 둘은 대체 관계가 아니다.

| | 피처 플래그 | 카나리 배포 (이 도구) |
|---|---|---|
| 나누는 단위 | 기능 하나 | 빌드 전체 |
| 코드 수정 | 기능마다 `if` 분기 필요 | 필요 없음 |
| 잡아내는 문제 | 그 기능의 문제 | 의존성 업그레이드, 번들 설정, 리팩터링 등 **분기로 감쌀 수 없는 변경** |

---

## 3. 목표와 비목표

### 목표

- **G1.** 정적 프론트엔드를 버전 단위로 0~100% 비율 배포한다. 1% 단위로 조절한다.
- **G2.** 비율 변경, 100% 전환, 롤백이 재빌드·재업로드 없이 **10초 안에** 반영된다. (KVS 반영 시간에 의존, PoC에서 측정)
- **G3.** 한 사용자는 한 버전을 계속 본다.
- **G4.** CDN 캐시 적중률을 유지한다. 배포할 때 캐시 무효화가 필요 없다.
- **G5.** 앱 코드 변경은 5줄 이내다.
- **G6.** 일상 배포에 필요한 AWS 권한은 "버킷 쓰기 + KVS 수정"뿐이다.
- **G7.** 엣지 함수가 실패하면 항상 stable 버전으로 간다.
- **G8.** 이미 운영 중인 S3 + CloudFront 환경에 **무중단으로** 붙일 수 있다. 인프라는 사용자의 IaC(Terraform, CDK)가 소유하고, 도구는 KVS 값과 S3 객체만 바꾼다. ([8.13](#813-기존-환경-도입과-iac-연동-주-경로))

### 비목표

- **N1.** SSR이 있는 Next.js(App Router 서버, Server Actions, ISR). 서버도 버전별로 떠 있어야 하고, 열린 탭의 요청이 다른 버전 서버로 가는 문제를 풀어야 해서 범위가 다르다. → Vercel Rolling Releases나 피처 플래그를 쓴다. ([5.4](#54-nextjs-ssr의-한계))
- **N2.** AWS 외 클라우드. 엣지 함수와 KVS를 추상화해 두되 1차 구현은 AWS만 한다.
- **N3.** 고정 주소로 불러가는 JS 파일(SDK, 위젯)은 **1차 범위 밖**이다. 구조상으로는 가능하다(엔트리 파일을 HTML처럼 다루면 URI 변경이 그대로 통한다). 다만 제3자 쿠키 차단으로 쿠키 고정이 안 되고, 엔트리 파일의 브라우저 캐시 시간과 롤백 속도를 맞바꿔야 하고, 가맹점 단위 분배가 필요해서 별도 모드(`routing.mode: 'files'`)로 M4 이후에 다룬다. npm에 번들돼 배포되는 SDK는 대상이 아니다.
- **N4.** A/B 테스트 분석. 실험 통계는 다루지 않는다.
- **N5.** 호스팅 서비스(SaaS). 사용자의 AWS 계정에 설치하는 도구다.
- **N6.** 백엔드 API 호환성. v1, v2 프론트가 같은 API를 쓰므로 백엔드는 둘 다 지원해야 한다(expand → contract). 도구가 해결하지 못한다.

---

## 4. 레퍼런스

링크 중 AWS 공식 문서와 Argo Rollouts 문서는 기억에 의존해 적었고 이번에 다시 열어 확인하지 않았다. 나머지는 직접 읽었다.

### 4.1 직접 구현한 사례

#### R1. 토스페이먼츠 — 결제 SDK에 카나리 배포 적용하기 (2024-03)

- 링크: https://toss.tech/article/engineering-note-9
- 대상: 가맹점이 고정 주소로 불러가는 결제 JS SDK
- 구성: S3 + CloudFront + CloudFront Function + Lambda@Edge + 비율 API
- 방식
  1. viewer-request 함수가 JA3(TLS 지문)를 0~9 숫자(`X-Toss-Cohort`)로 바꾼다.
  2. 이 헤더를 **캐시 키**에 넣어 캐시를 10칸으로 나눈다.
  3. 캐시 MISS일 때 Lambda@Edge가 외부 API에서 비율을 읽어 stable/canary 파일을 고른다.
  4. cohort를 쿠키에 저장해 같은 사용자에게 같은 버전을 준다.
- 배운 점
  - 요청마다 난수로 나누면 캐시를 켰을 때 비율이 무너진다(10분 단위로 한쪽만 100%). 캐시를 끄면 비용과 지연이 커진다.
  - 사용자 구분값을 **단순한 값으로 줄여** 캐시 키로 써야 적중률이 유지된다.
  - 쿠키는 보조 수단이다. 없어도 동작해야 한다.
- 한계(글에 없는 부분, 필자 해석)
  - 비율 단위가 10%다.
  - Lambda@Edge는 캐시 MISS일 때만 실행되므로 비율 변경이 캐시 TTL만큼 늦을 수 있다.
  - 롤백 판단 지표가 글에 없다.

#### R2. ZOZO — CloudFront Functions × KeyValueStore로 구현한 카나리 릴리스 (2026-08)

- 링크: https://techblog.zozo.com/entry/cloudfront-functions-kvs-canary-release
- 대상: 웹페이지가 불러가는 JS·CSS 정적 콘텐츠
- 구성: S3 버킷 2개(slot1, slot2) + CloudFront + CloudFront Function + KVS + GitHub Actions + CloudFormation
- 방식
  1. KVS에 `active_origin`(slot1|slot2)과 `canary_weight`(0~100)를 둔다.
  2. viewer-request 함수가 클라이언트 **IP 해시** `% 100 < canary_weight`이면 반대쪽 슬롯으로 보낸다(`cf.selectRequestOriginById`).
  3. `x-canary-slot` 헤더를 캐시 키에 넣어 슬롯별로 캐시를 나눈다.
  4. 배포: 카나리 슬롯에 업로드 → 캐시 무효화 → weight 10 → GitHub Environment 승인 → `active_origin` 교체 + weight 0. 거절하면 weight 0.
- 배운 점
  - KVS 값만 바꾸므로 릴리스 때 인프라 변경이 없다. IaC 드리프트도 없다.
  - KVS 수정은 ETag(`--if-match`)로 동시 수정을 막는다.
  - 함수 오류 시 고정 슬롯으로 보내는 `catch`를 둔다.
  - CloudFront Continuous Deployment는 IaC와 맞지 않아 쓰지 않았다.
- 한계
  - 슬롯이 2개라 되돌릴 수 있는 버전이 직전 1개다.
  - 같은 주소에 덮어쓰므로 배포마다 캐시 무효화가 필요하다.
  - 단계가 10% → 승인 → 100%뿐이다.
  - IP 해시는 NAT 뒤 사용자를 한 묶음으로 만들고, 모바일은 IP가 바뀌면 버전이 바뀐다.
  - 판단 지표가 글에 없다.

### 4.2 플랫폼 내장 기능

#### R3. Vercel Rolling Releases

- 링크: https://vercel.com/docs/rolling-releases , https://vercel.com/changelog/rolling-releases-are-now-generally-available
- 새 배포를 일부 사용자에게 먼저 보내고 단계별로 올린다. CLI와 REST API로 조작하고 단계는 프로젝트별로 설정한다. SSR도 된다.
- 한계: Vercel에 배포해야 쓴다. Pro·Enterprise 플랜만 되고 Pro는 프로젝트 1개다.

#### R4. Amazon CloudFront Continuous Deployment

- 링크: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/continuous-deployment.html
- 스테이징 배포에 트래픽 일부(최대 15%) 또는 특정 헤더 요청을 보낸다.
- 한계: 본래 목적이 "배포 **설정** 변경 검증"이다. 15% 상한이 있고, 단계 진행·자동 롤백이 없고, IaC와 어긋난다(R2가 지적).

#### R5. Netlify Split Testing

- 링크: https://docs.netlify.com/site-deploys/split-testing/
- 브랜치별로 트래픽을 나눈다. 카나리의 단계 진행 흐름은 없다. (이번에 Netlify 문서를 직접 확인하지 못했다.)

### 4.3 개념의 원형 (백엔드)

#### R6. Argo Rollouts / Flagger

- 링크: https://argoproj.github.io/argo-rollouts/features/canary/
- 쿠버네티스에서 `steps`(setWeight, pause)와 `analysis`(지표로 자동 판정)로 카나리를 진행한다.
- 이 도구의 `rollout.steps`와 `guard`는 이 모델을 프론트엔드로 옮긴 것이다. 컨트롤러가 상주하는 대신 스케줄러(`canary tick`)가 주기적으로 깨어난다.

### 4.4 기반 기술 문서

| | 링크 |
|---|---|
| R7. CloudFront Functions | https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-functions.html |
| R8. CloudFront KeyValueStore | https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/kvs-with-functions.html |
| R9. CloudFront Functions 오리진 선택 헬퍼 | https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/helper-functions-origin-modification.html |
| R10. OpenNext (Next.js on AWS, 카나리 내장 없음) | https://opennext.js.org/aws |
| R11. Precision Canary Deployments for Static Content | https://dev.to/aws-builders/precision-canary-deployments-for-static-content-navigating-high-stakes-tech-migrations-1nim |

---

## 5. 차별점

### 5.1 비교표

| | R1 토스페이먼츠 | R2 ZOZO | R3 Vercel | R4 CF Continuous Deployment | **fe-canary** |
|---|---|---|---|---|---|
| 형태 | 사내 구현 | 사내 구현 | 플랫폼 기능 | AWS 기능 | **설치형 도구** |
| 공개 여부 | 글만 | 글만 | 유료 플랜 | AWS 사용자 | **오픈소스 목표** |
| 대상 | 고정 주소 JS | 고정 주소 JS·CSS | Vercel 앱 전체 | 배포 설정 | **HTML이 진입점인 정적 앱** |
| 버전 보관 | 파일 2종 | 버킷 2개 | Vercel 배포 | 배포 2개 | **버전마다 폴더, N개** |
| 버전 나누기 | 캐시 키 + Lambda@Edge | 오리진 교체 | 내부 | 내부 | **캐시 전 URI 변경** |
| 캐시 분리 | cohort 헤더 10칸 | slot 헤더 2칸 | 내부 | — | **경로가 달라 저절로 분리** |
| 배포 시 캐시 무효화 | — | 필요 | 불필요 | — | **불필요** |
| 비율 단위 | 10% | 1% | 설정 가능 | 최대 15% | **1%** |
| 반영 속도 | 캐시 TTL 영향 | 수 초 | 빠름 | 설정 배포 시간 | **수 초 (KVS)** |
| 사용자 고정 | JA3 + 쿠키 | IP 해시 | 내부 | 헤더/쿠키 | **쿠키 → IP 해시 순** |
| 되돌릴 수 있는 버전 | 직전 | 직전 1개 | 여러 개 | 직전 | **보관 중인 모든 버전** |
| 단계 자동 진행 | 글에 없음 | 없음 (10% → 승인) | 있음 | 없음 | **`rollout.steps`** |
| 지표 기반 자동 롤백 | 글에 없음 | 없음 | 일부 | 없음 | **`guard` (Sentry 등)** |
| 버전 섞임 방지 | — | IP 고정에 의존 | Skew Protection | — | **HTML이 자기 버전 경로만 참조** |
| 도입 작업 | 직접 구현 | 직접 구현 | 플랫폼 이전 | 콘솔 설정 | **`init` + 플러그인 1줄** |

### 5.2 차별점 다섯 가지

**D1. 패키징.** R1과 R2는 "이렇게 만들었다"는 글이다. 따라 하려면 엣지 함수, 캐시 정책, 파이프라인을 직접 짜야 한다. fe-canary는 `init → deploy → set → promote → rollback` 명령과 설정 파일로 끝난다. 구조 자체는 새롭지 않고, **가져다 쓸 수 있는 형태**가 새롭다.

**D2. 캐시 전 URI 변경.** R1과 R2는 파일 주소가 고정이라 "같은 URL, 다른 응답"을 캐시 키로 풀었다. fe-canary는 HTML이 진입점인 앱만 다루므로 주소 자체를 버전 폴더로 바꾼다. 그 결과

- 캐시 정책을 건드리지 않는다. 버전이 몇 개든 캐시 칸이 따로 늘지 않는다.
- 배포할 때 캐시 무효화가 없다. 새 버전은 새 경로다.
- 버전이 섞이지 않는다. 새 HTML은 새 경로의 JS만 가리킨다.

**D3. 여러 버전 보관.** 슬롯 2개(R2)나 파일 2종(R1)과 달리 버전 폴더가 남아 있는 한 어느 버전으로든 `promote <id>`로 즉시 돌아간다.

**D4. 진행과 판단의 자동화.** R1과 R2 모두 "언제 올리고 무엇을 보고 되돌리는가"는 사람 몫이다. fe-canary는 Argo Rollouts(R6)의 `steps`와 `analysis`를 가져와 설정으로 정의한다. 런타임 패키지가 오류에 `release` 태그를 붙여 버전별 비교가 되게 한다.

**D5. 플랫폼 독립.** Vercel(R3)로 옮기지 않고 기존 AWS 계정, 기존 도메인, 기존 CI에서 쓴다. 일상 배포 권한은 버킷 쓰기와 KVS 수정뿐이다.

### 5.3 우리가 못 하는 것

| | 더 나은 선택 |
|---|---|
| SSR Next.js | Vercel Rolling Releases, 피처 플래그 ([5.4](#54-nextjs-ssr의-한계)) |
| 고정 주소 SDK·위젯 (1차 범위 밖) | 당장은 토스페이먼츠·ZOZO 방식, 이후 `files` 모드 |
| AWS를 안 쓰는 팀 | 각 플랫폼 기능. Vercel 정적 앱은 이후 어댑터로 지원 ([5.5](#55-지원-범위와-인프라-제약)) |
| 운영 부담 없는 완전 관리형 | Vercel |

### 5.4 Next.js SSR의 한계

정적 export는 React SPA와 같아서 문제가 없다. 서버가 있는 Next.js는 아래 이유로 범위 밖이다. (Server Actions 오류 문구, `deploymentId`의 정확한 동작, OpenNext 캐시 저장 위치는 기억에 의존했다. SSR을 검토할 때 공식 문서로 확인한다.)

| 문제 | 내용 |
|---|---|
| 서버 두 벌 | 파일 폴더가 아니라 실행 중인 서버가 버전마다 필요하다. OpenNext라면 서버 함수, 이미지 최적화 함수, ISR 큐까지 스택 전체가 두 벌이다. 엣지는 "어느 폴더"가 아니라 "어느 서버"를 골라야 한다 |
| **버전 섞임 (가장 큼)** | 페이지를 연 뒤에도 RSC 페이로드, Server Actions, prefetch, `_next/data` 요청이 서버로 간다. 롤백 후 열린 탭이 v2의 Server Action ID로 v1 서버에 요청하면 액션을 찾지 못해 실패한다. 정적 앱은 열린 탭이 옛 폴더의 파일을 받으면 끝이지만(E-01), SSR은 사라진 서버 버전과 대화하려 한다 |
| 공유 캐시 | ISR과 데이터 캐시가 서버 밖 저장소에 있어 두 버전이 서로의 캐시를 꺼낸다. 버전별로 나누면 `revalidateTag`를 양쪽에 해야 한다 |
| 사용자 고정 범위 | HTML뿐 아니라 API, RSC, 액션, `/_next/image` 요청까지 모두 같은 버전으로 가야 한다 |
| 기타 | Next.js 미들웨어와 카나리 판단의 실행 순서, Server Actions 암호화 키 공유 |

Vercel은 버전 섞임을 Skew Protection으로 푼다. Next.js의 `deploymentId` 설정으로 요청에 배포 ID를 실을 수는 있지만, 그 값으로 맞는 서버에 보내는 라우팅은 직접 만들어야 한다.

| 선택지 | 적합한 경우 |
|---|---|
| static export로 전환 | 서버 기능을 안 쓰거나 줄일 수 있을 때. 이 도구를 그대로 쓴다 |
| Vercel Rolling Releases | Vercel에서 SSR이 필요할 때. 가장 현실적이다 |
| 피처 플래그 | 위험한 변경만 감싸고 배포는 한 번에 한다 |
| AWS에서 직접 구현 | 스택 두 벌 + 버전 라우팅 + 캐시 분리 + 버전 섞임 처리. 별도 제품 규모다 |

### 5.5 지원 범위와 인프라 제약

#### 성립 조건

1. HTML이 CloudFront를 지나간다.
2. 그 CloudFront 배포에 엣지 함수를 붙일 수 있다.
3. CloudFront 앞에서 다른 무언가가 HTML을 캐시하지 않는다.

Vite·CRA로 만든 일반적인 React SPA를 S3 + CloudFront로 배포하는 구성이 주 대상이며 대부분 이 조건을 만족한다.

#### 배포 플랫폼별

| 배포 방식 | 지원 | 이유 |
|---|---|---|
| 직접 만든 S3 + CloudFront (콘솔, Terraform, CDK, CloudFormation) | ⭕ 1차 | 주 대상 ([8.13](#813-기존-환경-도입과-iac-연동-주-경로)) |
| SST `StaticSite` | △ 이후 어댑터 | 내 계정의 S3 + CloudFront지만 SST가 배포와 업로드를 모두 소유한다. SST 설정(`transform`) 안에서 함수를 연결하고, 업로드를 SST에서 떼어 내야 한다. SST 자체 엣지 함수와 자리가 겹치는지, SST 버전 변경에 깨지지 않는지 확인이 필요하다 |
| SST `Nextjs` (OpenNext) | ✕ | SSR ([5.4](#54-nextjs-ssr의-한계)) |
| Vercel (정적 앱) | △ 이후 어댑터 | Routing Middleware = 엣지 함수, Edge Config = KVS, 배포별 고유 URL = 릴리스 폴더로 같은 구조가 된다. Vercel KB에도 미들웨어·쿠키 방식의 카나리 가이드가 있다. 다만 다른 배포로 rewrite할 때의 버전 섞임, Deployment Protection 통과, 미들웨어 과금을 풀어야 한다. Vercel Rolling Releases라는 유료 대안이 이미 있어 우선순위는 AWS 다음이다 |
| Vercel (SSR) | ✕ | Rolling Releases를 쓴다 |
| AWS Amplify Hosting | ✕ | 내부 CloudFront에 사용자가 함수를 붙일 수 없다 (확인 필요) |
| Netlify, Cloudflare Pages | ✕ 1차 | CloudFront가 없다. Cloudflare는 Workers + KV 어댑터로 이후 검토 |
| nginx, 쿠버네티스에서 서빙 | ✕ | 엣지 함수가 없다. Argo Rollouts 등 서버 쪽 카나리 |
| 백엔드가 HTML을 렌더링 (템플릿, BFF) | ✕ | HTML이 CloudFront의 S3 경로를 지나지 않는다 |
| 앱 안에 번들이 들어간 웹뷰 | ✕ | 사용자가 CDN에서 받지 않는다 |

엣지 판단 로직(`route`, `bucketOf`)을 CloudFront와 분리된 순수 함수로 두는 이유가 이 어댑터들이다. 어댑터는 플랫폼 이벤트를 번역하는 접착 코드만 쓴다.

#### 기존 인프라 제약

| 상황 | 문제 | 우회 | 심각도 |
|---|---|---|---|
| CloudFront 앞에 다른 CDN (Akamai, Cloudflare 프록시) | 바깥 CDN이 `/products`를 URL 기준으로 캐시해 첫 응답의 버전이 모두에게 나간다 (R1 1차안의 실패와 같다) | 바깥 CDN에서 HTML 캐시 끄기 | **높음, 조용히 틀림** |
| viewer-request에 Lambda@Edge가 이미 있음 | 같은 이벤트에 CloudFront Function과 함께 붙일 수 없다 (확인 필요) | 로직을 Lambda@Edge로 옮기면 KVS를 못 써 구조가 바뀐다. 1차 미지원 | 높음 |
| viewer-request에 CloudFront Function이 이미 있음 | 한 이벤트에 함수 하나 | 코드 합치기 ([8.13](#813-기존-환경-도입과-iac-연동-주-경로)) | 중간 |
| 합친 함수가 코드 크기 한도 초과 | CloudFront Function 코드 한도가 작다 (약 10KB로 기억, 확인 필요) | 기존 로직 정리 | 중간 |
| 배포 하나를 여러 앱이 경로로 나눠 씀 | 기본 동작 하나만 쓴다는 가정이 깨진다 | 앱별 동작마다 연결, 릴리스 경로도 앱별로 | 중간, 설계 보완 필요 |
| 마이크로 프론트엔드 / Module Federation | 리모트 엔트리를 고정 주소로 불러 버전 조합이 꼬인다 | 리모트별 `files` 모드. 조합 문제는 남는다 | 높음 |
| 서비스 워커 | HTML 캐시로 엣지 판단을 우회한다 | HTML 캐시 제외. 1차 미지원 | 중간 |
| 조직 정책 (SCP, 변경 관리, 중앙 플랫폼 팀) | 함수 생성·배포 수정 권한이 없다 | 플랫폼 팀이 모듈을 표준으로 채택 | 조직마다 다름 |
| 트래픽이 아주 적음 | 표본이 안 모여 자동 롤백이 사실상 동작하지 않는다 | 수동 운영 | 품질 저하 |
| 오류 수집 도구 없음 | 버전별 비교 불가 | 비율 조정과 수동 롤백만 사용 | 품질 저하 |
| 사내망 서비스 (IP 공유, 쿠키 차단) | IP 대체 구간에서 전원이 한 묶음 | — | 품질 저하 |
| 백엔드 API 비호환 | 새 프론트가 아직 없는 API를 부른다 | expand → contract | 도구 밖 (N6) |

#### 일반적인 React SPA에서도 자주 걸리는 것

| 설정 | 문제 | 조치 |
|---|---|---|
| 오류 응답 403/404 → `/index.html` | 루트의 옛 HTML이 나가 버전이 섞인다 | 전환 후 제거 |
| **기존 CI의 `aws s3 sync dist s3://<버킷> --delete`** | 이관 중 옛 파이프라인이 한 번만 돌아도 `releases/`가 통째로 지워져 사이트가 죽는다 | 이관 0단계에서 `--exclude "releases/*" --exclude "_canary/*"` 추가 또는 파이프라인 중지. `doctor`가 CI 파일에서 이 패턴을 찾는다 |
| www → 루트 리다이렉트 함수 | viewer-request 자리가 차 있다 | 코드 합치기 |
| CRA 서비스 워커 | HTML 캐시 | `unregister()`인지 확인 |
| Amplify Hosting으로 배포 중 | 대상이 아니다 | 배포 방식 먼저 확인 |

#### 조용히 틀리는 경우와 실측 점검

도입 때 막히는 제약은 드러나지만, 아래는 명령이 성공하고 `status`도 정상인데 실제 동작이 틀린다.

- 바깥 CDN 캐시: 설정은 25%인데 한쪽 버전만 100% 나간다.
- IaC가 함수 연결을 지움: apply 후 모두가 루트의 옛 파일을 받는다.
- 캐시 키에 쿠키 포함: 동작은 맞지만 캐시 적중률이 무너진다.

그래서 `doctor`는 설정 검사에 더해 **실제 요청으로 확인**한다(`doctor --live`).

- 서로 다른 방문자 ID 200개로 요청해 `x-canary-channel` 비율이 설정과 맞는지 (W-05와 같은 코드)
- 응답의 `Via`, `X-Cache`, `Server` 헤더에서 다른 CDN 흔적
- `x-canary-proto` 헤더로 함수가 실제로 연결돼 있는지
- 같은 HTML을 두 번 요청해 두 번째가 캐시 적중인지

1차 목표에는 이 표의 경우를 **도입 전에 정확히 거절하는 것**까지 포함한다.

---

## 6. 아키텍처

다이어그램(인터랙티브): https://claude.ai/artifact/GvHj8SGu81gRCw5xavskLB

### 6.1 구성 요소

```
                         ┌───────────────── AWS ─────────────────┐
                         │        KeyValueStore                  │
                         │   stable / canary / weight / salt     │
                         │        │ 매 요청 읽기      ▲ 값 변경    │
                         │        ▼                  │           │
사용자 브라우저 ─ 요청 ──▶│ CloudFront Function ─▶ 캐시 ─▶ S3     │◀─ 업로드 ─ canary CLI
 (쿠키 __cv)             │ (버전 선택, URI 변경)        releases/  │           (개발자, CI)
       │                 └───────────────────────────────────────┘
       └─ 오류 + release 태그 ─▶ Sentry 등 ─▶ canary tick (자동 진행·롤백 판단)
```

| 요소 | 역할 | 만드는 주체 |
|---|---|---|
| S3 버킷 | `releases/<id>/`에 빌드 결과 보관, `_canary/state.json`에 진행 상태 | `canary init` |
| KeyValueStore | 현재 stable, canary, 비율 | `canary init`, 값은 CLI가 수정 |
| CloudFront Function (viewer-request) | 버전 선택, URI 변경 | `canary init` |
| CloudFront Function (viewer-response) | 방문자 쿠키 저장 | `canary init` |
| CloudFront 배포 | 캐시와 전달 | `canary init` 또는 기존 배포에 연결 |
| CLI | 빌드, 업로드, KVS 수정 | 패키지 |
| 스케줄러 | 5분마다 `canary tick` | GitHub Actions cron (기본) |
| 런타임 패키지 | 앱에 버전 값 제공 | 패키지 |

### 6.2 S3 구조

```
s3://<bucket>/
├── releases/
│   ├── a1b2c3d/                  ← 버전 하나 = 폴더 하나 (불변)
│   │   ├── index.html
│   │   ├── favicon.ico
│   │   ├── assets/main.x7f2.js
│   │   └── _release.json         ← 배포 메타데이터
│   └── c3d4e5f/
└── _canary/
    └── state.json                ← 진행 상태 (엣지에서 접근 차단)
```

### 6.3 요청 처리 순서

```
1. 브라우저      GET /products            Cookie: __cv=k3f9x2
2. viewer-request 함수
     KVS 읽기     stable=a1b2c3d canary=c3d4e5f weight=25 salt=c3d4e5f
     버킷 계산    hash("k3f9x2" + salt) % 100 = 17
     17 < 25      → canary
     URI 변경     /products → /releases/c3d4e5f/index.html
3. 캐시 조회     키 = /releases/c3d4e5f/index.html
4. MISS면 S3    releases/c3d4e5f/index.html
5. viewer-response 함수   쿠키가 없던 방문자에게 Set-Cookie
6. 브라우저      HTML 안의 <script src="/releases/c3d4e5f/assets/main.k2.js">
                 → 2번에서 "/releases/로 시작하면 통과"
```

---

## 7. 핵심 설계 결정

### 7.1 버전 폴더 + URI 변경

- 결정: 버전마다 폴더를 두고 viewer-request에서 URI를 바꾼다.
- 대안: (a) 버킷 2개를 오리진으로 교체(R2), (b) 캐시 키 헤더 + Lambda@Edge(R1).
- 이유: [5.2 D2](#52-차별점-다섯-가지). 전제는 **버전 경로를 가리키는 진입점 파일이 하나 있다**는 것이다. 앱에서는 HTML이고, CDN으로 불러가는 SDK에서는 엔트리 JS다(N3).
- 대가: 앱 빌드가 자산 경로 앞에 `/releases/<id>/`를 붙여야 한다. 플러그인이 처리한다.

### 7.2 비율은 KeyValueStore에

- 결정: stable, canary, weight를 KVS에 두고 함수가 매 요청 읽는다.
- 대안: 함수 코드에 하드코딩(변경마다 함수 배포), 외부 API(R1, 지연과 장애 지점 추가).
- 이유: 수정이 수 초 안에 반영되고(R2), 배포 설정을 건드리지 않아 IaC 드리프트가 없다.

### 7.3 사용자 고정: 방문자 ID + 버전별 salt

- 결정
  - 쿠키 `__cv`에는 버킷 번호가 아니라 **무작위 방문자 ID**를 저장한다.
  - 버킷은 `hash(방문자 ID + salt) % 100`이다. `salt`는 배포마다 바뀐다(기본값은 canary 릴리스 ID).
  - 쿠키가 없으면 **IP**를 방문자 ID 대신 쓴다(R2 방식). 응답에서 쿠키를 심는다.
- 이유
  - 버킷 번호를 그대로 쿠키에 두면 **항상 같은 5%가 먼저 맞는다.** salt를 넣으면 배포마다 카나리 대상이 바뀐다.
  - 한 배포 안에서는 버킷이 고정이라, 비율을 5 → 25로 올려도 이미 카나리를 보던 사람은 계속 카나리를 본다.
  - 쿠키가 없는 첫 요청도 IP로 결정되므로 쿠키 저장이 실패해도 동작한다(R1의 "쿠키는 보조").
- 대가: IP 대체 구간에서는 NAT 뒤 사용자가 한 묶음이다. 쿠키가 심어진 뒤로는 해당 없다.

### 7.4 캐시 헤더

| 파일 | Cache-Control | 이유 |
|---|---|---|
| `*.html` | `public, max-age=0, s-maxage=31536000` | 브라우저는 **보이는 주소**(`/products`)로 HTML을 캐시한다. `max-age`를 주면 롤백해도 옛 HTML이 남는다. CDN에서만 캐시한다. |
| 그 외 | `public, max-age=31536000, immutable` | 경로에 버전이 있어 내용이 절대 바뀌지 않는다. |

### 7.5 실패 시 stable

- KVS 읽기 실패, 값 형식 오류, 예외 → stable 폴더로 보낸다.
- stable 값조차 못 읽으면 함수에 박아 둔 `FALLBACK_RELEASE`(마지막 `promote` 때 갱신)를 쓴다.

### 7.6 진행 상태와 스케줄러

- KVS는 **엣지가 읽는 값만** 둔다(4개 키). 단계 번호, 시작 시각, 이력은 `s3://<bucket>/_canary/state.json`에 둔다.
- 자동 진행은 `canary tick`이 한다. 기본 실행 주체는 GitHub Actions cron(5분)이다. cron은 지연될 수 있어 `pause` 시간은 "최소 대기 시간"으로 정의한다.
- 수동 명령(`set`, `rollback` 등)은 스케줄러 없이 즉시 실행된다.

### 7.7 강제 지정(override)

- `?__canary=<id>`로 특정 브라우저를 한 버전에 고정한다(QA용).
- 아무 폴더나 지정할 수 있으면 취약점이 있던 옛 버전을 강제로 불러올 수 있다. 그래서 **현재 KVS의 stable 또는 canary 값만** 허용한다. `off`는 해제다.

---

## 8. 인터페이스

### 8.1 패키지

| 패키지 | 설치 | 내용 |
|---|---|---|
| `@fe-canary/cli` | devDependency | `canary` 명령, `defineConfig` |
| `@fe-canary/vite` | devDependency | Vite 플러그인 |
| `@fe-canary/next` | devDependency | `next.config` 헬퍼 (static export 전용) |
| `@fe-canary/runtime` | dependency | 앱에서 읽는 버전 값 (의존성 0) |
| `@fe-canary/aws` | CLI 내부 | CDK 스택, 엣지 함수 소스 |

### 8.2 설정 파일 `canary.config.ts`

```ts
import { defineConfig } from '@fe-canary/cli'

export default defineConfig({
  app: 'shop',

  provider: {
    type: 'aws',
    region: 'ap-northeast-2',
    bucket: 'shop-releases',
    distributionId: 'E1ABCDEF',
    kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/xxxx',
  },

  build: {
    command: 'pnpm build',
    outDir: 'dist',
  },

  routing: { mode: 'spa' },

  sticky: { cookie: '__cv', maxAgeDays: 30, fallback: 'ip' },

  rollout: {
    steps: [
      { weight: 5,  pause: '30m' },
      { weight: 25, pause: '1h' },
      { weight: 100, approval: true },
    ],
  },

  guard: {
    provider: { type: 'sentry', org: 'my-org', project: 'shop' },
    rules: [{ metric: 'errorRate', compare: 'stable', maxIncrease: 0.5 }],
    minSamples: 200,
    onFail: 'rollback',
  },

  notify: { slack: { webhookEnv: 'SLACK_WEBHOOK_URL' } },

  retention: { keep: 10 },
})
```

#### 타입 정의

```ts
export interface CanaryConfig {
  /** 앱 이름. 알림과 상태 출력에 쓴다. */
  app: string
  provider: AwsProvider
  build: BuildConfig
  /** 기본값 { mode: 'spa' } */
  routing?: RoutingConfig
  sticky?: StickyConfig
  /** 생략하면 deploy는 initialWeight(기본 5)로 시작하고 이후는 전부 수동이다. */
  rollout?: RolloutConfig
  /** 생략하면 자동 롤백이 없다. */
  guard?: GuardConfig
  notify?: NotifyConfig
  retention?: RetentionConfig
}

export interface AwsProvider {
  type: 'aws'
  region: string
  bucket: string
  distributionId: string
  kvsArn: string
  /** 기본값 'releases' */
  prefix?: string
}

export interface BuildConfig {
  /** CANARY_BASE, CANARY_RELEASE 환경변수와 함께 실행된다. */
  command: string
  outDir: string
  /** 릴리스 ID 생성. 기본값은 git 짧은 해시 7자. [a-z0-9-]{1,32} 만 허용한다. */
  releaseId?: () => string | Promise<string>
  /** 업로드에서 뺄 파일 glob. 예: ['**/*.map'] (소스맵은 오류 수집 도구에만 올릴 때) */
  exclude?: string[]
}

export type RoutingConfig =
  /** 확장자 없는 모든 경로 → index.html */
  | { mode: 'spa'; pagePatterns?: string[] }
  /** Next.js static export. /products → /products.html (trailingSlash면 /products/index.html) */
  | { mode: 'static'; trailingSlash?: boolean; pagePatterns?: string[] }
// pagePatterns: 확장자가 있어도 페이지로 볼 경로 glob. 예: ['/user/*'] → /user/john.doe 를 페이지로 처리

export interface StickyConfig {
  /** 기본값 '__cv' */
  cookie?: string
  /** 기본값 30 */
  maxAgeDays?: number
  /** 쿠키가 없을 때. 'ip'(기본): IP 해시, 'random': 요청마다 무작위 */
  fallback?: 'ip' | 'random'
  /** 설정하면 이 User-Agent 패턴은 항상 stable로 보낸다. 기본값은 주요 검색 봇. */
  stableFor?: { userAgents?: string[] }
}

export interface RolloutConfig {
  steps: RolloutStep[]
}

export interface RolloutStep {
  /** 1~100. 단조 증가해야 한다. 마지막 단계가 100이면 promote와 같다. */
  weight: number
  /** 이 단계에 머무는 최소 시간. '30m', '1h', '1d'. 마지막 단계에서는 무시한다. */
  pause?: Duration
  /** true면 이 단계로 **들어가기 전에** `canary approve`를 기다린다. */
  approval?: boolean
}

export interface GuardConfig {
  provider: MetricProviderConfig
  rules: GuardRule[]
  /** canary 표본이 이보다 적으면 판단을 보류하고 단계도 올리지 않는다. 기본값 200 */
  minSamples?: number
  /** 지표를 보는 구간. 기본값 '10m' */
  window?: Duration
  /** 기본값 'rollback'. 'pause'는 진행만 멈추고 알린다. */
  onFail?: 'rollback' | 'pause'
}

export type GuardRule =
  /**
   * canary 오류율이 stable 대비 maxIncrease(0.5 = 50%) 넘게 높으면 실패.
   * 단 canary 오류율이 minErrorRate(기본 0.005 = 0.5%) 미만이면 통과로 본다.
   * stable이 0에 가까울 때 아주 작은 차이로 롤백되는 것을 막는다 (T-10).
   */
  | { metric: 'errorRate'; compare: 'stable'; maxIncrease: number; minErrorRate?: number }
  /** canary 오류율 절댓값이 max를 넘으면 실패 */
  | { metric: 'errorRate'; max: number }
  /** canary에만 나타난 오류 종류가 max개를 넘으면 실패 */
  | { metric: 'newIssues'; max: number }

export type MetricProviderConfig =
  | { type: 'sentry'; org: string; project: string; tokenEnv?: string }
  | { type: 'datadog-rum'; applicationId: string; apiKeyEnv?: string; appKeyEnv?: string }
  | { type: 'custom'; module: string }   // MetricProvider를 default export하는 파일

export interface NotifyConfig {
  slack?: { webhookEnv: string }
}

export interface RetentionConfig {
  /** prune이 남길 최근 릴리스 수. stable과 canary는 항상 남긴다. 기본값 10 */
  keep?: number
  /**
   * 최근 이 기간 안에 stable 또는 canary였던 릴리스는 keep과 상관없이 남긴다. 기본값 7.
   * 열린 탭이 그 폴더의 JS 조각을 아직 요청할 수 있기 때문이다 (E-04).
   */
  minAgeDays?: number
}

export type Duration = `${number}${'m' | 'h' | 'd'}`
```

#### 지표 공급자 인터페이스 (확장점)

```ts
export interface MetricProvider {
  /** 구간 안에서 해당 release 태그가 붙은 세션 수와 오류 수 */
  getStats(input: { release: string; since: Date; until: Date }): Promise<ReleaseStats>
}

export interface ReleaseStats {
  /** 표본 수 (세션 또는 페이지뷰) */
  samples: number
  /** 오류가 난 표본 수 */
  errored: number
  /** 오류 종류 식별자 목록 (newIssues 규칙용) */
  issueIds: string[]
}
```

### 8.3 CLI

공통 옵션

| 옵션 | 설명 |
|---|---|
| `--config <path>` | 설정 파일. 기본값 `./canary.config.ts` |
| `--json` | 결과를 JSON 한 줄로 출력 (CI용) |
| `--yes` | 확인 질문 생략 |
| `--dry-run` | 실제로 바꾸지 않고 할 일만 출력 |

종료 코드

| 코드 | 의미 |
|---|---|
| 0 | 성공 |
| 1 | 일반 오류 |
| 2 | 설정 오류 |
| 3 | 상태 충돌 (예: 이미 카나리 진행 중인데 `deploy`) |
| 4 | 동시 수정 충돌 (ETag 불일치, 재시도 후에도 실패) |
| 5 | guard 실패로 롤백됨 (`tick`) |

#### 명령 목록

| 명령 | 하는 일 | 바꾸는 것 |
|---|---|---|
| `canary init` | 새 인프라 생성, 설정 파일·워크플로 생성. `--print`는 만들지 않고 CloudFormation 템플릿만 출력 | CloudFormation 스택 |
| `canary deploy` | 빌드 → 업로드 → 카나리 시작 | S3, KVS, state |
| `canary status` | 현재 상태 출력 | — |
| `canary set <percent>` | 비율 직접 지정 (자동 진행은 멈춤) | KVS, state |
| `canary approve` | 승인 대기 중인 단계 진행 | KVS, state |
| `canary promote [id]` | 카나리(또는 지정 버전)를 stable로 | KVS, state |
| `canary rollback` | 카나리 중단, 모두 stable로 | KVS, state |
| `canary pause` / `resume` | 자동 진행 멈춤 / 재개 | state |
| `canary tick` | 스케줄러용. guard 확인 후 다음 단계 판단 | KVS, state |
| `canary list` | 보관 중인 릴리스 목록 | — |
| `canary prune` | 오래된 릴리스 폴더 삭제 | S3 |
| `canary doctor` | 권한, 인프라, 설정 점검 | — |
| `canary link` | 기존 리소스를 찾아 설정 파일의 provider를 채운다 | 설정 파일 |
| `canary attach` / `detach` | IaC 없는 기존 배포에 함수를 연결 / 해제 ([8.13](#813-기존-환경-도입과-iac-연동-주-경로)) | CloudFront 배포 설정 |

#### `canary deploy`

```
canary deploy [--weight <n>] [--release <id>] [--skip-build]
```

1. 진행 중인 카나리가 있으면 종료 코드 3. (`--replace`를 주면 기존 카나리를 버리고 교체)
2. 릴리스 ID 결정.
3. `CANARY_BASE=/releases/<id>/ CANARY_RELEASE=<id>`로 빌드 명령 실행.
4. `outDir`에 `index.html`이 있는지, HTML의 자산 경로가 `/releases/<id>/`로 시작하는지 검사. 아니면 종료 코드 2.
5. `releases/<id>/`에 업로드. `_release.json`을 **마지막에** 올린다(업로드 완료 표시).
6. KVS: `canary=<id>`, `salt=<id>`, `weight=<첫 단계>`.
7. state 갱신, 알림.

```json
// --json 출력
{"ok":true,"release":"c3d4e5f","weight":5,"stable":"a1b2c3d","step":0}
```

#### `canary status`

```
$ canary status
app      shop
stable   a1b2c3d   (12-14 16:20 promote)
canary   c3d4e5f   25%   단계 2/3   시작 10:00, 이 단계 10:31부터
next     100%      승인 대기 (canary approve)
guard    정상      오류율 0.21% (stable 0.20%), 표본 4,812
```

```ts
// --json 출력 타입
interface Status {
  app: string
  stable: string
  canary: string | null
  weight: number
  phase: 'idle' | 'progressing' | 'awaiting-approval' | 'paused'
  step: number | null
  stepStartedAt: string | null      // ISO 8601
  guard: { verdict: 'pass' | 'fail' | 'insufficient' | 'disabled'; canary?: ReleaseStats; stable?: ReleaseStats }
}
```

#### 공통 사전 확인

`deploy`를 뺀 모든 명령은 KVS를 바꾸기 **전에** 결과 상태에서 가리키게 될 릴리스(stable, canary)의 폴더에 `_release.json`이 있는지 확인한다. 없으면 종료 코드 3으로 멈춘다. 존재하지 않는 폴더를 가리키게 되면 그 비율의 사용자가 404를 받는다 (F-04).

#### `canary promote [id]`

- 인자가 없으면 현재 canary를 stable로 올린다. KVS를 `stable=<canary>, canary=none, weight=0`으로 **한 번에** 바꾼다.
- `id`를 주면 보관 중인 그 릴리스를 바로 stable로 한다(예전 버전으로 되돌릴 때). `_release.json`이 있는 릴리스만 허용한다.

#### `canary rollback`

- KVS를 `weight=0, canary=none`으로 바꾼다. stable은 건드리지 않는다.
- state에 사유를 남긴다(`--reason "..."`, `tick`이 실행하면 guard 결과).
- 릴리스 폴더는 지우지 않는다.

#### `canary tick`

```
1. state.phase가 idle이면 종료. (canary가 없다)
2. guard가 있으면 지표 조회. paused, awaiting-approval 상태에서도 한다 (T-13).
     지표 조회 실패  → 아무것도 하지 않고 종료. 3회 연속이면 알림
     표본 부족      → 아무것도 하지 않고 종료
     규칙 위반      → onFail에 따라 rollback 또는 pause, 알림, 종료 코드 5
3. phase가 paused 또는 awaiting-approval이거나 step이 null(수동 set 이후)이면 종료.
4. 현재 단계의 pause 시간이 지났는지 확인. 안 지났으면 종료.
5. 다음 단계가 approval이면 phase=awaiting-approval, 알림(처음 한 번만), 종료.
6. 다음 단계로 weight 변경. 100이면 promote. 한 번의 tick에서 한 단계만 진행한다.
```

### 8.4 빌드 연동

#### Vite

```ts
// vite.config.ts
import { canary } from '@fe-canary/vite'
export default defineConfig({ plugins: [react(), canary()] })
```

플러그인이 하는 일

- `base`를 `process.env.CANARY_BASE ?? '/'`로 설정한다.
- `__CANARY_RELEASE__`를 `process.env.CANARY_RELEASE ?? 'local'`로 치환한다.
- `index.html`에 `<meta name="canary-release" content="<id>">`를 넣는다.

플러그인 없이 직접 하려면

```ts
export default defineConfig({
  base: process.env.CANARY_BASE ?? '/',
  define: { __CANARY_RELEASE__: JSON.stringify(process.env.CANARY_RELEASE ?? 'local') },
})
```

> 브라우저 주소는 그대로이므로 라우터의 `basename`은 바꾸지 않는다. 자산 경로만 바뀐다.

#### Next.js (static export)

```js
// next.config.js
const { withCanary } = require('@fe-canary/next')
module.exports = withCanary({ output: 'export' })
```

- `assetPrefix`를 `CANARY_BASE`로 설정하고 `NEXT_PUBLIC_CANARY_RELEASE`를 넣는다.
- `output`이 `'export'`가 아니면 빌드를 실패시킨다(N1).
- `canary.config.ts`의 `routing`은 `{ mode: 'static' }`으로 둔다.

### 8.5 런타임 패키지

```ts
import { release, isCanary } from '@fe-canary/runtime'

Sentry.init({ dsn: '...', release })
amplitude.setGroup('release', release)
```

```ts
/** 이 빌드의 릴리스 ID. 로컬 개발에서는 'local' */
export const release: string
/** 응답 헤더 x-canary-channel 값이 'canary'였는지. 알 수 없으면 null */
export function isCanary(): boolean | null
```

런타임 패키지는 버전을 **고르지 않는다.** 이미 정해진 버전을 앱에 알려 줄 뿐이다.

### 8.6 KeyValueStore 스키마

| 키 | 값 | 예 | 설명 |
|---|---|---|---|
| `stable` | 릴리스 ID | `a1b2c3d` | 기본으로 나가는 버전 |
| `canary` | 릴리스 ID 또는 `none` | `c3d4e5f` | 카나리 버전 |
| `weight` | `0`~`100` | `25` | canary로 보낼 비율 |
| `salt` | 문자열 | `c3d4e5f` | 버킷 계산용. `deploy` 때마다 바뀐다 |

- 여러 키는 한 번의 `UpdateKeys` 호출로 바꾼다(원자적).
- 모든 수정은 `IfMatch: <ETag>`로 한다. 충돌하면 최대 3번 다시 읽고 시도한다.
- 빈 문자열을 값으로 쓰지 않는다(`none` 사용).

### 8.7 상태 파일 `_canary/state.json`

```ts
interface State {
  version: 1
  phase: 'idle' | 'progressing' | 'awaiting-approval' | 'paused'
  stable: string
  canary: string | null
  weight: number
  /** rollout.steps의 인덱스. 수동 set 이후에는 null */
  step: number | null
  startedAt: string | null
  stepStartedAt: string | null
  history: HistoryEntry[]          // 최근 100개
}

interface HistoryEntry {
  at: string
  action: 'deploy' | 'set' | 'approve' | 'promote' | 'rollback' | 'pause' | 'resume'
  release: string
  weight: number
  /** 실행 주체. CI에서는 GITHUB_ACTOR, 로컬에서는 AWS 호출자 ARN */
  actor: string
  reason?: string
}
```

- KVS가 **진실의 원본**이다. state와 KVS가 다르면 `status`가 경고하고 `doctor --fix`가 state를 KVS에 맞춘다.
- S3 조건부 쓰기(`If-Match`)로 동시 수정을 막는다.

### 8.8 릴리스 메타데이터 `releases/<id>/_release.json`

```ts
interface ReleaseMeta {
  id: string
  createdAt: string
  commit?: string
  branch?: string
  actor: string
  files: number
  bytes: number
}
```

### 8.9 엣지 함수 동작 명세

#### viewer-request

입력: `event.request` (uri, querystring, cookies, headers), `event.viewer.ip`

| 순서 | 조건 | 동작 |
|---|---|---|
| 0 | 항상 | 요청에 들어온 `x-canary-*` 헤더를 모두 지운다 (위조 방지, Sec-05) |
| 1 | uri가 `/_canary/`로 시작 | 403 응답 |
| 2 | uri가 `/releases/`로 시작 | 그대로 통과 |
| 3 | KVS 읽기 실패 | `FALLBACK_RELEASE`로 6번 수행 |
| 4 | 쿼리 `__canary=<id>`이고 id가 stable 또는 canary와 같음 | 그 버전으로 고정, 응답에서 `__cv_pin` 쿠키 저장 |
| 4' | 쿼리 `__canary=off` | `__cv_pin` 쿠키 삭제 |
| 4'' | 쿠키 `__cv_pin`이 stable 또는 canary와 같음 | 그 버전 사용 |
| 5 | `canary == none` 또는 `weight == 0` 또는 stable 고정 대상 User-Agent | stable |
| 5' | 그 외 | `bucket = hash(방문자 ID + salt) % 100`, `bucket < weight`면 canary, 아니면 stable |
| 6 | URI 변경 | 아래 표 |

방문자 ID: 쿠키 `__cv` → 없으면 `sticky.fallback`에 따라 IP 또는 무작위 값.

URI 변경 규칙 (`R` = 고른 릴리스)

| routing | 요청 uri | 바뀐 uri |
|---|---|---|
| 공통 | 마지막 구간에 확장자 있음 (`/favicon.ico`), 단 `pagePatterns`에 맞으면 페이지로 처리 | `/releases/R/favicon.ico` |
| `spa` | 그 외 (`/products/12`) | `/releases/R/index.html` |
| `static` | `/` | `/releases/R/index.html` |
| `static` | `/products` | `/releases/R/products.html` |
| `static` + `trailingSlash` | `/products/` | `/releases/R/products/index.html` |

요청에 붙이는 헤더: `x-canary-release: R`, `x-canary-channel: stable|canary`, 새 방문자면 `x-canary-vid: <새 ID>`

#### viewer-response

- 요청에 `__cv` 쿠키가 없었으면 `Set-Cookie: __cv=<vid>; Path=/; Max-Age=<일수>; Secure; SameSite=Lax`
- 응답 헤더 `x-canary-release`, `x-canary-channel`을 붙인다(디버깅과 런타임 패키지용).

#### 없는 파일과 404 페이지

- `spa` 모드는 확장자 없는 경로를 모두 `index.html`로 보내므로 404는 **없는 파일**(`/releases/R/missing.js` 등)에서만 생긴다.
- `static` 모드는 없는 페이지도 404가 난다. OAC로 연결한 S3는 없는 객체에 403을 돌려준다(버킷 목록 권한이 없을 때).
- CloudFront 사용자 지정 오류 응답은 경로가 하나로 고정이라 릴리스별 404 페이지를 줄 수 없다. 그래서 `promote`가 stable 릴리스의 `404.html`을 `/_errors/404.html`로 복사하고, 오류 응답(403·404 → `/_errors/404.html`, 상태 404)이 그것을 가리킨다. canary 방문자도 stable의 404 페이지를 본다. 이것은 알려진 한계다.
- 이 방식은 PoC 6번에서 확인한다.

#### 알려진 한계: 뒤로 가기 캐시

브라우저가 뒤로 가기로 페이지를 메모리에서 복원(bfcache)하면 요청이 엣지를 거치지 않는다. 롤백 직후에도 canary 화면이 잠깐 다시 보일 수 있다. 막을 수 없으며, 다음 이동이나 새로고침에서 stable로 바뀐다 (C-09).

#### 해시

R2가 쓴 문자열 정수 해시를 쓴다. 암호학적 강도는 필요 없고 0~99에 고르게 퍼지면 된다. 릴리스 전에 분포를 테스트한다(10만 개 ID에서 각 버킷 1% ± 0.2%p).

### 8.10 쿠키와 쿼리

| 이름 | 종류 | 값 | 용도 |
|---|---|---|---|
| `__cv` | 쿠키 | 무작위 방문자 ID | 사용자 고정. 개인 식별 정보를 담지 않는다 |
| `__cv_pin` | 쿠키 | 릴리스 ID | QA용 강제 지정 |
| `__canary` | 쿼리 | 릴리스 ID 또는 `off` | 강제 지정 설정·해제 |

### 8.11 `canary init`이 만드는 것

> `init`은 **새 프로젝트용 빠른 시작**이다. 이미 운영 중이거나 IaC로 관리하는 환경은 [8.13](#813-기존-환경-도입과-iac-연동-주-경로)을 따른다.

- CloudFormation 스택 (CDK로 합성)
  - S3 버킷 (비공개, 버전 관리 켬, 퍼블릭 액세스 차단)
  - CloudFront KeyValueStore (초기값 `stable=bootstrap, canary=none, weight=0, salt=bootstrap`)
  - CloudFront Function 2개 (런타임 `cloudfront-js-2.0`, KVS 연결)
  - CloudFront 배포 (OAC로 버킷 접근) — 기존 배포에 붙이려면 `init`이 아니라 `attach`를 쓴다
  - IAM 역할 2개 (아래)
- `releases/bootstrap/index.html` (안내 페이지)
- `canary.config.ts`, `.github/workflows/canary-deploy.yml`, `canary-control.yml`, `canary-tick.yml`

#### IAM 권한

배포 역할 (`deploy`가 쓴다)

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["s3:PutObject", "s3:GetObject"],
      "Resource": ["arn:aws:s3:::<bucket>/releases/*", "arn:aws:s3:::<bucket>/_canary/*"] },
    { "Effect": "Allow", "Action": "s3:ListBucket", "Resource": "arn:aws:s3:::<bucket>" },
    { "Effect": "Allow",
      "Action": ["cloudfront-keyvaluestore:DescribeKeyValueStore", "cloudfront-keyvaluestore:GetKey",
                 "cloudfront-keyvaluestore:UpdateKeys"],
      "Resource": "<kvsArn>" }
  ]
}
```

제어 역할 (`set`, `approve`, `promote`, `rollback`, `tick`이 쓴다): 위에서 `releases/*`의 `s3:PutObject`를 뺀 것. `prune`에는 `releases/*`의 `s3:DeleteObject`가 추가로 필요하다.

### 8.12 GitHub Actions

```yaml
# .github/workflows/canary-deploy.yml
on: { push: { branches: [main] } }
permissions: { id-token: write, contents: read }
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - run: pnpm install --frozen-lockfile
      - uses: aws-actions/configure-aws-credentials@v4
        with: { role-to-assume: ${{ vars.CANARY_DEPLOY_ROLE }}, aws-region: ap-northeast-2 }
      - run: pnpm canary deploy --json
```

```yaml
# .github/workflows/canary-control.yml  (버튼으로 실행)
on:
  workflow_dispatch:
    inputs:
      action: { type: choice, options: [set, approve, promote, rollback, pause, resume] }
      percent: { type: number, required: false }
jobs:
  run:
    runs-on: ubuntu-latest
    environment: production        # Required reviewers로 승인자 제한 (R2 방식)
    permissions: { id-token: write, contents: read }
    steps:
      - uses: actions/checkout@v4
      - uses: aws-actions/configure-aws-credentials@v4
        with: { role-to-assume: ${{ vars.CANARY_CONTROL_ROLE }}, aws-region: ap-northeast-2 }
      - run: npx canary ${{ inputs.action }} ${{ inputs.percent }} --yes
```

```yaml
# .github/workflows/canary-tick.yml
on: { schedule: [{ cron: '*/5 * * * *' }] }
# 단계는 control과 같고 마지막이 `npx canary tick`
```

### 8.13 기존 환경 도입과 IaC 연동 (주 경로)

실제 사용자는 대부분 **이미 S3 + CloudFront로 운영 중**이고, 그 인프라는 Terraform이나 CDK가 관리한다. 이런 팀에게 "CLI가 리소스를 만든다"는 방식은 받아들이기 어렵다(R2가 Continuous Deployment를 버린 이유와 같다). 그래서 이 경로를 **기본**으로 삼고 `canary init`은 새 프로젝트용 빠른 시작으로 둔다.

#### 원칙: 소유권 분리

| 소유자 | 대상 | 바뀌는 때 |
|---|---|---|
| **사용자의 IaC** | 버킷, 배포, 엣지 함수, KVS(그릇), IAM 역할 | 도입할 때, 도구 버전을 올릴 때 |
| **fe-canary CLI** | KVS의 **값** 4개, `releases/*` 객체, `_canary/state.json` | 매 배포, 매 비율 변경 |

CLI는 인프라 리소스를 만들지도 고치지도 않는다. IaC는 KVS의 값을 관리하지 않는다. 이 경계가 지켜져야 `terraform plan`에 드리프트가 생기지 않는다.

#### 제공물

| 형태 | 내용 |
|---|---|
| Terraform 모듈 `fe-canary/canary/aws` | KVS, 엣지 함수 2개, (선택) CI용 IAM 역할 |
| CDK 컨스트럭트 `@fe-canary/cdk` | 같은 내용 |
| CloudFormation 템플릿 | `canary init --print`가 출력 |

모듈은 **배포(distribution)를 만들지 않는다.** 함수 ARN을 출력하고, 사용자가 자기 배포에 직접 연결한다.

```hcl
module "canary" {
  source  = "fe-canary/canary/aws"
  version = "~> 0.1"

  name         = "shop"
  bucket_arn   = aws_s3_bucket.web.arn     # 기존 버킷
  routing_mode = "spa"                     # spa | static
  cookie_name  = "__cv"

  # 선택: GitHub Actions용 역할까지 만들기
  github_oidc = { repository = "my-org/shop" }
}

resource "aws_cloudfront_distribution" "web" {
  # ... 기존 설정 그대로 ...
  default_cache_behavior {
    # ... 기존 설정 그대로 ...
    function_association {
      event_type   = "viewer-request"
      function_arn = module.canary.viewer_request_function_arn
    }
    function_association {
      event_type   = "viewer-response"
      function_arn = module.canary.viewer_response_function_arn
    }
  }
}
```

모듈 출력: `kvs_arn`, `viewer_request_function_arn`, `viewer_response_function_arn`, `deploy_role_arn`, `control_role_arn`, `deploy_policy_json`, `control_policy_json`(기존 CI 역할에 붙일 때).

#### 설정 파일의 provider

```ts
export type AwsProvider =
  /** 값을 직접 적는다. Terraform 사용자의 기본 형태 */
  | { type: 'aws'; region: string; bucket: string; distributionId: string; kvsArn: string; prefix?: string }
  /** CloudFormation·CDK 스택 출력에서 실행할 때 조회한다 */
  | { type: 'aws'; region: string; stack: string }
```

값을 손으로 옮기지 않도록 `canary link`를 둔다.

```bash
canary link --distribution E1ABCDEF          # 배포에서 함수 → KVS → 버킷을 따라가 설정 파일을 채운다
canary link --from-terraform ./infra         # terraform output -json 에서 읽는다
```

#### KVS 초기값과 드리프트

- 엣지 함수는 `stable` 키가 없으면 `FALLBACK_RELEASE`로 간다. 그래서 KVS가 비어 있어도 연결은 안전하다.
- 초기값은 Terraform이 아니라 **CLI가 넣는다**(`canary deploy --weight 100`). Terraform으로 키를 만들면 CLI가 값을 바꿀 때마다 드리프트가 난다.
- 꼭 Terraform으로 넣어야 하면 `lifecycle { ignore_changes = [value] }`를 건다.

#### 기존 viewer-request 함수와의 충돌

CloudFront는 동작 하나의 이벤트 하나에 함수를 하나만 붙일 수 있다. 이미 함수가 있으면(리다이렉트, 인증, 헤더 처리) 둘을 합쳐야 한다.

| 방법 | 설명 |
|---|---|
| 모듈에 코드 끼워 넣기 | `before_route_js`, `after_route_js` 변수로 기존 로직을 앞뒤에 넣는다 |
| 사용자 함수에 끼워 넣기 | 모듈이 출력하는 `route_snippet_js`(순수 함수 `canaryRoute(event, kvs)`)를 기존 함수에 붙여 넣는다 |

둘 다 코드 크기 한도를 넘지 않는지 `doctor`가 확인한다.

#### 도입 전에 확인할 기존 설정

`canary doctor --preflight --distribution <id>`가 점검한다.

| 항목 | 문제 | 조치 |
|---|---|---|
| 기본 동작의 viewer-request / viewer-response 함수 | 충돌 | 위 합치기 방법 |
| 사용자 지정 오류 응답 (403/404 → `/index.html`) | 엣지 함수가 SPA 경로를 처리하므로 중복. 루트의 옛 `index.html`을 내보내 버전이 섞인다 | 전환 후 제거 |
| 오리진의 `origin_path` | 경로 계산이 달라진다 | `prefix`를 맞춘다 |
| 기본 루트 객체 (`index.html`) | 함수가 `/`도 처리하므로 불필요 | 두어도 무해 |
| 다른 경로 동작 (`/api/*` 등) | 건드리면 안 된다 | 기본 동작에만 연결 |
| 캐시 정책이 쿠키·쿼리를 캐시 키에 포함 | `__cv` 쿠키마다 캐시가 갈린다 | 캐시 키에서 쿠키 제외 |
| 서비스 워커 사용 | 엣지의 버전 선택을 우회한다 | 지원하지 않음 |
| Lambda@Edge 사용 | viewer-request에 있으면 함께 붙일 수 없고, origin-request에서 URI를 다시 바꾸면 충돌 | 1차 미지원 / 로직 확인 |
| CI 파일의 `s3 sync ... --delete` | `releases/` 삭제 위험 | 이관 0단계 |
| 응답 헤더에 다른 CDN 흔적 | 바깥 CDN이 HTML을 캐시하면 비율이 무너진다 | 바깥 CDN에서 HTML 캐시 끄기 ([5.5](#55-지원-범위와-인프라-제약)) |

#### 이관 절차

함수 연결을 **맨 마지막**에 둔다. 그 전까지는 운영 중인 서비스에 영향이 없다.

| 단계 | 하는 일 | 서비스 영향 |
|---|---|---|
| **0** | **기존 CI의 `s3 sync --delete`에 `--exclude "releases/*" --exclude "_canary/*"` 추가** (또는 이관 기간 동안 파이프라인 중지). 빠뜨리면 옛 파이프라인이 한 번만 돌아도 `releases/`가 지워진다 | 없음 |
| 1 | 모듈 추가, `terraform apply` (함수 연결 블록은 아직 넣지 않음) | 없음 |
| 2 | 앱에 플러그인 추가, `canary.config.ts` 작성 (`canary link`) | 없음 |
| 3 | `canary doctor --preflight` | 없음 |
| 4 | `canary deploy --weight 100` — 현재 운영 버전을 `releases/<id>/`에 올리고 stable로 지정 | 없음 (루트 파일은 그대로) |
| 5 | `canary doctor --simulate /products` — 함수 테스트 기능으로 주소 변환 확인 | 없음 |
| 6 | 배포에 `function_association` 추가, `terraform apply` | **전환 순간** |
| 7 | 확인. 문제가 있으면 6의 블록을 빼고 다시 apply | 루트 파일이 남아 있어 원상 복구 |
| 8 | CI의 `s3 sync` + 무효화 단계를 `canary deploy`로 교체 | — |
| 9 | 1~2주 뒤 루트의 옛 파일과 사용자 지정 오류 응답 제거 | — |

기존 배포를 건드리기 부담스러우면 새 배포를 옆에 만들어 임시 주소로 검증한 뒤 DNS만 옮긴다. 되돌리기는 DNS 원복이다.

#### IaC 없는 기존 환경: `canary attach`

콘솔에서 손으로 만든 환경에는 드리프트를 걱정할 IaC가 없다. 이때는 CLI가 리소스를 만들고 연결한다.

```
canary attach --distribution <id> --prepare   # KVS와 엣지 함수만 만든다. 배포는 건드리지 않는다
canary attach                                 # 기본 동작에 함수 2개를 연결한다 (전환)
canary detach                                 # 연결을 해제한다 (되돌리기)
```

- `attach`는 바꾸기 전 배포 설정을 `.canary/backup-<id>-<날짜>.json`에 저장한다. `detach`는 함수 연결만 빼고, `detach --restore <파일>`은 저장한 설정 전체로 되돌린다.
- `attach`는 `stable` 키가 KVS에 있고 그 릴리스 폴더에 `_release.json`이 있을 때만 진행한다. 빈 상태로 연결하는 사고를 막는다.
- 배포 설정 변경은 전파에 수 분이 걸린다. `attach`는 전파가 끝날 때까지 기다린 뒤 실제 요청으로 `x-canary-release` 응답 헤더를 확인한다.
- **IaC가 관리하는 배포에는 쓰지 않는다.** 다음 IaC 배포 때 함수 연결이 지워져 사이트가 루트의 옛 파일을 내보낸다. `attach`는 실행 전에 배포의 태그(`aws:cloudformation:stack-name` 등)를 확인해 IaC 흔적이 있으면 경고하고 한 번 더 묻는다. Terraform은 기본으로 흔적을 남기지 않아 감지하지 못할 수 있으므로, 흔적이 없어도 "이 배포를 IaC로 관리하나요?"를 묻는다.

관리 방식별 경로

| 기존 환경의 관리 방식 | 리소스 만들기 | 전환 | 되돌리기 |
|---|---|---|---|
| Terraform | 모듈 추가 후 apply | 연결 블록 추가 후 apply | 블록 제거 후 apply |
| CDK | 컨스트럭트 추가 후 deploy | 연결 코드 추가 후 deploy | 코드 제거 후 deploy |
| CloudFormation | `init --print` 템플릿을 스택에 추가 | 배포 리소스에 연결 추가 | 연결 제거 |
| 없음 (콘솔) | `canary attach --prepare` | `canary attach` | `canary detach` |

이관 절차의 나머지 단계(앱 수정, 점검, 첫 릴리스, 주소 변환 확인, CI 교체, 정리)는 네 경우 모두 같다.

필요 권한: `attach --prepare`는 KVS·함수 생성, `attach`/`detach`는 배포 설정 수정(`cloudfront:GetDistributionConfig`, `cloudfront:UpdateDistribution`). 둘 다 일상 배포용 역할에는 주지 않는다.

#### 도구 버전 올리기

엣지 함수 코드는 모듈 버전에 묶여 있다. CLI는 실행할 때 함수에 박힌 프로토콜 버전(`x-canary-proto` 응답 헤더)을 확인해, 맞지 않으면 "모듈을 `~> 0.3`으로 올리세요"라고 알리고 멈춘다.

### 8.14 내부 모듈 구조

8.1~8.13은 사용자에게 보이는 인터페이스다. 이 절은 라이브러리 안쪽의 구조다.

#### 원칙

- **판단하는 순수 함수**와 **AWS를 만지는 어댑터**를 나눈다. 판단 로직은 AWS를 import하지 않는다.
- 그래서 테스트 계획(11장)의 대부분을 AWS 없이 L1·L2에서 돌리고, 다른 플랫폼(Vercel, Cloudflare)은 어댑터만 새로 쓴다(5.5).
- 시간과 난수는 주입받는다. 테스트에서 고정값을 넣기 위해서다.

#### 모듈 지도

```
packages/cli/src/
├── commands/      명령 하나 = 함수 하나. 읽기 → 판단 → 쓰기 → 알림 순서로 조립만 한다
├── core/          순수 로직 (AWS 모름)
│   ├── types.ts       ChannelState 등 공용 타입
│   ├── state.ts       applyAction: 지금 상태 + 명령 → 바꿀 것
│   ├── planner.ts     decide: tick이 무엇을 할지
│   ├── guard.ts       evaluate: 지표 → 판정
│   └── config.ts      validateConfig: 설정 검증과 기본값
├── ports/         core가 바깥에 요구하는 인터페이스 (타입만)
├── aws/           ports의 AWS 구현
└── testing/       ports의 메모리 구현, 가짜 시계

packages/edge/src/
├── route.ts       순수 함수: 요청 → 어느 릴리스의 어느 주소
└── cloudfront.ts  CloudFront 이벤트를 route에 연결하는 접착 코드
```

의존 방향: `commands → core → ports ← aws`. `edge/route.ts`는 `core/types.ts`만 import한다.

AWS를 아는 코드는 `aws/`와 `edge/cloudfront.ts` 두 곳뿐이다.

#### 공용 타입: `ChannelState`

엣지 함수와 CLI가 공유하는 유일한 데이터다. KVS 값 4개와 같다(8.6). CLI는 쓰고 엣지는 읽기만 한다.

```ts
// core/types.ts
export interface ChannelState {
  stable: string
  canary: string | null     // KVS에는 'none'
  weight: number            // 0~100
  salt: string
}
```

#### 엣지: `route`

```ts
// edge/route.ts
export interface RouteInput {
  uri: string
  query: Record<string, string>
  cookies: Record<string, string>
  ip: string
  userAgent: string
}

export interface EdgeOptions {
  prefix: string
  routing: 'spa' | 'static'
  trailingSlash: boolean
  pagePatterns: string[]
  cookieName: string
  fallback: 'ip' | 'random'
  fallbackRelease: string
  stableUserAgents: string[]
}

export type RouteResult =
  | { kind: 'pass' }                         // /releases/... 그대로
  | { kind: 'deny' }                         // /_canary/... 403
  | { kind: 'rewrite'
      uri: string
      release: string
      channel: 'stable' | 'canary'
      newVisitorId: string | null            // 쿠키가 없었으면 새로 발급
      pin: string | 'clear' | null }         // __canary 쿼리 처리 결과

export function route(
  input: RouteInput,
  state: ChannelState | null,                // null = KVS 읽기 실패 → fallbackRelease (G7)
  opts: EdgeOptions,
  random: () => number,
): RouteResult

/** 방문자 ID와 salt로 0~99. CLI의 디버깅 명령도 같은 함수를 쓴다 */
export function bucketOf(visitorId: string, salt: string): number

/** 정규화 포함. releases/ 밖 주소를 만들지 않는다 (R-10) */
export function rewriteUri(uri: string, release: string, opts: EdgeOptions): string
```

- CloudFront `event`를 직접 받지 않으므로 Node에서 그대로 테스트한다. R·S 케이스가 이 함수를 대상으로 한다.
- `state`가 `null`일 수 있음을 타입에 드러내 "KVS 실패 시 stable" 규칙을 빠뜨릴 수 없게 한다.

`edge/cloudfront.ts`는 번역만 한다.

```ts
async function handler(event) {
  let state = null
  try { state = await readChannelState(kvs) } catch (e) {}
  const result = route(toRouteInput(event), state, OPTIONS, Math.random)
  return toCloudFrontRequest(event, result)
}
```

#### 포트

```ts
// ports/channel-store.ts  — KVS
export interface ChannelStore {
  read(): Promise<{ state: ChannelState | null; version: string }>
  /** 여러 필드를 원자적으로. expectedVersion이 그새 바뀌었으면 ConflictError */
  update(patch: Partial<ChannelState>, expectedVersion: string): Promise<{ version: string }>
}
export class ConflictError extends Error {}

// ports/release-storage.ts  — S3
export interface ReleaseStorage {
  /** _release.json을 맨 마지막에 올려 완료를 표시 */
  upload(releaseId: string, dir: string, meta: ReleaseMeta, opts: {
    exclude: string[]
    onProgress?: (done: number, total: number) => void
  }): Promise<void>
  /** 폴더가 있는지가 아니라 _release.json이 있는 완성된 릴리스인지 */
  exists(releaseId: string): Promise<boolean>
  list(): Promise<ReleaseMeta[]>
  remove(releaseId: string): Promise<void>
  readRollout(): Promise<{ rollout: RolloutState; version: string | null }>
  writeRollout(rollout: RolloutState, expectedVersion: string | null): Promise<void>
}

// ports/metric-provider.ts  — 8.2의 MetricProvider와 같다

// ports/notifier.ts
export interface Notifier { send(event: NotifyEvent): Promise<void> }
export type NotifyEvent =
  | { type: 'deployed'; release: string; weight: number; stable: string }
  | { type: 'advanced'; release: string; from: number; to: number }
  | { type: 'awaiting-approval'; release: string; nextWeight: number }
  | { type: 'promoted'; release: string; previous: string }
  | { type: 'rolled-back'; release: string; reason: string; auto: boolean }
  | { type: 'guard-unavailable'; release: string; consecutive: number }

// ports/clock.ts
export interface Clock { now(): Date }
```

- `update`가 여러 필드를 한 번에 받는 이유: `promote`는 `stable`, `canary`, `weight`를 동시에 바꿔야 한다. 나눠 쓰면 "stable은 새 버전인데 weight는 25"인 순간이 생긴다.
- `expectedVersion`은 KVS의 ETag(`IfMatch`)에 대응한다(R2와 같다). 동시 실행 케이스(X)가 여기에 기댄다.
- 알림은 문자열이 아니라 구조로 넘긴다. 문구는 Slack 어댑터가 만든다.

#### core: 상태 전이 `applyAction`

모든 명령의 규칙이 모이는 곳이다. 아무것도 바꾸지 않고 **무엇을 바꿀지**만 돌려준다.

```ts
// core/state.ts
export interface RolloutState {
  phase: 'idle' | 'progressing' | 'awaiting-approval' | 'paused'
  step: number | null
  startedAt: string | null
  stepStartedAt: string | null
  guardFailures: number             // 지표 조회 연속 실패 횟수
  history: HistoryEntry[]
}

export type Action =
  | { type: 'deploy'; release: string; weight: number; replace: boolean }
  | { type: 'set'; weight: number }
  | { type: 'advance'; toStep: number; weight: number }      // tick 전용
  | { type: 'approve' }
  | { type: 'promote'; release?: string }
  | { type: 'rollback'; reason: string; auto: boolean }
  | { type: 'pause' }
  | { type: 'resume' }

export type Outcome =
  | { ok: true
      channelPatch: Partial<ChannelState>
      rollout: RolloutState
      events: NotifyEvent[]
      /** 실행 전에 존재를 확인해야 할 릴리스 (8.3 공통 사전 확인) */
      requiresReleases: string[] }
  | { ok: false; code: 'conflict' | 'invalid'; message: string }

export function applyAction(
  channel: ChannelState | null,
  rollout: RolloutState,
  action: Action,
  ctx: { config: ResolvedConfig; now: Date; actor: string },
): Outcome
```

예:

```ts
applyAction(
  { stable: 'a1b2', canary: 'c3d4', weight: 25, salt: 'c3d4' },
  { phase: 'progressing', step: 1, ... },
  { type: 'promote' }, ctx)
// → ok, channelPatch { stable: 'c3d4', canary: null, weight: 0 },
//   rollout.phase 'idle', events [promoted], requiresReleases ['c3d4']

applyAction(channel, { phase: 'progressing', ... }, { type: 'deploy', replace: false, ... }, ctx)
// → { ok: false, code: 'conflict' }   → 종료 코드 3
```

#### core: tick 판단 `decide`와 지표 판정 `evaluate`

```ts
// core/guard.ts
export type Verdict =
  | { status: 'disabled' }
  | { status: 'insufficient'; samples: number; need: number }
  | { status: 'unavailable'; error: string }
  | { status: 'pass'; canary: ReleaseStats; stable: ReleaseStats }
  | { status: 'fail'; rule: GuardRule; canary: ReleaseStats; stable: ReleaseStats; detail: string }

export function evaluate(
  guard: ResolvedGuard | undefined,
  canary: ReleaseStats | Error,
  stable: ReleaseStats | Error,
): Verdict

// core/planner.ts
export type Decision =
  | { type: 'none'; reason: string }
  | { type: 'act'; action: Action }

export function decide(
  channel: ChannelState,
  rollout: RolloutState,
  verdict: Verdict,
  config: ResolvedConfig,
  now: Date,
): Decision
```

- 판정이 통과·실패 둘이 아니라 다섯이다. "모르겠다"(`insufficient`, `unavailable`)가 있어야 "모를 때는 올리지도 내리지도 않는다"(T-07, T-12)를 구현할 수 있다.
- `decide`는 `Action`을 돌려줄 뿐이고, 그 `Action`은 사람이 친 명령과 똑같이 `applyAction`을 거친다. 자동 롤백과 수동 롤백이 같은 코드를 탄다.

```
tick:  verdict = evaluate(...) → decision = decide(...) → outcome = applyAction(decision.action) → 쓰기, 알림
```

#### core: 설정

```ts
export function defineConfig(config: CanaryConfig): CanaryConfig        // 타입 추론용
export function validateConfig(raw: unknown):
  | { ok: true; config: ResolvedConfig }     // 기본값이 모두 채워진 형태
  | { ok: false; errors: { path: string; message: string }[] }   // path 예: 'rollout.steps[2].weight'
```

`CanaryConfig`(사용자가 쓰는 형태)와 `ResolvedConfig`(기본값을 채운 형태)를 나눈다. 나머지 코드는 `ResolvedConfig`만 받는다.

#### commands: 조립

```ts
// commands/context.ts
export interface Ctx {
  config: ResolvedConfig
  store: ChannelStore
  storage: ReleaseStorage
  metrics: MetricProvider | null
  notifier: Notifier
  clock: Clock
  actor: string
  log: Logger
}

export type CommandResult<T> =
  | { ok: true; data: T }
  | { ok: false; exitCode: 1 | 2 | 3 | 4 | 5; message: string }

/** set, approve, promote, rollback, pause, resume이 공유한다 */
export async function runAction(ctx: Ctx, action: Action): Promise<CommandResult<Status>>
```

`runAction`의 순서:

1. `store.read()`, `storage.readRollout()` — 읽기
2. `applyAction(...)` — 판단 (순수)
3. `outcome.requiresReleases`를 `storage.exists()`로 확인 — 없으면 종료 코드 3
4. `store.update(patch, version)` — **KVS 먼저**
5. `storage.writeRollout(...)` — 그다음 진행 상태
6. `notifier.send(...)` — 알림
7. 4에서 `ConflictError`면 1부터 최대 3번 다시. 그래도 실패하면 종료 코드 4

KVS를 먼저 쓰는 이유: KVS가 실제 사용자에게 영향을 주는 진실의 원본이다. 4와 5 사이에 죽어도 다음 명령이 불일치를 보고 KVS 기준으로 맞춘다(F-11). 반대 순서면 "기록은 롤백인데 실제로는 25%"인 상태가 남는다.

`deploy`는 앞에 단계가 더 있다.

```ts
export async function deploy(ctx: Ctx, args: {
  weight?: number; release?: string; skipBuild?: boolean; replace?: boolean
}): Promise<CommandResult<{ release: string; weight: number }>>

function resolveReleaseId(config: ResolvedConfig): Promise<string>
function runBuild(config: ResolvedConfig, env: { CANARY_BASE: string; CANARY_RELEASE: string }): Promise<void>
/** 업로드 전에. index.html 유무, 자산 경로가 /releases/<id>/로 시작하는지 (D-03, D-04) */
function verifyOutput(dir: string, releaseId: string, prefix: string):
  { ok: true } | { ok: false; problems: string[] }
```

#### AWS 어댑터와 테스트 구현

```ts
// aws/
export class KvsChannelStore implements ChannelStore      // UpdateKeys + IfMatch, 412면 ConflictError
export class S3ReleaseStorage implements ReleaseStorage   // PutObject 병렬, Content-Type·Cache-Control 지정 (7.4)
export function createAwsContext(config: ResolvedConfig): Promise<Ctx>

// testing/
export class MemoryChannelStore implements ChannelStore
export class MemoryReleaseStorage implements ReleaseStorage
export class FakeClock implements Clock { advance(ms: number): void }
export class RecordingNotifier implements Notifier { events: NotifyEvent[] }
```

명령 테스트(L2)는 이 메모리 구현으로 `Ctx`를 만든다. 동시 실행(X), tick 지연(T-16) 같은 케이스도 여기서 재현한다.

#### 앱 쪽 패키지

`@fe-canary/vite`, `@fe-canary/next`, `@fe-canary/runtime`(8.4, 8.5)은 core를 import하지 않는다. 환경변수 `CANARY_BASE`, `CANARY_RELEASE`만 약속으로 공유한다. 그래서 런타임 패키지는 의존성 0개로 앱 번들에 들어간다.

#### 요약

| 모듈 | 핵심 인터페이스 | 역할 | AWS 의존 |
|---|---|---|---|
| `edge/route` | `route(input, state, opts, random)` | 요청 → 어느 주소로 | ✕ |
| `edge/cloudfront` | `handler(event)` | CloudFront 이벤트 번역 | ○ |
| `ports` | `ChannelStore`, `ReleaseStorage`, `MetricProvider`, `Notifier`, `Clock` | core가 바깥에 요구하는 것 | ✕ |
| `core/state` | `applyAction` | 명령 → 무엇을 바꿀지 | ✕ |
| `core/planner` | `decide` | tick이 무엇을 할지 | ✕ |
| `core/guard` | `evaluate` | 지표 → 다섯 가지 판정 | ✕ |
| `core/config` | `validateConfig` | 설정 검증과 기본값 | ✕ |
| `commands` | `runAction`, `deploy` | 읽기 → 판단 → 쓰기 → 알림 | ✕ (Ctx로 주입) |
| `aws` | `KvsChannelStore`, `S3ReleaseStorage` | 포트의 AWS 구현 | ○ |

---

## 9. 사용 시나리오

### 9.1 도입 (한 번)

```bash
pnpm add -D @fe-canary/cli @fe-canary/vite && pnpm add @fe-canary/runtime
npx canary init                      # 인프라 담당자, 관리자 권한
```

앱 수정: Vite 플러그인 1줄, `Sentry.init`의 `release` 1줄.

첫 배포는 카나리 없이 바로 stable로 올린다.

```bash
npx canary deploy --weight 100       # 첫 버전
```

### 9.2 평소 배포

```
10:00  PR 머지 → deploy → c3d4e5f 5%
10:30  tick: 정상(0.21% vs 0.20%) → 25%
11:30  tick: 다음 단계 승인 필요 → Slack 알림
11:42  승인자가 control 워크플로에서 approve → 100%, c3d4e5f가 stable
```

### 9.3 자동 롤백

```
10:00  deploy → 5%
10:10  tick: canary 오류율 3.1%, stable 0.2% → 규칙 위반 → rollback
       Slack: c3d4e5f 자동 롤백. TypeError ... CheckoutButton.tsx
```

### 9.4 예전 버전으로 되돌리기

```bash
npx canary list
npx canary promote a1b2c3d
```

### 9.5 QA가 미리 보기

```
https://shop.com/?__canary=c3d4e5f     # 이 브라우저만 카나리 고정
https://shop.com/?__canary=off
```

---

## 10. 미확인 사항과 PoC 체크리스트

위험이 큰 순서다. 1~4가 확인돼야 뼈대가 성립한다.

| # | 확인할 것 | 실패하면 |
|---|---|---|
| 1 | viewer-request에서 붙인 요청 헤더(`x-canary-vid`)를 viewer-response 함수가 읽을 수 있는가 | 첫 방문 때만 viewer-request가 `Set-Cookie`를 담은 302를 같은 주소로 돌려준다. 또는 쿠키 없이 IP 해시만 쓴다(R2) |
| 2 | KVS 수정이 전 세계 엣지에 반영되는 실제 시간 | G2의 "10초"를 측정값으로 고친다 |
| 3 | 롤백 후 브라우저가 새 HTML을 받는가 (`max-age=0, s-maxage` 조합, bfcache, 서비스 워커 포함) | HTML 캐시 헤더 조정, 서비스 워커 사용 앱은 별도 안내 |
| 4 | CloudFront Function의 실행 시간·메모리 한도 안에서 KVS 4회 읽기 + 해시가 끝나는가 | 키 4개를 JSON 하나로 합쳐 읽기 1회로 줄인다 |
| 5 | `@aws-sdk/client-cloudfront-keyvaluestore`가 SigV4A 서명용 추가 패키지를 요구하는가, CI에서 문제없는가 | AWS CLI 호출로 대체 |
| 6 | 존재하지 않는 경로 요청 시 S3 응답(403/404)을 릴리스별 404 페이지로 바꾸는 방법 | CloudFront 사용자 지정 오류 응답은 경로가 고정이라 릴리스별 처리가 안 된다. viewer-response에서 처리하거나 404를 stable 것으로 통일 |
| 7 | `/user/john.doe`처럼 점이 들어간 페이지 경로 | `routing.pagePatterns` 옵션 추가 |
| 8 | KVS 값·키 크기 한도와 요청 비용 | 문서에 한도 명시 |
| 9 | 기존 배포에 `attach`할 때 기존 동작·함수와의 충돌, 전파 시간, `detach` 후 원상 복구 여부 | IaC 경로와 새 배포 생성만 지원 |
| 10 | 해시 분포가 고른가 | 다른 해시로 교체 |
| 11 | GitHub Actions cron 지연이 실제로 얼마나 되는가 | EventBridge + Lambda 스케줄러 옵션 추가 |
| 12 | 지원 범위 근거 확인: CloudFront Function과 Lambda@Edge를 같은 이벤트에 붙일 수 있는가, CloudFront Function 코드 크기 한도, Amplify Hosting 배포에 함수를 붙일 수 있는가 | 5.5 표 수정 |

그 밖의 열린 질문

- **서비스 워커(PWA).** 서비스 워커가 HTML과 자산을 캐시하면 엣지의 버전 선택을 우회한다. 1차 범위에서는 "서비스 워커를 쓰는 앱은 지원하지 않음"으로 둔다.
- **HTML 밖에서 주소로 참조되는 파일.** `robots.txt`, `sitemap.xml`, OG 이미지 등은 봇이 stable로 고정되면 일관되지만, 사용자별로 다른 버전이 나갈 수 있다. 이런 파일을 항상 stable에서 주는 `routing.alwaysStable` 옵션을 검토한다.
- **여러 환경.** 스테이징·프로덕션을 `--env`로 나눌지, 설정 파일을 나눌지.
- **모노레포의 여러 앱.** 앱마다 배포 하나인지, 한 배포에 경로별 앱인지.
- **개인정보.** `__cv`는 무작위 ID이지만 쿠키이므로 쿠키 고지 대상인지 법무 확인이 필요하다.

---

## 11. 테스트 계획

"잘 된다"를 케이스로 정의한다. 각 케이스에는 ID가 있고, 구현할 때 테스트 이름에 그 ID를 넣는다. 아래 기대 결과는 **설계가 약속하는 동작**이고, 아직 실행해 확인한 것은 없다.

### 11.1 테스트 층

| 층 | 대상 | 방법 | 실행 시점 |
|---|---|---|---|
| **L1 단위** | 엣지 함수의 순수 로직(주소 변환, 버킷 계산), 설정 검증, 상태 전이 | Node에서 직접 실행. KVS는 가짜 객체 | 매 커밋 |
| **L2 CLI** | 명령별 AWS 호출 순서와 내용 | AWS SDK를 모킹(`aws-sdk-client-mock`) | 매 커밋 |
| **L3 함수 실행기** | 실제 CloudFront Functions 런타임에서의 동작, 실행 시간 | CloudFront `TestFunction` API에 이벤트 JSON을 넣어 실행 | PR마다 (테스트용 AWS 계정) |
| **L4 종단** | 실제 배포를 거친 요청과 브라우저 동작 | 테스트용 배포 + Playwright | 머지 전, 릴리스 전 |
| **L5 이관** | 기존 환경에 붙이기와 되돌리기 | 환경을 매번 새로 만들어 절차 전체 실행 | 릴리스 전 |

CloudFront Functions와 KVS는 로컬 에뮬레이터로 충실히 재현하기 어렵다. 그래서 L3 이상은 **실제 AWS 테스트 계정**에서 돌린다. L1의 엣지 함수 테스트와 L3는 **같은 이벤트 JSON 묶음**을 써서, Node에서 통과한 케이스가 실제 런타임에서도 같은 결과를 내는지 대조한다.

### 11.2 주소 변환 (R)

층: L1, L3. `R`은 고른 릴리스다.

| ID | routing | 요청 | 기대 결과 |
|---|---|---|---|
| R-01 | spa | `/` | `/releases/R/index.html` |
| R-02 | spa | `/products/12` | `/releases/R/index.html` |
| R-03 | spa | `/favicon.ico` | `/releases/R/favicon.ico` |
| R-04 | spa | `/releases/R/assets/main.x7.js` | 그대로 통과 |
| R-05 | spa | `/releases/다른버전/assets/a.js` | 그대로 통과 (열려 있던 탭의 옛 조각 요청) |
| R-06 | spa | `/_canary/state.json` | 403 |
| R-07 | spa | `/products?sort=price&page=2` | 주소만 바뀌고 쿼리는 보존 |
| R-08 | spa | `/user/john.doe` (점이 든 페이지 경로) | 기본은 파일로 판단 → 404. `routing.pagePatterns`에 등록하면 `index.html` |
| R-09 | spa | `/products/` (끝 슬래시) | `/releases/R/index.html` |
| R-10 | spa | `//products`, `/a/../b`, `/%2e%2e/` | 정규화 후 처리. `releases/` 밖으로 나가는 주소가 만들어지지 않음 |
| R-11 | spa | `/releases` (슬래시 없음), `/releasesX` | 통과 대상이 아님 → 페이지로 처리 |
| R-12 | static | `/` | `/releases/R/index.html` |
| R-13 | static | `/products` | `/releases/R/products.html` |
| R-14 | static + trailingSlash | `/products/` | `/releases/R/products/index.html` |
| R-15 | static | 없는 페이지 `/nope` | `/releases/R/nope.html` → 오리진 404 → 릴리스의 `404.html` (PoC 6번) |
| R-16 | 공통 | 한글·공백이 든 경로 | 인코딩을 유지한 채 변환 |
| R-17 | 공통 | `HEAD`, `OPTIONS` 요청 | `GET`과 같은 주소 변환 |
| R-18 | 공통 | `prefix`를 `web/releases`로 설정 | 모든 변환 결과가 그 접두어를 씀 |

### 11.3 버전 선택과 사용자 고정 (S)

층: L1, L3, 일부 L4.

| ID | 상황 | 기대 결과 |
|---|---|---|
| S-01 | `canary=none` | 모두 stable |
| S-02 | `weight=0`, canary 있음 | 모두 stable |
| S-03 | `weight=100` | 모두 canary |
| S-04 | 같은 `__cv`로 100번 요청 | 매번 같은 릴리스 |
| S-05 | weight 5 → 25 → 50으로 올림 | 한 번 canary였던 방문자는 계속 canary (집합이 늘기만 함) |
| S-06 | weight 50 → 10으로 내림 | 버킷 10 미만만 canary로 남고 나머지는 stable |
| S-07 | 새 배포(salt 변경) | 같은 방문자의 버킷이 달라짐. 직전 배포의 canary 집합과 겹침이 무작위 수준 |
| S-08 | 쿠키 없음, `fallback: 'ip'` | 같은 IP는 같은 릴리스. 응답에 `Set-Cookie: __cv` |
| S-09 | 쿠키 없음, `fallback: 'random'` | 요청마다 달라질 수 있음. 응답에 `Set-Cookie` |
| S-10 | 쿠키가 심어진 뒤 IP가 바뀜 | 릴리스 유지 (쿠키 우선) |
| S-11 | 쿠키 값이 비정상 (빈 값, 4KB, 특수문자) | 오류 없이 처리. 너무 길면 무시하고 새로 발급 |
| S-12 | IPv6 주소 | IPv4와 같이 동작 |
| S-13 | `?__canary=<현재 canary>` | canary 고정, `__cv_pin` 저장 |
| S-14 | `?__canary=<현재 stable>` | stable 고정 |
| S-15 | `?__canary=<보관 중인 옛 릴리스>` | 무시 (허용 목록 밖) |
| S-16 | `?__canary=../../etc`, 스크립트 문자열 | 무시. 응답에 값이 반사되지 않음 |
| S-17 | `?__canary=off` | `__cv_pin` 삭제 |
| S-18 | `__cv_pin`이 가리키던 canary가 롤백됨 | 고정 무효 → stable |
| S-19 | 검색 봇 User-Agent | 항상 stable |
| S-20 | `stableFor` 비활성 | 봇도 일반 방문자처럼 분배 |

### 11.4 비율 정확도 (W)

층: L1(통계), L4(실제 요청).

| ID | 상황 | 기대 결과 |
|---|---|---|
| W-01 | 무작위 방문자 ID 10만 개의 버킷 분포 | 버킷마다 1% ± 0.2%p |
| W-02 | weight 1, 5, 25, 50, 99 각각에서 10만 방문자 | canary 비율이 목표 ± 0.5%p |
| W-03 | salt 20개에 대해 W-01 반복 | 모두 통과 (특정 salt에서 치우치지 않음) |
| W-04 | 연속된 IP 대역(`10.0.0.1`~) 6만 개 | 분포 고름 (IP 대체 구간) |
| W-05 | 실제 배포에 방문자 2,000명 흉내(쿠키 없는 새 세션) | 응답 헤더 `x-canary-channel` 기준 비율이 목표 ± 3%p |

### 11.5 캐시 (C)

층: L4.

| ID | 상황 | 기대 결과 |
|---|---|---|
| C-01 | 같은 릴리스의 HTML을 서로 다른 방문자가 요청 | 두 번째부터 CDN 캐시 적중 |
| C-02 | stable 방문자와 canary 방문자가 같은 주소 요청 | 서로의 캐시를 받지 않음 |
| C-03 | 방문자 쿠키가 다른 요청 1,000개 | 캐시 항목이 릴리스 수만큼만 생김 (쿠키로 갈리지 않음) |
| C-04 | `deploy` 직후 | 캐시 무효화 없이 새 릴리스가 나감 |
| C-05 | `rollback` 직후 새 요청 | stable HTML. 캐시 무효화 불필요 |
| C-06 | HTML 응답 헤더 | `max-age=0, s-maxage=31536000` |
| C-07 | JS·CSS 응답 헤더 | `max-age=31536000, immutable` |
| C-08 | 롤백 후 브라우저 새로고침 | 옛 HTML을 브라우저 캐시에서 쓰지 않음 |
| C-09 | 롤백 후 뒤로 가기(bfcache) | canary 화면이 복원될 수 있음. **알려진 한계**로 문서화하고, 다음 이동에서 stable로 바뀌는지 확인 |
| C-10 | 쿼리만 다른 요청 (`?utm=...`) | 기존 캐시 정책대로. 도구가 캐시 키를 넓히지 않음 |

### 11.6 배포 (D)

층: L2, L4.

| ID | 상황 | 기대 결과 |
|---|---|---|
| D-01 | 정상 `deploy` | 폴더 업로드, `_release.json`이 마지막, KVS `canary`·`salt`·`weight` 갱신 |
| D-02 | 빌드 실패 | 업로드와 KVS 변경 없음. 종료 코드 1 |
| D-03 | 빌드 결과에 `index.html` 없음 | 종료 코드 2 |
| D-04 | HTML의 자산 경로가 `/releases/<id>/`로 시작하지 않음 (플러그인 누락) | 종료 코드 2, 원인 안내 |
| D-05 | 업로드 도중 네트워크 끊김 | KVS 변경 없음. `_release.json`이 없어 미완성 릴리스로 표시. 재실행하면 이어서 완료 |
| D-06 | 카나리 진행 중에 다시 `deploy` | 종료 코드 3 |
| D-07 | 같은 상황에서 `deploy --replace` | 기존 canary를 버리고 새 릴리스 5%로 시작 |
| D-08 | 이미 있는 릴리스 ID로 `deploy` | 내용이 같으면 건너뜀, 다르면 거부 (릴리스는 불변) |
| D-09 | 릴리스 ID에 허용되지 않는 문자 | 종료 코드 2 |
| D-10 | 첫 배포 `deploy --weight 100` (KVS 비어 있음) | stable로 바로 지정 |
| D-11 | 파일 1만 개, 500MB | 병렬 업로드로 완료. 진행률 표시 |
| D-12 | `.map` 파일 포함 | 설정에 따라 업로드 제외 가능 |
| D-13 | `--dry-run` | 할 일만 출력, 아무것도 바꾸지 않음 |
| D-14 | 자격증명 없음 | 안내 메시지와 종료 코드 1. 스택 트레이스 노출 없음 |
| D-15 | 버킷 쓰기 권한 없음 | 어느 권한이 없는지 안내 |
| D-16 | 엣지 함수의 프로토콜 버전이 CLI와 안 맞음 | 진행하지 않고 모듈 버전을 올리라고 안내 |

### 11.7 비율 조정, 전환, 롤백 (O)

층: L2, L4. L4에서는 명령 실행부터 실제 응답이 바뀌기까지의 시간을 잰다(G2).

| ID | 상황 | 기대 결과 |
|---|---|---|
| O-01 | `set 40` (현재 25) | `weight=40`. 자동 진행 멈춤 |
| O-02 | `set 10` (현재 40) | `weight=10` |
| O-03 | `set 0` | canary는 남고 노출만 0 |
| O-04 | `set 100` | 모두 canary. stable은 그대로 (promote와 다름을 출력으로 알림) |
| O-05 | `set 101`, `set -1`, `set abc` | 종료 코드 2 |
| O-06 | canary 없는데 `set 20` | 종료 코드 3 |
| O-07 | `promote` | `stable=<canary>, canary=none, weight=0`이 한 번의 호출로 바뀜 |
| O-08 | `promote <보관 중인 id>` | 그 릴리스가 stable. 진행 중이던 canary는 중단 |
| O-09 | `promote <없는 id>` 또는 미완성 릴리스 | 거부 |
| O-10 | `rollback` | `weight=0, canary=none`. 폴더는 남음 |
| O-11 | canary 없는데 `rollback` | 아무것도 바꾸지 않고 성공 (멱등) |
| O-12 | `rollback` 두 번 연속 | 두 번째도 성공 |
| O-13 | 모든 명령 | `state.history`에 누가, 언제, 무엇을 했는지 기록 |
| O-14 | L4: `set`, `promote`, `rollback` 각각의 반영 시간 | 측정값을 기록. 목표 10초 이내 |
| O-15 | KVS와 state가 서로 다름 | `status`가 경고. `doctor --fix`가 state를 KVS에 맞춤 |

### 11.8 자동 진행과 자동 롤백 (T)

층: L1(상태 전이, 시간은 가짜 시계), L2(지표 공급자 모킹).

| ID | 상황 | 기대 결과 |
|---|---|---|
| T-01 | pause 시간 안 지남 | 변화 없음 |
| T-02 | pause 지남, guard 통과 | 다음 단계 weight |
| T-03 | 다음 단계가 `approval` | `awaiting-approval`, 알림 1회 (tick마다 반복 알림 없음) |
| T-04 | `approve` | 그 단계로 진행 |
| T-05 | 승인 대기가 아닌데 `approve` | 종료 코드 3 |
| T-06 | 마지막 단계(100) 도달 | promote와 같은 결과 |
| T-07 | 표본이 `minSamples` 미만 | 판단 보류. pause가 지나도 올리지 않음 |
| T-08 | canary 오류율이 기준 초과, `onFail: rollback` | 롤백, 알림, 종료 코드 5 |
| T-09 | 같은 상황, `onFail: pause` | weight 유지, `paused`, 알림 |
| T-10 | stable 오류율이 0 (나눗셈) | 상대 비교 규칙이 오동작하지 않음. 절댓값 하한 적용 |
| T-11 | stable과 canary가 함께 오류율 상승 (백엔드 장애) | 상대 비교는 통과. 롤백하지 않음 |
| T-12 | 지표 공급자 호출 실패·시간 초과 | 판단 보류. 올리지도 내리지도 않음. 3회 연속이면 알림 |
| T-13 | `paused` 상태에서 tick | 진행 안 함. **guard는 계속 확인** |
| T-14 | `resume` | 멈춘 단계부터 이어감 |
| T-15 | 수동 `set` 후 tick | 자동 진행 안 함 (`step=null`) |
| T-16 | tick이 20분 늦게 실행됨 | 한 번에 한 단계만 진행 |
| T-17 | tick 두 개가 동시에 실행됨 | 하나만 반영 (조건부 쓰기) |
| T-18 | `steps`가 비어 있음, 단조 증가가 아님, 100을 넘음 | 설정 검증에서 종료 코드 2 |
| T-19 | 롤백된 릴리스에 대해 tick | 아무것도 하지 않음 |

### 11.9 실패와 장애 (F)

층: L1, L3, L4. G7(실패하면 stable)을 확인한다.

| ID | 상황 | 기대 결과 |
|---|---|---|
| F-01 | KVS 읽기가 예외를 던짐 | `FALLBACK_RELEASE`로 응답 |
| F-02 | KVS에 `stable` 키가 없음 | `FALLBACK_RELEASE` |
| F-03 | `weight` 값이 숫자가 아님 (`"abc"`, 빈 값) | 0으로 취급 → stable |
| F-04 | `canary`가 가리키는 폴더가 S3에 없음 | canary 방문자가 404를 받음 → **`deploy`·`set`이 사전 검사로 막아야 함**. 이 상태를 만들 수 있는 명령이 없는지 확인 |
| F-05 | `stable`이 가리키는 폴더가 삭제됨 | `prune`이 stable·canary를 지우지 않는지 확인 |
| F-06 | 함수 실행 시간 | L3에서 한도 대비 여유 측정. KVS 읽기 4회 포함 |
| F-07 | 함수 코드 크기 | 한도 이내. 사용자 코드를 끼워 넣은 경우도 `doctor`가 검사 |
| F-08 | 요청 헤더·쿠키가 매우 큼 | 오류 없이 처리 |
| F-09 | viewer-response에서 `x-canary-vid`를 못 읽음 (PoC 1번) | 쿠키를 심지 못해도 응답은 정상. IP 대체로 동작 |
| F-10 | S3 일시 장애 | 캐시된 응답은 계속 나감. 도구가 장애를 키우지 않음 |
| F-11 | CLI가 KVS 수정 직후, state 쓰기 전에 죽음 | 다음 명령이 불일치를 감지하고 KVS 기준으로 복구 |

### 11.10 동시 실행 (X)

층: L2, L4.

| ID | 상황 | 기대 결과 |
|---|---|---|
| X-01 | 두 사람이 동시에 `set 30`, `set 50` | 둘 다 순서대로 반영되거나 하나가 종료 코드 4. 중간 상태로 남지 않음 |
| X-02 | `promote`와 `rollback` 동시 | 하나만 성공. KVS 4개 키가 한쪽 결과로 일관됨 |
| X-03 | `deploy` 중에 `rollback` | 업로드는 끝나되 canary로 지정되지 않거나, 지정 후 롤백됨. 폴더는 남음 |
| X-04 | CI 두 개가 동시에 `deploy` | 하나만 canary. 다른 하나는 종료 코드 3 |
| X-05 | `tick`과 수동 `set` 동시 | 수동 명령이 이김. tick은 다음 주기에 `step=null`을 보고 멈춤 |

### 11.11 빌드 연동 (B)

층: L4. 실제 샘플 앱을 빌드해 배포한다.

| ID | 상황 | 기대 결과 |
|---|---|---|
| B-01 | Vite + React, 플러그인 사용 | 모든 자산 주소가 `/releases/<id>/`로 시작 |
| B-02 | 동적 `import()`로 나눈 조각 | 조각 주소도 버전 경로 |
| B-03 | CSS의 `url()` (폰트, 배경 이미지) | 버전 경로 |
| B-04 | `public/` 폴더의 파일을 절대 경로로 참조 (`/logo.png`) | 엣지 함수가 방문자의 릴리스 폴더로 변환 |
| B-05 | React Router `BrowserRouter` | 주소창 경로 그대로 동작. `basename` 변경 불필요 |
| B-06 | 새로고침·직접 진입 (`/products/12`) | 정상 표시 |
| B-07 | Next.js static export + `withCanary` | `_next/` 자산이 버전 경로. 페이지 이동 정상 |
| B-08 | Next.js에서 `output`이 `export`가 아님 | 빌드 실패와 안내 |
| B-09 | `next/image` 기본 로더 (static export에서 미지원) | 도구와 무관한 Next 제약임을 안내 |
| B-10 | 모노레포에서 하위 앱 배포 | `--config`로 앱별 설정. 릴리스가 섞이지 않음 |
| B-11 | 플러그인 없이 수동 설정 | 문서대로 하면 동일 동작 |
| B-12 | 로컬 `pnpm dev` | 환경변수 없이 평소처럼 동작. `release === 'local'` |
| B-13 | 런타임 패키지 `release` 값 | 배포된 릴리스 ID와 일치. Sentry 이벤트에 태그로 붙음 |
| B-14 | 웹 워커, WASM 파일 | 버전 경로에서 로드 |
| B-15 | 서비스 워커 등록 코드가 있음 | `doctor`가 감지해 미지원 경고 |

### 11.12 브라우저 실동작 (E)

층: L4 (Playwright). 프론트엔드 카나리에서만 생기는 문제들이다.

| ID | 상황 | 기대 결과 |
|---|---|---|
| E-01 | canary 탭을 연 채 롤백, 그 탭에서 아직 안 받은 조각이 필요한 화면으로 이동 | 조각이 `/releases/<canary>/`에서 정상 로드 (폴더가 남아 있음). 오류 없음 |
| E-02 | 같은 상황에서 새로고침 | stable 화면 |
| E-03 | stable 탭을 연 채 promote, 그 탭에서 화면 이동 | 옛 조각 정상 로드. 새로고침하면 새 버전 |
| E-04 | 열린 탭이 쓰는 릴리스 폴더를 `prune`으로 삭제 | 조각 로드 실패 발생 → **`prune`은 최근 N일 안에 stable·canary였던 릴리스를 지우지 않아야 함** |
| E-05 | 한 브라우저의 탭 두 개 | 같은 릴리스 |
| E-06 | 시크릿 창 (쿠키 없음) | IP 대체로 같은 네트워크에서 같은 릴리스 |
| E-07 | 쿠키 차단 설정 | 동작함. 고정은 IP 기준 |
| E-08 | 롤백 시점에 canary였던 방문자의 다음 방문 | stable. 화면 깨짐 없음 |
| E-09 | canary 방문자가 로그인 상태 | 버전이 바뀌어도 세션 유지 (도구가 다른 쿠키를 건드리지 않음) |
| E-10 | Chrome, Safari, Firefox, 모바일 Safari | 위 케이스 통과 |

### 11.13 기존 환경 이관 (M)

층: L5. 케이스마다 환경을 새로 만든다.

| ID | 상황 | 기대 결과 |
|---|---|---|
| M-01 | 루트에 파일이 있는 버킷 + 단순 배포, 이관 절차 1~6 | 전환 중 요청 실패 0건 (초당 10회 요청을 계속 보내며 확인) |
| M-02 | 전환 직후 되돌리기 (연결 해제) | 루트 파일로 정상 서비스 |
| M-03 | 전환 전 단계(1~5) 각각에서 | 서비스 응답이 이전과 바이트 단위로 같음 |
| M-04 | 기본 동작에 기존 viewer-request 함수가 있음 | `doctor --preflight`가 감지. 합치기 절차 후 두 로직 모두 동작 |
| M-05 | 403 → `/index.html` 오류 응답 설정이 있음 | 감지와 안내. 제거 전후 모두 버전 섞임 없음 |
| M-06 | 오리진에 `origin_path`가 있음 | `prefix` 안내대로 설정하면 정상 |
| M-07 | `/api/*` 동작이 따로 있음 | 그 경로는 영향 없음 |
| M-08 | 캐시 정책이 쿠키를 캐시 키에 포함 | 감지와 경고 |
| M-09 | Terraform 경로: 모듈 추가 → 연결 → `terraform plan` | 이후 `deploy`, `set`, `promote`를 실행해도 plan에 변경 없음 (드리프트 0) |
| M-10 | CloudFormation 경로 (`init --print`) | 스택 배포 후 M-09와 같이 드리프트 없음 |
| M-11 | 콘솔 환경: `attach --prepare` → `attach` → `detach` | 각 단계 후 배포 설정이 기대와 일치. `detach` 후 원래 설정과 같음 |
| M-12 | `detach --restore <백업>` | 백업한 설정과 완전히 같음 |
| M-13 | stable 릴리스가 없는데 `attach` | 거부 |
| M-14 | IaC 태그가 있는 배포에 `attach` | 경고하고 확인을 받음 |
| M-15 | `link --distribution`, `link --from-terraform` | 설정 파일의 세 값이 실제와 일치 |
| M-16 | 다른 배포의 KVS ARN을 설정에 넣음 | `doctor`가 "이 KVS는 이 배포에 연결돼 있지 않다"고 알림 |
| M-17 | 새 프로젝트 `init` | 생성 후 첫 배포까지 성공. 스택 삭제로 깨끗이 제거됨 |

### 11.14 보안 (Sec)

층: L1, L3, L4.

| ID | 상황 | 기대 결과 |
|---|---|---|
| Sec-01 | `/_canary/` 이하 모든 주소 | 403 |
| Sec-02 | 버킷에 직접 접근 | 차단 (OAC만 허용) |
| Sec-03 | `__canary`로 옛 릴리스 지정 | 무시 (S-15) |
| Sec-04 | 쿠키·쿼리·헤더 값이 응답에 그대로 실림 | 없음. `Set-Cookie`에는 도구가 만든 값만 |
| Sec-05 | 요청자가 `x-canary-release`, `x-canary-vid` 헤더를 직접 넣음 | 무시하고 덮어씀 |
| Sec-06 | 주소 조작으로 `releases/` 밖 객체에 접근 | 불가 (R-10) |
| Sec-07 | 배포 역할로 `releases/` 밖에 쓰기, 객체 삭제 | 거부 |
| Sec-08 | 제어 역할로 `releases/`에 쓰기 | 거부 |
| Sec-09 | 설정 파일에 자격증명 필드를 넣음 | 스키마 검증에서 거부 |
| Sec-10 | CLI 출력과 state 파일 | 자격증명·토큰이 남지 않음 |
| Sec-11 | `__cv` 쿠키 속성 | `Secure`, `SameSite=Lax`, 개인 식별 정보 없음 |

### 11.15 성능 (P)

층: L3, L4.

| ID | 측정 | 목표 |
|---|---|---|
| P-01 | 엣지 함수 실행 시간 (L3 실행기의 사용률) | 한도의 50% 이하 |
| P-02 | 함수 연결 전후의 HTML 응답 시간(p50, p95) | 차이 5ms 이내 |
| P-03 | 캐시 적중률 (방문자 1만 흉내) | 연결 전과 같은 수준 |
| P-04 | `deploy` 소요 시간 (파일 500개) | 빌드 제외 60초 이내 |
| P-05 | `set`, `promote`, `rollback` 명령 소요 시간 | 5초 이내 |

### 11.16 단계별 통과 기준

| 로드맵 단계 | 통과해야 하는 케이스 |
|---|---|
| M0 PoC | R-01~04, S-04, S-08, C-02, C-05, C-08, O-14, F-01, F-06, F-09 를 손으로 확인 |
| M1 수동 도구 | R, S, W, C, D, O, F, X, Sec 전부. B-01~06, B-11~13. E-01~03, E-05. M-01~09, M-11~16 |
| M2 자동 진행 | T-01~06, T-13~19 |
| M3 자동 롤백 | T-07~12 |
| M4 확장 | B-07~10, B-14~15, E-04, E-06~10, M-10, M-17, P 전부 |

### 11.17 테스트가 찾아낸 설계 보완 사항

케이스를 쓰면서 설계에 빠져 있던 것이 드러났다. 아래 항목은 모두 8장에 반영했다(반영 위치를 오른쪽에 적었다).

| 출처 | 보완할 것 | 반영 위치 |
|---|---|---|
| E-04, F-05 | `prune`은 stable·canary뿐 아니라 **최근 N일 안에 stable·canary였던 릴리스**도 남겨야 한다. 열린 탭이 그 폴더의 조각을 요청할 수 있다. `retention.minAgeDays` 추가 | 8.2 `RetentionConfig` |
| F-04 | `set`, `promote <id>`는 대상 폴더에 `_release.json`이 있는지 **실행 전에** 확인한다 | 8.3 공통 사전 확인 |
| T-10 | 상대 비교 규칙에 절댓값 하한(`minErrorRate`)이 필요하다. stable 오류율이 0에 가까우면 작은 차이도 "50% 초과"가 된다 | 8.2 `GuardRule` |
| T-13 | `paused` 상태에서도 guard는 계속 돌아야 한다 | 8.3 `canary tick` |
| R-08 | 점이 든 페이지 경로를 위한 `routing.pagePatterns` | 8.2 `RoutingConfig`, 8.9 |
| R-15 | 릴리스별 404 페이지 처리 방식 | 8.9 없는 파일과 404 페이지 |
| D-12 | 소스맵 업로드 제외 옵션 (`build.exclude`) | 8.2 `BuildConfig` |
| Sec-05 | viewer-request는 들어온 `x-canary-*` 헤더를 먼저 지운다 | 8.9 viewer-request 0번 |
| C-09 | bfcache로 복원된 화면은 엣지를 거치지 않는다. 한계로 문서화한다 | 8.9 알려진 한계 |

---

## 12. 로드맵

| 단계 | 범위 | 완료 기준 |
|---|---|---|
| **M0 PoC** | 손으로 만든 인프라 + viewer-request 함수 + Vite 앱 2개 버전 | 체크리스트 1~4 확인. 비율 변경과 롤백이 브라우저에서 보인다 |
| **M1 수동 도구** | **Terraform 모듈**, `attach`/`detach`, `link`, `doctor --preflight`/`--simulate`, `deploy`, `status`, `set`, `promote`, `rollback`, `list`, Vite 플러그인, 런타임 패키지 | **이미 운영 중인** 앱 하나를 8.13의 이관 절차로 옮기고, 명령만으로 배포·전환·롤백한다 |
| **M2 자동 진행** | `rollout.steps`, `approve`, `pause`/`resume`, `tick`, Slack 알림, GitHub Actions 템플릿 | PR 머지부터 승인까지 사람 개입 1회 |
| **M3 자동 롤백** | `guard`, Sentry 공급자, `MetricProvider` 확장점 | 일부러 넣은 오류가 10분 안에 자동 롤백된다 |
| **M4 확장** | Next.js static export, `prune`, `doctor`, `__canary` 강제 지정, Datadog RUM | — |
| 이후 | Vercel 어댑터(정적 앱), Cloudflare Workers 어댑터, SST `StaticSite` 어댑터, 고정 주소 파일용 `files` 모드, `doctor --live`. SSR은 [5.4](#54-nextjs-ssr의-한계)의 문제를 풀 수 있을 때만 검토 | — |

---

## 13. 용어

| 용어 | 뜻 |
|---|---|
| 릴리스 | 빌드 한 번의 결과물. `releases/<id>/` 폴더 하나 |
| stable | 기본으로 나가는 릴리스 |
| canary | 일부 사용자에게만 나가는 새 릴리스 |
| weight | canary로 보낼 사용자 비율(0~100) |
| 버킷 | 방문자를 0~99로 나눈 번호. `bucket < weight`면 canary |
| promote | canary를 stable로 올리는 것 |
| rollback | canary를 중단하고 모두 stable로 보내는 것 |
| guard | 지표로 카나리의 통과·실패를 판정하는 규칙 |
| tick | 스케줄러가 주기적으로 실행하는 판단 한 번 |
| KVS | CloudFront KeyValueStore |
| 엣지 함수 | CloudFront Function. CDN 지점에서 요청마다 실행되는 작은 함수 |
