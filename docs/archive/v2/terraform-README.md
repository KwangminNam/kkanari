# kkanari Terraform 모듈

정적 프론트엔드 카나리 배포에 필요한 엣지 구성을 만든다. 이미 있는 CloudFront 배포에 함수 두 개를 연결하는 방식이다.

## 만드는 것

| 리소스 | 설명 |
| --- | --- |
| `aws_cloudfront_key_value_store` | 채널 상태(stable·canary·비율)를 담는 KVS. **컨테이너만** 만든다 |
| `aws_cloudfront_function` × 2 | `viewer-request`(KVS 연결), `viewer-response`. 런타임 `cloudfront-js-2.0`, 만들면서 바로 게시한다 |
| `random_id` | 방문자 ID에 섞는 설치별 비밀값 |
| IAM 정책 문서 3개 (`bucket_name`을 줄 때) | deploy, control, prune. JSON으로 내보내므로 원하는 역할에 붙인다 |
| IAM 역할 2개 (`github_oidc`를 줄 때) | GitHub Actions OIDC로 받는 배포·제어 역할 |

## 만들지 않는 것

- **CloudFront 배포, S3 버킷, OAC, 버킷 정책**: 쓰는 쪽 IaC가 소유한다. 이 모듈은 함수 ARN만 내보낸다.
- **KVS의 키·값**: `kkanari` CLI가 `PutKey` + `IfMatch`로 쓴다. Terraform으로 `aws_cloudfrontkeyvaluestore_key`를 만들면 배포할 때마다 드리프트가 난다. 만들지 않는다.
- **`<prefix>/*` 객체**: CLI가 올리고 지운다.

## 사용 예

```hcl
module "canary" {
  source = "github.com/<org>/kkanari//infra/terraform?ref=v0.1.0"

  name       = "shop"
  bucket_name = aws_s3_bucket.site.bucket

  # Next.js static export면 "static", Vite 같은 SPA면 "spa"(기본값)
  routing_mode = "spa"

  # 선택: GitHub Actions 역할까지 만든다
  github_oidc = {
    repository = "my-org/shop"
    # deploy_ref        = "refs/heads/main"
    # oidc_provider_arn = aws_iam_openid_connect_provider.github.arn  # 없으면 계정에서 찾는다
  }
}

# 관리형 캐시 정책 CachingOptimized. 쿠키를 캐시 키에 넣지 않는다
data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

resource "aws_cloudfront_distribution" "site" {
  enabled = true

  origin {
    origin_id                = "site"
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  default_cache_behavior {
    target_origin_id       = "site"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    cache_policy_id        = data.aws_cloudfront_cache_policy.optimized.id

    function_association {
      event_type   = "viewer-request"
      function_arn = module.canary.viewer_request_function_arn
    }

    function_association {
      event_type   = "viewer-response"
      function_arn = module.canary.viewer_response_function_arn
    }
  }

  # static 라우팅일 때만 (아래 "404 페이지" 참고)
  custom_error_response {
    error_code            = 403
    response_code         = 404
    response_page_path    = module.canary.not_found_page_path
    error_caching_min_ttl = 10
  }

  custom_error_response {
    error_code            = 404
    response_code         = 404
    response_page_path    = module.canary.not_found_page_path
    error_caching_min_ttl = 10
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}
```

`default_root_object`는 두지 않아도 된다. `/` 요청도 viewer-request 함수가 릴리스 폴더의 `index.html`로 바꾼다.

### 404 페이지 (static 라우팅)

`routing_mode = "static"`이면 없는 경로는 S3에 객체가 없다. OAC로 막힌 버킷은 이때 404가 아니라 403을 주므로 403과 404를 둘 다 `not_found_page_path`(`/<prefix>/_stable/404.html`)로 돌리고 응답 코드를 404로 맞춘다. 이 파일은 stable 릴리스의 `404.html`을 CLI가 promote 때마다 복사해 둔 것이다.

