# kkanari 실측용 테스트 환경. 운영에 쓰지 않는다.
# 만든 뒤: terraform output → kkanari.config.ts / 다 쓰면 terraform destroy

terraform {
  required_version = ">= 1.3"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 5.80" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
}

provider "aws" {
  region = "ap-northeast-2"
  default_tags {
    tags = { Project = "fe-canary-poc", ManagedBy = "terraform" }
  }
}

data "aws_caller_identity" "me" {}

locals {
  name   = "fe-canary-poc"
  bucket = "fe-canary-poc-${data.aws_caller_identity.me.account_id}"
}

resource "aws_s3_bucket" "web" {
  bucket        = local.bucket
  force_destroy = true # 테스트 환경이라 destroy 때 객체째 지운다
}

resource "aws_s3_bucket_public_access_block" "web" {
  bucket                  = aws_s3_bucket.web.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

module "canary" {
  source      = "../../infra/terraform"
  name        = local.name
  bucket_name = aws_s3_bucket.web.bucket
  app         = "shop"
  # 실측용 대상 정의는 segments.auto.tfvars.json(gitignore)에 둔다. 사무실 IP 같은 값이 레포에 올라가지 않게
  segments = var.segments

  # 자동 진행. 실측할 때만 켠다(scheduler.auto.tfvars.json, gitignore). 사이트 주소는 이 배포의 것이다
  scheduler = merge(var.scheduler, { site_url = "https://${aws_cloudfront_distribution.web.domain_name}" })
}

variable "scheduler" {
  type    = any
  default = { enabled = false }
}

variable "attach" {
  type    = bool
  default = true
}

variable "segments" {
  type    = any
  default = {}
}

resource "aws_cloudfront_origin_access_control" "web" {
  name                              = local.name
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_distribution" "web" {
  enabled         = true
  comment         = "kkanari poc"
  price_class     = "PriceClass_200"
  is_ipv6_enabled = true

  origin {
    origin_id                = "s3"
    domain_name              = aws_s3_bucket.web.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.web.id
  }

  default_cache_behavior {
    target_origin_id       = "s3"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    cache_policy_id        = "658327ea-f89d-4fab-a63d-7e88639e58f6" # Managed-CachingOptimized

    # var.attach = false면 함수를 뗀다 (떼는 연습과 doctor --preflight 확인용)
    dynamic "function_association" {
      for_each = var.attach ? {
        "viewer-request"  = module.canary.viewer_request_function_arn
        "viewer-response" = module.canary.viewer_response_function_arn
      } : {}
      content {
        event_type   = function_association.key
        function_arn = function_association.value
      }
    }
  }

  # 평범한 SPA 호스팅 설정. 버킷 루트(사내 배포)가 쓴다. 없는 주소는 index.html로 답한다
  custom_error_response {
    error_code            = 403
    response_code         = 200
    response_page_path    = "/index.html"
    error_caching_min_ttl = 10
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }

  viewer_certificate { cloudfront_default_certificate = true }
}

data "aws_iam_policy_document" "bucket" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.web.arn}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.web.arn]
    }
  }
  statement {
    effect  = "Deny"
    actions = ["s3:GetObject"]
    resources = [
      "${aws_s3_bucket.web.arn}/_kk/_canary/*",
      "${aws_s3_bucket.web.arn}/_kk/*/_release.json",
    ]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.web.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "web" {
  bucket = aws_s3_bucket.web.id
  policy = data.aws_iam_policy_document.bucket.json
}

output "bucket" { value = aws_s3_bucket.web.bucket }
output "distribution_id" { value = aws_cloudfront_distribution.web.id }
output "distribution_domain_name" { value = aws_cloudfront_distribution.web.domain_name }
output "kvs_arn" { value = module.canary.kvs_arn }
output "viewer_request_function_arn" { value = module.canary.viewer_request_function_arn }
output "viewer_response_function_arn" { value = module.canary.viewer_response_function_arn }
output "deploy_policy_json" { value = module.canary.deploy_policy_json }
output "control_policy_json" { value = module.canary.control_policy_json }
