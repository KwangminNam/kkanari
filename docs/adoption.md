# 기존 환경에 도입하기

이미 S3 + CloudFront로 운영 중인 앱에 무중단으로 붙이는 절차다. 새 프로젝트는 [README](../README.md)의 빠른 시작을 따른다.

> 이 절차는 설계이고 실제 환경에서 연습해 보지 않았다. 운영에 적용하기 전에 테스트 계정에서 한 번 끝까지 해 본다. ([poc-checklist.md](poc-checklist.md))

## 원칙

- **함수 연결을 맨 마지막에 둔다.** 그 전까지는 운영 중인 서비스에 영향이 없다.
- 인프라(함수, KVS, 권한)는 지금 쓰는 IaC로 만든다. CLI는 KVS의 값과 S3 객체만 바꾼다.
- 되돌리기는 함수 연결을 빼는 것이다. 루트의 옛 파일이 남아 있어 원래대로 돌아간다.

## 먼저 확인할 것

아래 중 하나라도 해당하면 도입하기 전에 해결하거나 포기한다.

| 상황 | 판단 |
|---|---|
| HTML이 CloudFront를 지나지 않는다 (백엔드 렌더링, Amplify Hosting, Vercel) | 대상이 아니다 |
| CloudFront 앞에 다른 CDN이 HTML을 캐시한다 | 바깥 CDN의 HTML 캐시를 꺼야 한다. 안 끄면 **명령은 성공하는데 비율이 틀린다** |
| 기본 동작의 viewer 이벤트에 Lambda@Edge가 있다 | CloudFront Function과 함께 붙일 수 없다. 지원하지 않는다 |
| 기본 동작의 viewer-request에 CloudFront Function이 이미 있다 | 코드를 합쳐야 한다 ([아래](#기존-함수와-합치기)) |
| 서비스 워커가 HTML을 캐시한다 | 지원하지 않는다 |
| 서버가 있는 Next.js | 지원하지 않는다 |

`kkanari doctor --preflight --distribution <id>`가 대부분을 찾아 준다.

## 절차

| 단계 | 하는 일 | 서비스 영향 |
|---|---|---|
| **0** | **기존 CI의 `aws s3 sync … --delete`에 `--exclude "releases/*"`를 넣는다** (또는 이관하는 동안 그 파이프라인을 멈춘다) | 없음 |
| 1 | IaC에 모듈을 넣고 적용한다. 함수 연결은 아직 넣지 않는다 | 없음 |
| 2 | 앱에 플러그인을 넣고 `kkanari.config.ts`를 만든다 (`kkanari link`) | 없음 |
| 3 | `kkanari doctor --preflight` | 없음 |
| 4 | `kkanari deploy` — 지금 운영 중인 커밋을 `releases/<id>/`에 올린다. 첫 배포라 바로 stable이 된다 | 없음 (루트 파일은 그대로) |
| 5 | `kkanari simulate /`, `kkanari simulate /products/12` — 주소가 어디로 갈지 확인 | 없음 |
| 6 | 배포에 함수 연결을 넣고 적용한다 | **전환 순간** |
| 7 | `kkanari doctor --live https://<도메인>/`. 문제가 있으면 6의 연결을 빼고 다시 적용한다 | 원상 복구 |
| 8 | CI의 `s3 sync` + 캐시 무효화 단계를 `kkanari deploy`로 바꾼다 | — |
| 9 | 1~2주 뒤 루트의 옛 파일과 `/index.html`로 보내는 사용자 지정 오류 응답을 지운다 | — |

### 0단계를 빠뜨리면

`aws s3 sync dist s3://<버킷> --delete`는 `dist`에 없는 객체를 모두 지운다. 이관 중에 옛 파이프라인이 한 번만 돌아도 `releases/`가 통째로 사라진다. 6단계 이후라면 사이트가 죽는다. `doctor`가 CI 파일에서 이 패턴을 찾는다.

### 4단계에서 주의

첫 배포는 **지금 운영 중인 것과 같은 커밋**으로 한다. 6단계의 전환 순간에 사용자가 보는 내용이 바뀌지 않아야 문제가 생겼을 때 원인이 전환 자체인지 알 수 있다.

### 기존 배포를 건드리기 부담스러우면

같은 버킷을 보는 새 배포를 옆에 만들고 함수를 처음부터 붙여 임시 도메인으로 검증한다. 그다음 DNS만 옮긴다. 되돌리기는 DNS 원복이다.

## 관리 방식별

| 관리 방식 | 리소스 만들기 (1) | 전환 (6) | 되돌리기 |
|---|---|---|---|
| Terraform | 모듈 추가 후 apply | `function_association` 추가 후 apply | 블록 제거 후 apply |
| CloudFormation | `kkanari init --print` 템플릿의 리소스를 스택에 추가 | 배포 리소스에 연결 추가 | 연결 제거 |
| 없음 (콘솔) | `kkanari attach --prepare` | `kkanari attach` | `kkanari detach` |

### Terraform

```hcl
module "canary" {
  source = "github.com/<org>/kkanari//infra/terraform"   # 가칭. 배포처는 미정

  name         = "shop"
  bucket_name  = aws_s3_bucket.web.bucket
  routing_mode = "spa"

  github_oidc = { repository = "my-org/shop" }
}

resource "aws_cloudfront_distribution" "web" {
  # … 기존 설정 그대로 …
  default_cache_behavior {
    # … 기존 설정 그대로 …

    # 6단계에서 넣는다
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

설정 파일 채우기: `kkanari link --from-terraform ./infra --bucket <버킷> --distribution <id>`

모듈의 변수(`routing_mode`, `cookie_name`, `page_patterns` …)와 `kkanari.config.ts`의 `routing`·`sticky`는 같아야 한다. `kkanari doctor`가 배포된 함수에 박힌 값과 비교한다.

자세한 변수와 출력은 [infra/terraform/README.md](../infra/terraform/README.md)에 있다.

### 콘솔로 만든 환경

```bash
kkanari attach --prepare      # KVS와 함수 2개를 만든다. 배포는 건드리지 않는다
kkanari deploy                # 첫 릴리스 (stable)
kkanari attach                # 기본 동작에 함수 2개를 연결한다 (전환)
kkanari detach                # 연결을 뺀다 (되돌리기)
```

- `attach`는 바꾸기 전의 배포 설정을 `.kkanari/backup-<id>-<시각>.json`에 저장한다. `detach --restore <파일>`은 저장한 설정 전체로 되돌린다.
- `attach`는 stable 릴리스가 있고 stable 미러가 맞을 때만 진행한다. 빈 상태로 연결하는 사고를 막는다.
- `attach`는 배포 기본 동작의 오리진이 설정한 버킷(`provider.bucket`)인지 확인한다. 다르면 연결하지 않는다. 연결하면 릴리스가 없는 버킷으로 요청이 가서 사이트 전체가 403/404가 된다.
- **버킷 정책에 거부 규칙을 직접 넣는다.** 콘솔 환경은 `init` 템플릿이 없으므로, CloudFront가 `<prefix>/_canary/*`(진행 상태)와 `<prefix>/*/_release.json`(배포 기록)을 읽지 못하게 막는 Deny를 손으로 넣는다. 엣지 함수가 1차로 막지만, 함수 연결이 빠지거나 우회되면 이것이 남은 방어다. 예시는 [infra/terraform/README.md의 버킷 정책](../infra/terraform/README.md#버킷-정책)과 같은 내용을 콘솔의 JSON으로 옮기면 된다. `kkanari doctor`가 들어 있는지 확인한다.
- **IaC가 관리하는 배포에는 쓰지 않는다.** 다음 IaC 적용 때 연결이 지워지고, 모두가 루트의 옛 파일을 받는다. `attach`가 태그에서 IaC 흔적을 찾아 경고하지만 Terraform은 흔적을 남기지 않을 수 있다.
- 필요 권한: 함수·KVS 생성, `cloudfront:GetDistributionConfig`, `cloudfront:UpdateDistribution`. 일상 배포용 역할에는 주지 않는다.

## 기존 함수와 합치기

기본 동작의 viewer-request에 이미 함수가 있으면(www 리다이렉트, 인증, 헤더 처리) 하나로 합쳐야 한다. 이벤트 하나에 함수는 하나다.

지금은 자동으로 합쳐 주는 기능이 없다. 손으로 한다.

1. `infra/terraform/functions/viewer-request.js`(또는 `packages/edge/dist/functions/`)를 가져온다.
2. 파일 끝의 `handler`를 `canaryHandler`로 바꾼다.
3. 새 `handler`를 쓴다. 기존 로직이 응답을 직접 만들면(리다이렉트 등) 그대로 돌려주고, 아니면 `canaryHandler(event)`를 부른다.
4. 합친 코드가 10KB를 넘지 않는지 확인한다. 엣지 코드가 약 6KB라 여유는 4KB 정도다.
5. `"__CANARY_OPTIONS__"` 자리에 옵션 JSON을 넣는다 (모듈의 `edge_options` 출력).

```js
async function handler(event) {
  var req = event.request;
  // 기존 로직: www 없는 도메인으로 보내기
  if (req.headers.host.value.indexOf('www.') === 0) {
    return { statusCode: 301, statusDescription: 'Moved Permanently',
             headers: { location: { value: 'https://' + req.headers.host.value.slice(4) + req.uri } } };
  }
  return canaryHandler(event);
}
```

viewer-response도 같은 방식이다.

## 도입한 뒤 달라지는 것

| 전 | 후 |
|---|---|
| `aws s3 sync` + 캐시 무효화 | `kkanari deploy`. 무효화는 필요 없다 |
| 403/404 → `/index.html` 오류 응답으로 SPA 경로 처리 | 엣지 함수가 처리한다. 오류 응답은 지운다 |
| 루트에 `index.html`, `assets/` | `releases/<id>/` 아래에만 있다 |
| 롤백 = 옛 커밋을 다시 빌드해 배포 | `kkanari rollback` 또는 `kkanari revert` |

## 도구 버전을 올릴 때

엣지 함수 코드는 모듈 버전에 묶여 있다. 함수가 응답에 붙이는 `x-canary-proto` 값과 CLI가 기대하는 값이 다르면 `doctor`가 알린다. 모듈을 올려 함수를 다시 배포한 뒤 CLI를 올린다.
