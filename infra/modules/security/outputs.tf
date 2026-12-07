output "kms_key_arn" { value = aws_kms_key.main.arn }
output "kms_key_id" { value = aws_kms_key.main.key_id }
output "db_password_ssm_name" { value = aws_ssm_parameter.db_password.name }
output "db_password_value" {
  value     = random_password.db_password.result
  sensitive = true
}
