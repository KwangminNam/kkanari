# kkanari Terraform 모듈

이미 있는 S3 + CloudFront 사이트에 카나리 배포에 필요한 것을 더한다. 붙이는 전체 순서는 [docs/adoption.md](../../docs/adoption.md)에 있다.

## 요금

계속 나가는 비용은 **KVS API 호출**(1,000번에 1달러, 2026-12-22 확인)뿐이다. 스케줄러를 1분마다 돌릴 때, 앱 하나 기준이다.

| 상황 | KVS API 요금 |
| --- | --- |
| 카나리가 없는 달 | 0달러 |
| 카나리가 나가는 하루 | 약 0.6달러 (유효 시간을 10분마다 늘리는 쓰기) |
| `site_url`이 없거나 `public_status`를 껐을 때 | 카나리가 없어도 한 달 약 43달러, 카나리 중 하루 약 3.5달러 |

함수 실행은 요청 100만 건에 0.13달러다(요청 함수 + KVS 읽기). Lambda, 스케줄, 알람 두 개는 무료 범위 안이다. 리전과 요금제에 따라 다를 수 있다. `kkanari doctor`가 지금 설정의 예상 요금을 보여 준다.

**뗄 때는 스케줄러부터 끈다.** 함수만 떼고 스케줄러를 남기면 분마다 KVS API를 부른다([adoption.md](../../docs/adoption.md)의 "떼기").

## 만드는 것

| 자원 | 설명 |
| --- | --- |
| `aws_cloudfront_key_value_store`와 첫 값 | 지금 상태(카나리 ID, 비율, 만료)를 담는다. 첫 값("카나리 없음")만 넣고, 그 뒤로는 CLI가 쓴다 |
| `aws_cloudfront_function` × 2 | `viewer-request`(KVS 연결), `viewer-response`. 만들면서 바로 게시한다 |
| `random_id` | 방문자 ID에 섞는 설치별 비밀값 |
| IAM 정책 문서 3개 (`bucket_name`을 줄 때) | 배포용, 조작용, 정리용. JSON으로 내보내므로 원하는 역할에 붙인다 |
| IAM 역할 2개 (`github_oidc`를 줄 때) | GitHub Actions가 OIDC로 맡는 배포·조작 역할 |
| 스케줄러 (`scheduler.enabled`일 때) | Lambda, 1분 스케줄, SNS 주제, CloudWatch 알람 두 개, 역할 |

## 만들지 않는 것

- **CloudFront 배포, S3 버킷, 버킷 정책.** 쓰는 쪽이 가지고 있다. 이 모듈은 함수 ARN만 내보내고, 연결은 쓰는 쪽이 한다.
- **버킷 루트의 파일.** 사내 배포가 올린다. 이 모듈이 만드는 정책은 루트에 쓰지 못한다.
- **`<prefix>/` 아래의 파일.** CLI가 올린다.

## 사용 예

