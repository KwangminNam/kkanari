# 운영 중인 사이트에 붙이기

이미 S3 + CloudFront로 서비스하는 사이트에 kkanari를 붙이는 순서다. 평소 배포 방식은 바꾸지 않는다.

> 개인 AWS 계정의 테스트 사이트에서 끝까지 해 본 절차다([restructure.md](restructure.md)의 실측). 방문자가 많은 운영 사이트에서 해 본 적은 없다. 먼저 스테이징에서 한 번 끝까지 해 본다.

## 붙일 수 있는 사이트인지

| 조건 | 왜 |
|---|---|
| 한 페이지 앱(SPA)이다. Vite나 CRA로 빌드한다 | 화면 요청 하나만 카나리의 `index.html`로 바꾸는 구조다. SSR, ISR, 여러 HTML 파일을 쓰는 사이트는 아직 받지 않는다 |
| 빌드할 때 자산 주소의 앞부분(base)을 바꿀 수 있다 | 카나리 빌드의 파일은 `/_kk/<id>/` 아래에 올라간다 |
| `index.html`이 버킷 맨 위에 있다 | 사내 배포를 버킷 맨 위의 `index.html`로 본다. `shop/index.html`처럼 폴더 안에 있거나 CloudFront의 Origin Path를 쓰는 구성은 아직 지원하지 않는다 |
| CloudFront의 오리진이 S3 버킷 하나다 | 카나리 파일도 같은 버킷의 `_kk/` 폴더에 둔다 |
| 기본 캐시 동작의 viewer-request, viewer-response 자리가 비어 있다 | 이벤트 하나에 함수는 하나만 붙는다. 이미 쓰고 있으면 손으로 합쳐야 한다. `doctor --preflight`가 찾아 알린다 |
| 앱에 `/_kk`로 시작하는 화면이 없다 | 있으면 `provider.prefix`와 모듈의 `prefix`를 다른 이름으로 바꾼다 |

## 무엇이 생기나

| 생기는 것 | 요금 |
|---|---|
| CloudFront KeyValueStore 하나 | 저장은 무료에 가깝다. **밖에서 API로 읽고 쓰는 것이 1,000번에 1달러다** ([design.md](design.md)의 "요금") |
| CloudFront 함수 두 개 (viewer-request, viewer-response) | 요청 100만 건에 0.1달러. KVS를 읽는 함수는 요청 100만 건에 0.03달러가 더 든다 |
| IAM 정책 문서 (배포용, 조작용, 정리용) | 없음 |
| 버킷의 `_kk/` 폴더 | 올린 빌드의 저장 용량 |
| (선택) 스케줄러: Lambda, EventBridge 스케줄, SNS 주제, 알람 두 개 | 1분마다 도는 Lambda. 한 달 약 43,200번 실행으로 무료 범위 안이다 |

지금 설정으로 얼마가 들지는 `kkanari doctor`가 계산해 보여 준다(카나리가 없는 달, 카나리가 나가는 하루).

## 순서

함수를 배포에 **연결하는 것을 맨 뒤에** 둔다. 그 전까지는 방문자에게 아무 영향이 없다.

### 1. 모듈을 넣는다

```hcl
module "canary" {
  source      = "github.com/KwangminNam/kkanari//infra/terraform?ref=next"
  name        = "shop"                    # 자원 이름 앞에 붙는다
  app         = "shop"                    # kkanari.config.ts의 app과 같아야 한다
  bucket_name = aws_s3_bucket.web.bucket  # 사내 배포가 루트에 올리는 그 버킷
}
```

변수와 출력은 [infra/terraform/README.md](../infra/terraform/README.md)에 있다.

### 2. 버킷 정책에 Deny를 넣는다

도구 폴더 안의 내부 파일(이력, 실행자, 커밋 정보)이 사이트 주소로 보이지 않게 한다. 함수가 붙어 있는 동안에는 함수가 막지만, **함수를 떼면 이 Deny만 남는다.**

```hcl
statement {
  effect    = "Deny"
  actions   = ["s3:GetObject"]
  resources = [
    "${aws_s3_bucket.web.arn}/_kk/_canary/*",
    "${aws_s3_bucket.web.arn}/_kk/*/_release.json",
  ]
  principals {
    type        = "Service"
    identifiers = ["cloudfront.amazonaws.com"]
  }
}
```

### 3. 사내 배포가 도구 폴더를 지우지 않게 한다

