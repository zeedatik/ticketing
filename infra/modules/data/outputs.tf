output "rds_endpoint" { value = aws_db_instance.postgres.endpoint }
output "rds_address" { value = aws_db_instance.postgres.address }
output "rds_replica_endpoint" {
  value = var.enable_read_replica ? aws_db_instance.read_replica[0].endpoint : null
}