```hcl
module "canary" {
  source      = "github.com/KwangminNam/kkanari//infra/terraform?ref=next"
  name        = "shop"
  app         = "shop"
  bucket_name = aws_s3_bucket.web.bucket
}

# 기본 캐시 동작에 연결한다
resource "aws_cloudfront_distribution" "web" {
  # …
  default_cache_behavior {
    # …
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

버킷 정책에는 내부 파일을 막는 Deny를 넣는다([adoption.md](../../docs/adoption.md)의 2단계).

**캐시 정책은 쿠키를 캐시 키에 넣지 않는 것을 쓴다**(예: `Managed-CachingOptimized`). 함수가 캐시보다 먼저 돌아 주소를 바꾸므로 쿠키로 캐시를 나눌 필요가 없다. 넣으면 방문자마다 캐시가 따로 생긴다.

## 변수

| 이름 | 기본값 | 설명 |
| --- | --- | --- |
| `name` | (필수) | 자원 이름 앞에 붙는다. 예: `shop` → `shop-canary-viewer-request` |
| `app` | `name` | 앱 이름. 설정의 `app`과 같아야 한다 |
| `bucket_name` | `null` | 사이트 버킷 이름. IAM 정책과 스케줄러를 만들 때 필요하다 |
| `prefix` | `"_kk"` | 버킷 안의 도구 폴더. 설정의 `provider.prefix`와 같아야 한다 |
| `kvs_key` | `"state"` | KVS 키 이름. 설정의 `provider.key`와 같아야 한다. |
| `public_status` | `true` | `/<prefix>/_canary/now`로 지금 상태를 공개할지. 끄면 KVS API 요금이 늘어난다 |
| `page_patterns` | `[]` | 확장자가 있어도 화면으로 볼 주소 glob |
| `always_stable` | `["/robots.txt", "/sitemap*.xml", "/.well-known/**"]` | 항상 버킷 루트에서 주는 주소 glob |
| `cookie_name` | `"__cv"` | 방문자 쿠키 이름. 고정 쿠키는 `<이름>_pin` |
| `cookie_max_age_days` | `30` | 방문자 쿠키 유지 기간(일) |
| `stable_user_agents` | 주요 검색·미리보기 봇 | 항상 사내 배포를 받을 User-Agent 부분 문자열. `[]`면 끈다 |
| `segments` | `{}` | 대상 정의. 설정의 `segments`와 같아야 한다(`doctor`가 비교한다) |
| `github_oidc` | `null` | `{ repository, deploy_ref?, oidc_provider_arn? }`. 주면 GitHub Actions 역할을 만든다 |
| `scheduler` | 꺼짐 | 아래 |

설정 파일과 이 모듈의 값이 서로 다르면 엣지 함수와 CLI가 다르게 판단한다. `kkanari doctor`가 함수에 들어간 값과 설정을 비교한다.

## 스케줄러

터미널 없이 일정대로 올리고, 지표가 나쁘면 롤백하고, 유효 시간을 늘린다.

```hcl
scheduler = {
  enabled  = true
  site_url = "https://shop.example.com"   # 없으면 KVS API를 분마다 부른다(카나리가 없어도 한 달 약 43달러). 그래서 필수다
  email    = "oncall@example.com"         # 구독 확인 메일의 링크를 눌러야 온다
  metrics  = { type = "http", url = "https://metrics.internal/kkanari", headersEnv = { Authorization = "METRICS_TOKEN" } }
  secrets  = { METRICS_TOKEN = "/shop/metrics-token" }   # SSM 파라미터의 이름. 값은 받지 않는다
}
```

| 칸 | 기본값 | 설명 |
| --- | --- | --- |
| `enabled` | `false` | |
| `site_url` | | 사이트 주소. Lambda가 엣지의 상태 주소를 먼저 읽는다 |
| `email` | | 알림과 알람을 받을 주소 |
| `interval_minutes` | `1` | 몇 분마다 돌지 |
| `metrics` | | 지표 연결. 설정의 `guard.provider`와 같은 모양. `custom`은 쓸 수 없다 |
| `secrets` | `{}` | `{ 환경변수 이름 = SSM 파라미터 이름 }` |
| `log_retention_days` | `14` | |
| `allow_kvs_polling` | `false` | `site_url` 없이(또는 `public_status = false`로) 켜려면 명시해야 한다 |

알람은 두 개다. Lambda 오류가 5분에 3번 이상일 때, 그리고 10분 동안 한 번도 돌지 않았을 때다. 둘 다 SNS 주제로 간다.

Lambda 코드(`scheduler/index.mjs`)는 `packages/scheduler` 빌드가 만든 파일이다. 손으로 고치지 않는다.

## 출력

| 이름 | 설명 |
| --- | --- |
| `kvs_arn`, `kvs_id` | 설정의 `provider.kvsArn`에 넣는다 |
| `viewer_request_function_arn`, `viewer_response_function_arn` | 기본 캐시 동작에 연결한다 |
| `deploy_policy_json` | `kkanari canary`에 필요한 정책. `_kk/` 아래에 새 파일만 올릴 수 있다 |
| `control_policy_json` | `set`, `rollback`, `finish`, `approve` 등에 필요한 정책. 릴리스 파일은 쓰지 못한다 |
| `prune_policy_json` | 옛 릴리스를 지울 때 추가로 필요한 정책 |
| `deploy_role_arn`, `control_role_arn` | GitHub Actions 역할. `github_oidc`가 없으면 `null` |
| `app` | KVS 값에 적힌 앱 이름 |
| `edge_options` | 함수에 들어간 옵션. 디버깅용 |
| `scheduler_function_name`, `alerts_topic_arn` | 스케줄러를 켜지 않았으면 `null` |

`deploy_policy_json`과 `control_policy_json`만 붙인 역할로 실제 배포가 되는 것을 확인했다. 역할의 임시 자격은 **지역 STS 주소**에서 받아야 한다([adoption.md](../../docs/adoption.md)의 "권한").

## 올릴 때

1. 모듈 버전(`?ref=`)과 `@kkanari/cli` 버전을 같은 릴리스로 올린다.
2. `terraform apply`. 함수 코드가 바뀌었으면 두 함수가 다시 게시된다. KVS와 비밀값은 그대로라 방문자 배정이 유지된다.
3. `kkanari doctor`로 함수와 설정이 맞는지 확인한다.

`functions/*.js`는 `packages/edge` 빌드가 만든 파일이다. 손으로 고치지 않는다.