사내 배포가 `aws s3 sync --delete`를 쓰면 `_kk/` 폴더가 통째로 지워진다. 나가고 있던 카나리의 파일이 사라진다.

```bash
aws s3 sync dist/ s3://<버킷>/ --delete --exclude "_kk/*"
```

`doctor`가 레포의 워크플로와 스크립트에서 이 옵션이 빠진 `sync --delete`를 찾아 알린다.

### 4. 설정 파일을 만든다

```ts
// kkanari.config.ts
import { defineConfig } from '@kkanari/cli'

export default defineConfig({
  app: 'shop',
  provider: {
    type: 'aws',
    region: 'ap-northeast-2',
    bucket: '<버킷 이름>',
    kvsArn: '<모듈의 kvs_arn 출력>',
    distributionId: '<배포 ID>',          // doctor가 배포 설정을 볼 때 쓴다
    siteUrl: 'https://shop.example.com',  // 올린 파일을 실제 주소로 받아 보고, 상태를 엣지로 읽는다
  },
  build: { command: 'pnpm build', outDir: 'dist' },
})
```

빌드는 환경변수 `KKANARI_BASE`(예: `/_kk/a1b2c3d/`)를 자산 주소의 앞부분으로 써야 한다. Vite라면 `@kkanari/vite` 플러그인이 해 준다.

### 5. 붙이기 전에 점검한다

```bash
kkanari doctor --preflight --distribution <배포 ID>
```

설정, KVS의 첫 값, 버킷 정책, 배포의 오리진과 오류 응답, 캐시 정책, 이미 붙어 있는 함수를 본다. 아무것도 바꾸지 않는다.

### 6. 함수를 연결한다

기본 캐시 동작에 두 함수를 붙인다.

```hcl
function_association {
  event_type   = "viewer-request"
  function_arn = module.canary.viewer_request_function_arn
}
function_association {
  event_type   = "viewer-response"
  function_arn = module.canary.viewer_response_function_arn
}
```

카나리가 없는 동안 함수는 요청, 쿠키, 응답 헤더를 건드리지 않는다. 붙인 뒤에도 방문자가 받는 것은 그대로다(실측).

### 7. 다시 점검하고 첫 카나리를 낸다

```bash
kkanari doctor
kkanari canary --weight 1
kkanari rollback
```

## 권한

모듈이 정책 문서 세 개를 출력한다. 이것만 붙인 역할로 실제 배포가 되는 것을 확인했다.

| 출력 | 누가 쓰나 | 할 수 있는 것 | 할 수 없는 것 |
|---|---|---|---|
| `deploy_policy_json` | `canary`를 돌리는 CI | `_kk/` 아래에 **새 파일** 올리기, KVS 읽고 쓰기, 루트 `index.html` 읽기 | 루트에 쓰기, 올린 파일 덮어쓰기, 지우기 |
| `control_policy_json` | `set`, `rollback`, `finish`, `approve`를 치는 사람 | KVS 읽고 쓰기, 이력 남기기 | 릴리스 파일 올리기, 루트에 쓰기 |
| `prune_policy_json` | 옛 릴리스를 정리하는 작업. 읽기가 없어 `control_policy_json`과 함께 붙인다 | `_kk/` 아래 릴리스 파일 지우기 | 주인 기록과 이력(`_kk/_canary/`) 지우기 |

`github_oidc`를 주면 GitHub Actions가 맡는 역할 두 개도 만든다. 이 경로는 실제로 돌려 보지 않았다.

**역할로 실행할 때는 지역 STS 주소에서 자격을 받는다.** 전역 주소(`sts.amazonaws.com`)에서 받은 임시 자격은 KeyValueStore가 `Authentication failed`로 거절한다(실측). `AWS_REGION`을 정하면 된다. GitHub Actions의 `configure-aws-credentials`는 `aws-region`을 주면 된다.

`doctor`는 배포 설정, 함수 코드, 버킷 정책을 읽으므로 위 정책보다 넓은 읽기 권한이 필요하다. 사람이 자기 자격으로 돌리는 것을 전제로 한다. 위 정책만 가진 역할로 돌리면 그 항목만 "확인하지 못했다"가 되고 종료 코드는 0이다. KVS나 버킷을 읽지 못하면 1이다.

**로그인이나 권한이 없을 때.** kkanari는 자격 증명을 묻거나 저장하지 않고, 권한을 스스로 붙이지도 않는다. 대신 명령이 다음을 알려 준다.

