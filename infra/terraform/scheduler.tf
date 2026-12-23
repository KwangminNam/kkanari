# 자동 진행: EventBridge Scheduler → Lambda → tick.
# 단계 올리기, 지표가 나쁘면 롤백, 유효 시간 연장을 터미널 없이 돌린다.
#
# 요금. KVS API는 함수 밖에서 부르면 1,000번에 1달러다. 그래서 Lambda는 먼저 사이트의 상태 주소
# (/<prefix>/_canary/now)를 보고, 카나리가 없으면 KVS API를 부르지 않는다. site_url이 없으면 그럴 수 없어
# 1분마다 읽게 되고 카나리가 없어도 한 달 약 43달러가 든다(카나리 중에는 하루 약 3.5달러). 그래서 site_url 없이 켜려면 allow_kvs_polling을 따로 켜야 한다.

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  scheduler_enabled = var.scheduler.enabled
  scheduler_name    = "${var.name}-canary-tick"
  scheduler_secrets = var.scheduler.secrets
}

data "archive_file" "scheduler" {
  count       = local.scheduler_enabled ? 1 : 0
  type        = "zip"
  source_file = "${path.module}/scheduler/index.mjs"
  output_path = "${path.module}/.build/${local.scheduler_name}.zip"
}

resource "aws_sns_topic" "alerts" {
  count = local.scheduler_enabled ? 1 : 0
  name  = "${var.name}-canary-alerts"
}

# 구독 확인 메일의 링크를 눌러야 알림이 온다
resource "aws_sns_topic_subscription" "email" {
  count     = local.scheduler_enabled && var.scheduler.email != null ? 1 : 0
  topic_arn = aws_sns_topic.alerts[0].arn
  protocol  = "email"
  endpoint  = var.scheduler.email
}

resource "aws_cloudwatch_log_group" "scheduler" {
  count             = local.scheduler_enabled ? 1 : 0
  name              = "/aws/lambda/${local.scheduler_name}"
  retention_in_days = var.scheduler.log_retention_days
}

data "aws_iam_policy_document" "scheduler_assume" {
  count = local.scheduler_enabled ? 1 : 0

  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

# 제어 역할과 같은 범위다. 릴리스 파일은 쓰지 못하고, 버킷 루트에는 아무것도 쓰지 못한다
data "aws_iam_policy_document" "scheduler" {
  count = local.scheduler_enabled ? 1 : 0

  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.scheduler[0].arn}:*"]
  }

  statement {
    sid       = "ChannelState"
    actions   = local.kvs_actions
    resources = [aws_cloudfront_key_value_store.this.arn]
  }

  statement {
    sid       = "ReadToolFolder"
    actions   = ["s3:GetObject"]
    resources = ["${local.bucket_arn}/${var.prefix}/*"]
  }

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

  statement {
    sid       = "List"
    actions   = ["s3:ListBucket"]
    resources = [local.bucket_arn]
  }

  statement {
    sid       = "Notify"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alerts[0].arn]
  }

  # 지표 공급자가 cloudwatch일 때만 붙인다. 이 동작은 리소스를 좁힐 수 없어서, 쓰지 않는 팀에는 주지 않는다
  dynamic "statement" {
    for_each = try(var.scheduler.metrics.type, null) == "cloudwatch" ? [1] : []
    content {
      sid       = "ReadMetrics"
      actions   = ["cloudwatch:GetMetricData"]
      resources = ["*"]
    }
  }

  dynamic "statement" {
    for_each = length(local.scheduler_secrets) > 0 ? [1] : []
    content {
      sid     = "ReadSecrets"
      actions = ["ssm:GetParameters"]
      resources = [
        for name in values(local.scheduler_secrets) :
        "arn:${data.aws_partition.current.partition}:ssm:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:parameter/${trimprefix(name, "/")}"
      ]
    }
  }
}

resource "aws_iam_role" "scheduler" {
  count              = local.scheduler_enabled ? 1 : 0
  name               = "${local.scheduler_name}-lambda"
  description        = "kkanari automatic progression (${var.name}). Reads and writes the channel state, cannot write release files"
  assume_role_policy = data.aws_iam_policy_document.scheduler_assume[0].json
}

resource "aws_iam_role_policy" "scheduler" {
  count  = local.scheduler_enabled ? 1 : 0
  name   = "tick"
  role   = aws_iam_role.scheduler[0].id
  policy = data.aws_iam_policy_document.scheduler[0].json
}

