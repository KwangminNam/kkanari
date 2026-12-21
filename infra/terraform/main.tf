# kkanari 엣지 구성: KVS 하나 + CloudFront Function 두 개 (+ 선택: IAM).
# 배포(distribution)와 버킷은 만들지 않는다. outputs의 함수 ARN을 직접 연결한다.

data "aws_partition" "current" {}

locals {
  # packages/edge의 EdgeOptions와 항목이 정확히 같아야 한다.
  # proto는 CLI가 맞춰 보는 버전이다. 손으로 바꾸지 않는다.
  edge_options = {
    proto            = 2
    key              = var.kvs_key
    prefix           = var.prefix
    routing          = var.routing_mode
    trailingSlash    = var.trailing_slash
    pagePatterns     = var.page_patterns
    alwaysStable     = var.always_stable
    cookie           = var.cookie_name
    maxAgeDays       = var.cookie_max_age_days
    secret           = random_id.secret.hex
    stableUserAgents = [for ua in var.stable_user_agents : lower(ua)]
  }

  placeholder = "\"__CANARY_OPTIONS__\""

  # 대상을 쓰지 않으면 segments 항목을 넣지 않는다 (CLI의 toEdgeOptions와 같은 모양, doctor 비교용).
  # 두 갈래가 모두 문자열이라 조건식의 타입이 맞는다
  function_options = length(var.segments) > 0 ? jsonencode(merge(local.edge_options, { segments = var.segments })) : jsonencode(local.edge_options)

  iam_enabled  = var.bucket_name != null
  bucket_arn   = var.bucket_name == null ? null : "arn:${data.aws_partition.current.partition}:s3:::${var.bucket_name}"
  oidc_enabled = var.github_oidc != null

  kvs_actions = [
    "cloudfront-keyvaluestore:DescribeKeyValueStore",
    "cloudfront-keyvaluestore:GetKey",
    "cloudfront-keyvaluestore:PutKey",
  ]
}

# 방문자 ID에 섞는 설치별 비밀값. 바뀌면 쿠키 없는 방문자의 버킷이 다시 섞인다.
resource "random_id" "secret" {
  byte_length = 16
}

# 값은 CLI가 쓴다(PutKey + IfMatch). 여기서 키·값을 관리하면 드리프트가 난다.
# AWS에 들어가는 comment·description은 ASCII로만 적는다 (IAM은 한글을 받지 않는다).
resource "aws_cloudfront_key_value_store" "this" {
  name    = "${var.name}-canary"
  comment = "kkanari channel state (${var.name}). Values are written by the kkanari CLI"
}

resource "aws_cloudfront_function" "viewer_request" {
  name    = "${var.name}-canary-viewer-request"
  runtime = "cloudfront-js-2.0"
  comment = "kkanari: rewrite to release folder (${var.name})"
  publish = true
  code    = replace(file("${path.module}/functions/viewer-request.js"), local.placeholder, local.function_options)

  key_value_store_associations = [aws_cloudfront_key_value_store.this.arn]
}

resource "aws_cloudfront_function" "viewer_response" {
  name    = "${var.name}-canary-viewer-response"
  runtime = "cloudfront-js-2.0"
  comment = "kkanari: visitor cookie and cache headers (${var.name})"
  publish = true
  code    = replace(file("${path.module}/functions/viewer-response.js"), local.placeholder, local.function_options)
}

# ───────────────────────── IAM 정책 문서 (bucket_name이 있을 때만) ─────────────────────────