| 화면 | 할 일 |
|---|---|
| `AWS 로그인 정보가 없다` | 내 컴퓨터: `aws sso login`, 또는 `AWS_PROFILE`. GitHub Actions: `aws-actions/configure-aws-credentials` |
| `AWS 로그인이 만료됐다` | 다시 로그인한다 |
| `AWS 로그인 정보가 틀렸다` | 쓰는 프로필이 맞는지 본다. 옛 `AWS_ACCESS_KEY_ID` 환경변수가 남아 있는지 본다 |
| `지금 역할에 필요한 권한이 없다` | 화면의 "지금 역할"에 위 표의 정책을 붙인다. 넓은 권한(`s3:*`, 관리자)을 붙이지 않는다 |

파일은 올렸는데 KVS에 쓰지 못했으면 방문자에게 나간 것은 없다. 권한을 붙인 뒤 같은 명령을 다시 치면 올린 파일을 그대로 쓴다.

빌드 명령(`build.command`)에는 AWS 자격 증명 환경변수를 넘기지 않는다. 빌드는 npm 패키지의 코드를 돌리기 때문이다. **막는 것은 환경변수뿐이다**(액세스 키, 세션 토큰, OIDC 토큰, 컨테이너 자격, 프로필 파일의 위치와 이름). 개인 컴퓨터의 `~/.aws` 파일은 빌드가 읽을 수 있고 kkanari가 막지 못한다. 그래서 배포는 환경변수로 임시 자격을 받는 CI에서 하는 것을 권한다. 빌드가 AWS를 직접 불러야 하면 `build.passAwsCredentials: true`로 켠다.

## 떼기

1. 나가고 있는 카나리를 끈다: `kkanari rollback`
2. **스케줄러를 먼저 끈다**: 모듈의 `scheduler.enabled = false`로 `terraform apply`. 함수만 떼고 스케줄러를 남기면 엣지의 상태 주소가 사라져, 스케줄러가 분마다 KVS API를 부른다(한 달 약 43달러).
3. 배포에서 함수 연결 두 개를 뺀다. 이 순간부터 모든 요청이 원래대로 버킷 루트로 간다.
4. `kkanari doctor --preflight`로 내부 파일이 보이지 않는지 확인한다.
5. 모듈과 `_kk/` 폴더를 지운다.

**함수를 뗀 뒤 `_kk/` 폴더를 지우기 전까지, 올려 둔 카나리 빌드의 `index.html`은 주소(`/_kk/<id>/index.html`)를 아는 사람이 열 수 있다**(실측). 내부 파일은 2번의 Deny가 막는다. 공개되면 안 되는 빌드가 있으면 떼기 전에 그 폴더를 지운다.

## 붙인 뒤 달라지는 것

- 카나리 방문자의 화면 응답에는 `cache-control: no-cache`가 붙는다. 다른 방문자의 `cache-control`은 바뀌지 않는다.
- **카나리가 나가는 동안에는 뽑히지 않은 방문자에게도 `__cv` 쿠키(30일)가 생긴다.** 같은 사람이 계속 같은 쪽을 보게 하는 값이다. 카나리가 없을 때는 생기지 않는다. 쿠키 고지나 동의 대상인지는 사내 기준으로 확인한다.
- **깊은 주소(`/products/1`)로만 들어오는 방문자는 쿠키를 받지 못할 수 있다.** SPA에서 그런 주소는 버킷의 403/404를 `index.html`로 바꿔 주는 오류 응답으로 나가는데, CloudFront는 오류 응답에 응답 함수를 돌리지 않는다. 쿠키가 없으면 IP와 브라우저 정보로 방문자를 가르므로, IP가 바뀌면(이동 통신망 등) 다시 뽑힐 수 있다. `/`를 한 번이라도 열면 쿠키가 생겨 고정된다.
- `/<prefix>/_canary/now` 주소가 지금의 카나리 ID, 비율, 만료 시각, 켜진 대상 이름을 누구에게나 보여 준다. 싫으면 모듈의 `public_status`와 설정의 `provider.publicStatus`를 `false`로 한다. 그러면 상태를 KVS API로만 읽게 되어 요금이 늘어난다([design.md](design.md)의 "요금").
- 검색 봇과 미리보기 봇은 늘 사내 배포를 받는다.