resource "aws_lambda_function" "scheduler" {
  count            = local.scheduler_enabled ? 1 : 0
  function_name    = local.scheduler_name
  description      = "kkanari tick (${var.name}): advance, roll back, renew the lease"
  role             = aws_iam_role.scheduler[0].arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  filename         = data.archive_file.scheduler[0].output_path
  source_code_hash = data.archive_file.scheduler[0].output_base64sha256
  # 지표 조회가 10초 제한이다. 그보다 넉넉히 둔다
  timeout     = 45
  memory_size = 256

  environment {
    variables = merge(
      {
        KKANARI_APP       = local.app
        KKANARI_BUCKET    = var.bucket_name
        KKANARI_KVS_ARN   = aws_cloudfront_key_value_store.this.arn
        KKANARI_KEY       = var.kvs_key
        KKANARI_PREFIX    = var.prefix
        KKANARI_TOPIC_ARN = aws_sns_topic.alerts[0].arn
        NODE_OPTIONS      = "--no-warnings"
      },
      # 상태 주소를 껐으면 사이트 주소를 주지 않는다. 그러면 Lambda가 매번 KVS API로 읽는다
      var.scheduler.site_url != null && var.public_status ? { KKANARI_SITE_URL = var.scheduler.site_url } : {},
      var.scheduler.metrics != null ? { KKANARI_METRICS = jsonencode(var.scheduler.metrics) } : {},
      length(local.scheduler_secrets) > 0 ? { KKANARI_SECRETS = jsonencode(local.scheduler_secrets) } : {},
    )
  }

  depends_on = [aws_cloudwatch_log_group.scheduler, aws_iam_role_policy.scheduler]

  lifecycle {
    precondition {
      condition     = var.bucket_name != null
      error_message = "scheduler를 켜려면 bucket_name이 필요하다."
    }
    precondition {
      condition     = (var.scheduler.site_url != null && var.public_status) || var.scheduler.allow_kvs_polling
      error_message = "scheduler.site_url이 없거나 public_status가 꺼져 있으면 Lambda가 1분마다 KVS API를 부른다(카나리가 없어도 한 달 약 43달러, 카나리 중에는 하루 약 3.5달러). 사이트 주소를 넣거나, 그 요금을 알고 쓰는 것이면 scheduler.allow_kvs_polling = true를 준다."
    }
  }
}

# 1분 뒤에 다음 실행이 온다. 실패한 실행을 다시 돌리지 않는다
resource "aws_lambda_function_event_invoke_config" "scheduler" {
  count                  = local.scheduler_enabled ? 1 : 0
  function_name          = aws_lambda_function.scheduler[0].function_name
  maximum_retry_attempts = 0
}

data "aws_iam_policy_document" "schedule_assume" {
  count = local.scheduler_enabled ? 1 : 0

  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "schedule" {
  count = local.scheduler_enabled ? 1 : 0

  statement {
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.scheduler[0].arn]
  }
}

resource "aws_iam_role" "schedule" {
  count              = local.scheduler_enabled ? 1 : 0
  name               = "${local.scheduler_name}-schedule"
  description        = "Lets EventBridge Scheduler invoke the kkanari tick function (${var.name})"
  assume_role_policy = data.aws_iam_policy_document.schedule_assume[0].json
}

resource "aws_iam_role_policy" "schedule" {
  count  = local.scheduler_enabled ? 1 : 0
  name   = "invoke"
  role   = aws_iam_role.schedule[0].id
  policy = data.aws_iam_policy_document.schedule[0].json
}

# 고정 스케줄 하나. 배포마다 만들고 지우지 않는다
resource "aws_scheduler_schedule" "tick" {
  count               = local.scheduler_enabled ? 1 : 0
  name                = local.scheduler_name
  description         = "kkanari tick (${var.name})"
  schedule_expression = var.scheduler.interval_minutes == 1 ? "rate(1 minute)" : "rate(${var.scheduler.interval_minutes} minutes)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.scheduler[0].arn
    role_arn = aws_iam_role.schedule[0].arn

    retry_policy {
      maximum_retry_attempts = 0
    }
  }
}

# Lambda가 멈추면 자동 롤백도, Lambda가 보내는 알림도 함께 멈춘다. 그래서 AWS가 밖에서 본다.
# 롤백은 실패가 아니라서(정상 종료) 이 알람에 걸리지 않는다
resource "aws_cloudwatch_metric_alarm" "scheduler_errors" {
  count               = local.scheduler_enabled ? 1 : 0
  alarm_name          = "${local.scheduler_name}-errors"
  alarm_description   = "kkanari tick failed 3 or more times in 5 minutes (${var.name}). Automatic rollback and lease renewal may not be working"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.scheduler[0].function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 3
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
  ok_actions          = [aws_sns_topic.alerts[0].arn]
}

# 데이터가 없는 것도 이상으로 본다. 기본값(missing)이면 아예 실행되지 않을 때 울리지 않는다
resource "aws_cloudwatch_metric_alarm" "scheduler_silent" {
  count               = local.scheduler_enabled ? 1 : 0
  alarm_name          = "${local.scheduler_name}-not-running"
  alarm_description   = "kkanari tick has not run for 10 minutes (${var.name}). A live canary turns itself off when its lease runs out"
  namespace           = "AWS/Lambda"
  metric_name         = "Invocations"
  dimensions          = { FunctionName = aws_lambda_function.scheduler[0].function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
  ok_actions          = [aws_sns_topic.alerts[0].arn]
}
