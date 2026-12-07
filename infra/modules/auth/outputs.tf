output "user_pool_id" { value = aws_cognito_user_pool.main.id }
output "user_pool_endpoint" { value = aws_cognito_user_pool.main.endpoint }
output "app_client_id" { value = aws_cognito_user_pool_client.spa.id }
output "user_pool_arn" { value = aws_cognito_user_pool.main.arn }