`spa` 라우팅에서는 확장자 없는 경로가 모두 `index.html`로 가므로 이 블록이 필요 없다. 넣으면 없는 자산 요청에도 HTML이 나가니 넣지 않는다.

### 캐시 정책: 쿠키를 캐시 키에 넣지 않는다

어느 릴리스를 줄지는 viewer-request 함수가 **주소를 바꿔서** 정한다. 캐시 키는 바뀐 주소(`/<prefix>/<릴리스>/...`)이므로 릴리스마다 따로 캐시된다. 캐시 정책에 쿠키를 넣으면 방문자마다 캐시가 갈려 적중률이 0에 가까워진다. 관리형 `CachingOptimized`를 쓰거나, 직접 만든다면 `cookies_config { cookie_behavior = "none" }`으로 둔다. 쿼리 문자열도 캐시 키에 넣을 이유가 없다(`?__canary=`는 함수가 처리하고 지운다).

### 버킷 정책

배포(OAC)에는 릴리스 폴더를 읽는 권한만 준다. `s3:ListBucket`을 주지 않으므로 없는 객체는 403이 된다(위 404 설정이 이를 처리한다).

```hcl
data "aws_iam_policy_document" "site_bucket" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.site.arn}/releases/*"] # <prefix>/*

    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.site.arn]
    }
  }

  # 진행 상태와 릴리스 메타데이터(배포한 사람·커밋)는 CloudFront로 나가지 않게 한다.
  # 엣지 함수도 막지만, 함수 연결이 빠졌을 때를 대비한다. CLI는 IAM 권한으로 읽으므로 영향이 없다
  statement {
    effect    = "Deny"
    actions   = ["s3:GetObject"]
    resources = [
      "${aws_s3_bucket.site.arn}/releases/_canary/*",
      "${aws_s3_bucket.site.arn}/releases/*/_release.json",
    ]

    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.site.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "site" {
  bucket = aws_s3_bucket.site.id
  policy = data.aws_iam_policy_document.site_bucket.json
}
```

`<prefix>/_canary/state.json`(진행 상태)도 이 범위에 들어가지만 viewer-request 함수가 방문자 요청을 막는다.

## IAM

`bucket_name`을 주면 정책 JSON 세 개가 나온다.

| output | 쓰는 명령 | 할 수 있는 일 |
| --- | --- | --- |
| `deploy_policy_json` | `kkanari deploy` | `<prefix>/*`에 올리고 읽기, `<prefix>/_stable/*` 삭제(미러 정리), 목록, KVS 읽고 쓰기 |
| `control_policy_json` | `set` `approve` `promote` `rollback` `revert` `pause` `resume` `tick` `watch` `status` `list` | `<prefix>/*` 읽기, `_canary/*`·`_stable/*`에만 쓰기, `_stable/*` 삭제, 목록, KVS 읽고 쓰기. **릴리스 폴더에는 쓰지 못한다** |
| `prune_policy_json` | `kkanari prune` | `<prefix>/*` 삭제. 필요한 역할에만 따로 붙인다 |

`github_oidc`를 주면 역할도 만든다.

- `deploy_role_arn`: `repo:<org/repo>:ref:<deploy_ref>`에서 돈 워크플로만 받을 수 있다.
- `control_role_arn`: `environment: production`을 거친 작업(수동 제어)과 `deploy_ref`에서 돈 작업(예약된 `kkanari tick`)이 받을 수 있다.

GitHub 저장소 변수 `KKANARI_DEPLOY_ROLE`, `KKANARI_CONTROL_ROLE`에 두 ARN을 넣으면 `kkanari init`이 만든 워크플로가 그대로 쓴다. 직접 만든 역할을 쓰려면 `github_oidc`를 빼고 정책 JSON만 붙인다.

```hcl
resource "aws_iam_role_policy" "prune" {
  name   = "canary-prune"
  role   = "my-maintenance-role"
  policy = module.canary.prune_policy_json
}
```

