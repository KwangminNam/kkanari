# kkanari 엣지 구성: KVS 하나 + CloudFront Function 두 개 (+ 선택: IAM).
# 배포(distribution)와 버킷은 만들지 않는다. outputs의 함수 ARN을 직접 연결한다.

data "aws_partition" "current" {}

locals {
  # packages/edge의 EdgeOptions와 항목이 정확히 같아야 한다.
  # proto는 CLI가 맞춰 보는 버전이다. 손으로 바꾸지 않는다.
  edge_options = {
    proto  = 3
    key    = var.kvs_key
    prefix = var.prefix
    # 설정 확인값. CLI의 configId()와 같은 식이다: sha256("<앱>|<KVS ARN>|<키>")의 앞 8자
    id               = substr(sha256("${local.app}|${aws_cloudfront_key_value_store.this.arn}|${var.kvs_key}"), 0, 8)
    now              = var.public_status
    pagePatterns     = var.page_patterns
    alwaysStable     = var.always_stable
    cookie           = var.cookie_name
    maxAgeDays       = var.cookie_max_age_days
    secret           = random_id.secret.hex
    stableUserAgents = [for ua in var.stable_user_agents : lower(ua)]
  }

  app         = var.app == null ? var.name : var.app
  placeholder = "\"__CANARY_OPTIONS__\""

  # 쓰지 않는 항목(segments, files)은 넣지 않는다 (CLI의 toEdgeOptions와 같은 모양, doctor 비교용).
  # for 식으로 걸러 낸다. 조건식의 두 갈래에 모양이 다른 객체를 두면 타입이 맞지 않는다
  function_options = jsonencode(merge(
    local.edge_options,
    { for k, v in { files = var.files } : k => v if length(v) > 0 },
    { for k, v in { segments = var.segments } : k => v if length(v) > 0 },
  ))

  # 사내 배포가 바꾸는 파일. canary, finish, doctor가 읽는다. 화면을 나누면 index.html, 고정 주소 파일을 나누면 그 파일들이다
  root_file_arns = var.bucket_name == null ? [] : (length(var.files) > 0 ? [for f in var.files : "arn:${data.aws_partition.current.partition}:s3:::${var.bucket_name}${f}"] : ["arn:${data.aws_partition.current.partition}:s3:::${var.bucket_name}/index.html"])

  iam_enabled  = var.bucket_name != null
  bucket_arn   = var.bucket_name == null ? null : "arn:${data.aws_partition.current.partition}:s3:::${var.bucket_name}"
  oidc_enabled = var.github_oidc != null

  kvs_actions = [
    "cloudfront-keyvaluestore:DescribeKeyValueStore",
    "cloudfront-keyvaluestore:GetKey",
    # 두 키(상태와 진행 상태)를 한 번에 쓴다
    "cloudfront-keyvaluestore:UpdateKeys",
  ]
}

# 방문자 ID에 섞는 설치별 비밀값. 바뀌면 쿠키 없는 방문자의 버킷이 다시 섞인다.
resource "random_id" "secret" {
  byte_length = 16
}

# 값은 CLI가 쓴다(UpdateKeys + IfMatch).
# AWS에 들어가는 comment·description은 ASCII로만 적는다 (IAM은 한글을 받지 않는다).
resource "aws_cloudfront_key_value_store" "this" {
  name    = "${var.name}-canary"
  comment = "kkanari channel state (${var.name}). Values are written by the kkanari CLI"
}

# 처음의 "카나리 없음" 값. 키가 있어야 CLI가 "설정이 맞다"는 것을 알고(없으면 확인하지 못했다고 한다),
# 상태 주소(_canary/now)가 null 대신 카나리 없음을 돌려준다. 만든 뒤의 값은 CLI가 바꾸므로 따라가지 않는다
resource "aws_cloudfrontkeyvaluestore_key" "state" {
  key_value_store_arn = aws_cloudfront_key_value_store.this.arn
  key                 = var.kvs_key
  value               = jsonencode({ v = 2, c = null, w = 0, x = "", p = [], e = null, a = local.app, r = 0 })

  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_cloudfrontkeyvaluestore_key" "run" {
  key_value_store_arn = aws_cloudfront_key_value_store.this.arn
  key                 = "${var.kvs_key}.run"
  value               = jsonencode({ v = 1, r = 0 })

  lifecycle {
    ignore_changes = [value]
  }

  # 같은 저장소에 동시에 쓰면 ETag가 겹쳐 거절된다
  depends_on = [aws_cloudfrontkeyvaluestore_key.state]
}

