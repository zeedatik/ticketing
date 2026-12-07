output "state_bucket_name" {
  description = "Nombre del bucket S3 para backend.tf"
  value       = aws_s3_bucket.tfstate.bucket
}

output "lock_table_name" {
  description = "Nombre de la tabla DynamoDB para locks de Terraform"
  value       = aws_dynamodb_table.tflock.name
}
