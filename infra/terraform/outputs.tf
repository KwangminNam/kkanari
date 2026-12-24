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
  description = "kkanari canary에 필요한 IAM 정책(도구 폴더에 새 파일만 올린다). bucket_name이 없으면 null"
  value       = one(data.aws_iam_policy_document.deploy[*].json)
}

output "control_policy_json" {
  description = "set·rollback·finish 등에 필요한 IAM 정책(릴리스 파일은 쓰지 못한다). bucket_name이 없으면 null"
  value       = one(data.aws_iam_policy_document.control[*].json)
}

output "prune_policy_json" {
  description = "kkanari prune의 지우는 권한. 읽기는 control_policy_json에 있으므로 둘을 함께 붙인다. bucket_name이 없으면 null"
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

output "app" {
  description = "KVS 값에 적힌 앱 이름. kkanari.config.ts의 app에 넣는다"
  value       = local.app
}

output "edge_options" {
  description = "함수에 박힌 옵션. 디버깅용"
  value       = local.edge_options
  sensitive   = true
}

output "scheduler_function_name" {
  description = "자동 진행 Lambda의 이름. scheduler를 켜지 않았으면 null"
  value       = one(aws_lambda_function.scheduler[*].function_name)
}

output "alerts_topic_arn" {
  description = "알림과 알람이 가는 SNS 주제. scheduler를 켜지 않았으면 null"
  value       = one(aws_sns_topic.alerts[*].arn)
}
