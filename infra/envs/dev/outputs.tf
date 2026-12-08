output "vpc_id" { value = module.network.vpc_id }
output "ecr_urls" { value = module.ecr.repository_urls }
output "sns_topic_arn" { value = module.messaging.sns_topic_arn }
output "sqs_queue_url" { value = module.messaging.sqs_queue_url }
output "cognito_user_pool_id" { value = module.auth.user_pool_id }
output "cognito_app_client_id" { value = module.auth.app_client_id }
output "rds_endpoint" {
  value = var.enable_rds ? module.data[0].rds_endpoint : null
}
output "eks_cluster_name" {
  value = var.enable_eks ? module.eks[0].cluster_name : null
}
output "tickets_irsa_role_arn" {
  value = var.enable_eks ? module.eks[0].tickets_irsa_role_arn : null
}
output "notifications_irsa_role_arn" {
  value = var.enable_eks ? module.eks[0].notifications_irsa_role_arn : null
}
output "aws_region" { value = var.aws_region }
output "sqs_queue_url_mvp" { value = module.messaging.sqs_queue_url }
output "app_iam_user" { value = module.app_user.iam_user_name }
output "ses_dkim_tokens" { value = module.messaging.ses_dkim_tokens }
output "cost_reporter_role_arn" { value = var.github_repo == "" ? null : module.github_cost_reporter[0].role_arn }