## 설정 파일에 연결하기

`terraform apply` 뒤에 output을 읽어 `kkanari.config.ts`의 `provider`를 채운다.

```sh
kkanari link --from-terraform ./infra
```

`./infra`는 이 모듈을 부른 루트 모듈 폴더다. `link`가 output을 읽을 수 있게 루트 모듈에서 다시 내보낸다.

```hcl
output "kvs_arn" {
  value = module.canary.kvs_arn
}

output "viewer_request_function_arn" {
  value = module.canary.viewer_request_function_arn
}

output "viewer_response_function_arn" {
  value = module.canary.viewer_response_function_arn
}
```

모듈 변수와 설정 파일은 서로 맞아야 한다. 어긋나면 `kkanari doctor`가 알려 준다.

| 모듈 변수 | `kkanari.config.ts` |
| --- | --- |
| `prefix` | `provider.prefix` |
| `kvs_key` | `provider.key` |
| `routing_mode`, `trailing_slash`, `page_patterns`, `always_stable` | `routing.mode`, `routing.trailingSlash`, `routing.pagePatterns`, `routing.alwaysStable` |
| `cookie_name`, `cookie_max_age_days`, `stable_user_agents` | `sticky.cookie`, `sticky.maxAgeDays`, `sticky.stableUserAgents` |

## 변수

| 이름 | 기본값 | 설명 |
| --- | --- | --- |
| `name` | (필수) | 리소스 이름 앞에 붙는 앱 이름 |
| `bucket_name` | `null` | 릴리스 버킷 이름. IAM을 만들 때만 필요하다 (ARN은 같은 apply에서 만드는 버킷이면 plan 때 정해지지 않아 받지 않는다) |
| `prefix` | `"releases"` | 릴리스 폴더 접두어 |
| `kvs_key` | `"state"` | KVS 키 이름 |
| `routing_mode` | `"spa"` | `"spa"` 또는 `"static"` |
| `trailing_slash` | `false` | static 모드에서 `/a` → `/a/index.html` |
| `page_patterns` | `[]` | 확장자가 있어도 페이지로 볼 경로 glob |
| `always_stable` | `["/robots.txt", "/sitemap*.xml", "/.well-known/**"]` | 항상 stable에서 주는 경로 glob |
| `cookie_name` | `"__cv"` | 방문자 쿠키 이름 |
| `cookie_max_age_days` | `30` | 쿠키 유지 기간(일) |
| `stable_user_agents` | 주요 검색·미리보기 봇 | 항상 stable로 보낼 User-Agent 부분 문자열 |
| `github_oidc` | `null` | `{ repository, deploy_ref?, oidc_provider_arn? }` |

## Outputs

`kvs_arn`, `kvs_id`, `viewer_request_function_arn`, `viewer_response_function_arn`, `deploy_policy_json`, `control_policy_json`, `prune_policy_json`, `deploy_role_arn`, `control_role_arn`, `not_found_page_path`, `edge_options`(sensitive, 디버깅용. `terraform output -json edge_options`).

## 업그레이드

1. 모듈 버전(`?ref=`)과 `@kkanari/cli` 버전을 **같은 릴리스로** 올린다.
2. `terraform apply`. `functions/*.js`가 바뀌었으면 함수 두 개가 다시 게시된다. KVS와 비밀값은 그대로라 방문자 배정이 유지된다.
3. `kkanari doctor`로 확인한다.

함수 코드에는 프로토콜 버전(`proto`)이 박혀 있다. KVS 값의 형식이 바뀌는 릴리스에서는 이 숫자가 올라가고, CLI는 배포된 함수의 `proto`가 자기 것과 다르면 쓰기를 거부한다. 모듈만 올리거나 CLI만 올린 상태로 배포가 깨지는 일을 막기 위해서다.

`functions/*.js`는 `packages/edge` 빌드가 만든 파일이다. 손으로 고치지 않는다.