# kkanari deploy
data "aws_iam_policy_document" "deploy" {
  count = local.iam_enabled ? 1 : 0

  statement {
    sid       = "ReadReleases"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/*"]
  }

  # 릴리스 폴더는 새 파일만 쓴다. If-None-Match 없는 쓰기(덮어쓰기)를 정책으로 막는다
  statement {
    sid       = "NewReleaseObjectsOnly"
    actions   = ["s3:PutObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/*"]

    condition {
      test     = "Null"
      variable = "s3:if-none-match"
      values   = ["false"]
    }
  }

  # 진행 상태와 stable 미러는 덮어써야 한다
  statement {
    sid     = "WriteStateAndMirror"
    actions = ["s3:PutObject"]
    resources = [
      "${local.bucket_arn}/${var.prefix}/_canary/*",
      "${local.bucket_arn}/${var.prefix}/_stable/*",
    ]
  }

  # 첫 배포처럼 deploy가 바로 promote할 때 stable 미러의 옛 파일을 치운다
  statement {
    sid       = "MirrorCleanup"
    actions   = ["s3:DeleteObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/_stable/*"]
  }

  statement {
    sid       = "ListReleases"
    actions   = ["s3:ListBucket"]
    resources = [local.bucket_arn]

    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["${var.prefix}/*"]
    }
  }

  statement {
    sid       = "ChannelState"
    actions   = local.kvs_actions
    resources = [aws_cloudfront_key_value_store.this.arn]
  }
  # guard가 CloudWatch 지표를 쓸 때 tick·watch가 읽는다. 리소스로 좁힐 수 없는 읽기 전용 권한이다
  statement {
    sid       = "ReadGuardMetrics"
    actions   = ["cloudwatch:GetMetricData"]
    resources = ["*"]
  }
}

# set, approve, promote, rollback, revert, pause, resume, tick, watch, status, list
# 릴리스 폴더에는 쓰지 못한다.
data "aws_iam_policy_document" "control" {
  count = local.iam_enabled ? 1 : 0

  statement {
    sid       = "ReadReleases"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/*"]
  }

  statement {
    sid     = "WriteStateAndMirror"
    actions = ["s3:PutObject"]
    resources = [
      "${local.bucket_arn}/${var.prefix}/_canary/*",
      "${local.bucket_arn}/${var.prefix}/_stable/*",
    ]
  }

  statement {
    sid       = "MirrorCleanup"
    actions   = ["s3:DeleteObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/_stable/*"]
  }

  statement {
    sid       = "ListReleases"
    actions   = ["s3:ListBucket"]
    resources = [local.bucket_arn]

    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["${var.prefix}/*"]
    }
  }

  statement {
    sid       = "ChannelState"
    actions   = local.kvs_actions
    resources = [aws_cloudfront_key_value_store.this.arn]
  }
  # guard가 CloudWatch 지표를 쓸 때 tick·watch가 읽는다. 리소스로 좁힐 수 없는 읽기 전용 권한이다
  statement {
    sid       = "ReadGuardMetrics"
    actions   = ["cloudwatch:GetMetricData"]
    resources = ["*"]
  }
}

# kkanari prune. 필요한 역할에만 따로 붙인다.
data "aws_iam_policy_document" "prune" {
  count = local.iam_enabled ? 1 : 0

  statement {
    sid       = "DeleteReleases"
    actions   = ["s3:DeleteObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/*"]
  }
}

# ───────────────────────── GitHub Actions 역할 (github_oidc가 있을 때만) ─────────────────────────

data "aws_iam_openid_connect_provider" "github" {
  count = local.oidc_enabled && try(var.github_oidc.oidc_provider_arn, null) == null ? 1 : 0
  url   = "https://token.actions.githubusercontent.com"
}

locals {
  oidc_provider_arn = local.oidc_enabled ? coalesce(
    try(var.github_oidc.oidc_provider_arn, null),
    one(data.aws_iam_openid_connect_provider.github[*].arn),
  ) : null

  github_repository = try(var.github_oidc.repository, "")
  github_deploy_ref = try(var.github_oidc.deploy_ref, "refs/heads/main")
}

data "aws_iam_policy_document" "deploy_trust" {
  count = local.oidc_enabled ? 1 : 0

  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [local.oidc_provider_arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    # 지정한 브랜치에서 돈 워크플로만
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${local.github_repository}:ref:${local.github_deploy_ref}"]
    }
  }
}

data "aws_iam_policy_document" "control_trust" {
  count = local.oidc_enabled ? 1 : 0

  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [local.oidc_provider_arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    # production 환경(승인자를 거는 수동 실행)과 kkanari-tick 환경(예약 실행)만 받는다.
    # "기본 브랜치의 아무 작업"을 허용하면 main에 머지된 다른 워크플로가 승인 없이 promote·rollback을 할 수 있다
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values = [
        "repo:${local.github_repository}:environment:production",
        "repo:${local.github_repository}:environment:kkanari-tick",
      ]
    }
  }
}

resource "aws_iam_role" "deploy" {
  count = local.oidc_enabled ? 1 : 0

  name               = "${var.name}-kkanari-deploy"
  description        = "kkanari: kkanari deploy (${var.name})"
  assume_role_policy = one(data.aws_iam_policy_document.deploy_trust[*].json)

  lifecycle {
    precondition {
      condition     = local.iam_enabled
      error_message = "github_oidc를 쓰려면 bucket_name도 줘야 한다."
    }
  }
}

resource "aws_iam_role_policy" "deploy" {
  count = local.oidc_enabled && local.iam_enabled ? 1 : 0

  name   = "kkanari-deploy"
  role   = aws_iam_role.deploy[0].id
  policy = data.aws_iam_policy_document.deploy[0].json
}

resource "aws_iam_role" "control" {
  count = local.oidc_enabled ? 1 : 0

  name               = "${var.name}-kkanari-control"
  description        = "kkanari: set, approve, promote, rollback, tick (${var.name})"
  assume_role_policy = one(data.aws_iam_policy_document.control_trust[*].json)

  lifecycle {
    precondition {
      condition     = local.iam_enabled
      error_message = "github_oidc를 쓰려면 bucket_name도 줘야 한다."
    }
  }
}

resource "aws_iam_role_policy" "control" {
  count = local.oidc_enabled && local.iam_enabled ? 1 : 0

  name   = "kkanari-control"
  role   = aws_iam_role.control[0].id
  policy = data.aws_iam_policy_document.control[0].json
}
