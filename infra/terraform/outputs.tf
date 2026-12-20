output "kvs_arn" {
  description = "kkanari.config.ts의 provider.kvsArn"
  value       = aws_cloudfront_key_value_store.this.arn
}

output "kvs_id" {
  description = "KeyValueStore ID"
  value       = aws_cloudfront_key_value_store.this.id
}

output "viewer_request_function_arn" {
  description = "기본 캐시 동작의 viewer-request에 연결한다"
  value       = aws_cloudfront_function.viewer_request.arn
}

output "viewer_response_function_arn" {
  description = "기본 캐시 동작의 viewer-response에 연결한다"
  value       = aws_cloudfront_function.viewer_response.arn
}

output "deploy_policy_json" {
  description = "kkanari deploy에 필요한 IAM 정책. bucket_name이 없으면 null"
  value       = one(data.aws_iam_policy_document.deploy[*].json)
}

output "control_policy_json" {
  description = "set·approve·promote·rollback·tick 등에 필요한 IAM 정책. bucket_name이 없으면 null"
  value       = one(data.aws_iam_policy_document.control[*].json)
}

output "prune_policy_json" {
  description = "kkanari prune에 추가로 필요한 IAM 정책. bucket_name이 없으면 null"
  value       = one(data.aws_iam_policy_document.prune[*].json)
}

output "deploy_role_arn" {
  description = "GitHub Actions 배포 역할. github_oidc가 없으면 null"
  value       = one(aws_iam_role.deploy[*].arn)
}

output "control_role_arn" {
  description = "GitHub Actions 제어 역할. github_oidc가 없으면 null"
  value       = one(aws_iam_role.control[*].arn)
}

output "not_found_page_path" {
  description = "custom_error_response의 response_page_path에 넣는다 (static 라우팅)"
  value       = "/${var.prefix}/_stable/404.html"
}

output "edge_options" {
  description = "함수에 박힌 옵션. 디버깅용"
  value       = local.edge_options
  sensitive   = true
}