resource "aws_cloudfront_function" "viewer_request" {
  name    = "${var.name}-canary-viewer-request"
  runtime = "cloudfront-js-2.0"
  comment = "kkanari: send chosen visitors to the canary release (${var.name})"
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

# kkanari canary (올리고 시작한다)
data "aws_iam_policy_document" "deploy" {
  count = local.iam_enabled ? 1 : 0

  statement {
    sid       = "ReadToolFolder"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/*"]
  }

  # 버킷 루트는 읽기만 한다. 사내 배포가 있었는지 index.html의 ETag로 본다
  statement {
    sid       = "ReadRootIndex"
    actions   = ["s3:GetObject"]
    resources = local.root_file_arns
  }

  # 새 파일만 쓴다. If-None-Match 없는 쓰기(덮어쓰기)를 정책으로 막는다. 지우는 권한은 없다
  statement {
    sid       = "NewObjectsOnly"
    actions   = ["s3:PutObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/*"]

    condition {
      test     = "Null"
      variable = "s3:if-none-match"
      values   = ["false"]
    }
  }

  # 폴더 조건을 붙이지 않는다. 붙이면 없는 파일에 404가 아니라 403이 와서 "아직 없음"과 "권한 없음"을 구분하지 못한다
  statement {
    sid       = "List"
    actions   = ["s3:ListBucket"]
    resources = [local.bucket_arn]
  }

  statement {
    sid       = "ChannelState"
    actions   = local.kvs_actions
    resources = [aws_cloudfront_key_value_store.this.arn]
  }
}

# set, rollback, finish, status, history. 릴리스 파일은 쓰지 못한다 (fast_rollback을 켜면 롤백할 때 첫 화면을 사내 배포의 것으로 덮어쓰는 것만 예외)
data "aws_iam_policy_document" "control" {
  count = local.iam_enabled ? 1 : 0

  statement {
    sid       = "ReadToolFolder"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/*"]
  }

  statement {
    sid       = "ReadRootIndex"
    actions   = ["s3:GetObject"]
    resources = local.root_file_arns
  }

  # 이력만 쓴다. 한 건에 파일 하나라 덮어쓰지 않는다
  statement {
    sid       = "WriteHistory"
    actions   = ["s3:PutObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/_canary/*"]

    condition {
      test     = "Null"
      variable = "s3:if-none-match"
      values   = ["false"]
    }
  }

  # 빠른 롤백 (선택, var.fast_rollback): 릴리스의 첫 화면을 버킷 루트의 index.html로 덮어쓴다. 그것만 된다.
  # 일반 업로드와 다른 원본의 복사는 조건에 걸리지 않아 거절된다 (실제 AWS에서 확인, docs/fast-rollback.md)
  dynamic "statement" {
    for_each = var.fast_rollback ? [1] : []
    content {
      sid       = "RestoreEntryFromRoot"
      actions   = ["s3:PutObject"]
      resources = ["${local.bucket_arn}/${var.prefix}/*/index.html"]

      condition {
        test     = "StringEquals"
        variable = "s3:x-amz-copy-source"
        values   = ["${var.bucket_name}/index.html"]
      }
    }
  }

  # 위 허용만으로는 내용은 못 바꿔도 Content-Type을 바꿔 화면을 깨뜨릴 수 있다. 복사는 원본 그대로만 한다
  dynamic "statement" {
    for_each = var.fast_rollback ? [1] : []
    content {
      sid       = "CopyAsIsOnly"
      effect    = "Deny"
      actions   = ["s3:PutObject"]
      resources = ["${local.bucket_arn}/*"]

      condition {
        test     = "StringEquals"
        variable = "s3:x-amz-metadata-directive"
        values   = ["REPLACE"]
      }
    }
  }

  dynamic "statement" {
    for_each = var.fast_rollback ? [1] : []
    content {
      sid       = "NoRedirect"
      effect    = "Deny"
      actions   = ["s3:PutObject"]
      resources = ["${local.bucket_arn}/*"]

      condition {
        test     = "Null"
        variable = "s3:x-amz-website-redirect-location"
        values   = ["false"]
      }
    }
  }

  # `*`는 `/`도 맞춘다. 복사는 릴리스 폴더 바로 아래의 index.html에만 한다 (이력 쓰기는 복사가 아니라서 막지 않는다)
  dynamic "statement" {
    for_each = var.fast_rollback ? [1] : []
    content {
      sid       = "CopyOneLevelOnly"
      effect    = "Deny"
      actions   = ["s3:PutObject"]
      resources = ["${local.bucket_arn}/${var.prefix}/*/*/index.html", "${local.bucket_arn}/${var.prefix}/_canary/*"]

      condition {
        test     = "Null"
        variable = "s3:x-amz-copy-source"
        values   = ["false"]
      }
    }
  }

  statement {
    sid       = "List"
    actions   = ["s3:ListBucket"]
    resources = [local.bucket_arn]
  }

  statement {
    sid       = "ChannelState"
    actions   = local.kvs_actions
    resources = [aws_cloudfront_key_value_store.this.arn]
  }
}

# kkanari prune. 지우는 권한만 들어 있다. 읽기(KVS, 목록, 릴리스 정보)는 control 정책에 있으므로 둘을 함께 붙인다.
data "aws_iam_policy_document" "prune" {
  count = local.iam_enabled ? 1 : 0

  statement {
    sid       = "DeleteReleases"
    actions   = ["s3:DeleteObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/*"]
  }

  # 폴더의 주인 기록과 이력은 prune이 지우지 않는다. 지울 수 없게 한다
  statement {
    sid       = "KeepOwnerAndHistory"
    effect    = "Deny"
    actions   = ["s3:DeleteObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/_canary/*"]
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
    # "기본 브랜치의 아무 작업"을 허용하면 main에 머지된 다른 워크플로가 승인 없이 비율을 올리거나 끝낼 수 있다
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
  description        = "kkanari: set, rollback, finish (${var.name})"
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
