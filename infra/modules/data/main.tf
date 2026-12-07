# RDS PostgreSQL cifrado con KMS, SSL forzado y réplica de lectura opcional (F3/F5)
resource "aws_db_subnet_group" "main" {
  name       = "${var.project}-${var.env}-db-subnets"
  subnet_ids = var.data_subnet_ids
  tags       = { Phase = "F3" }
}

resource "aws_db_parameter_group" "pg16" {
  name   = "${var.project}-${var.env}-pg16"
  family = "postgres16"

  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }

  tags = { Phase = "F5" }
}

resource "aws_db_instance" "postgres" {
  identifier              = "${var.project}-${var.env}-pg"
  engine                  = "postgres"
  engine_version          = "16.4"
  instance_class          = "db.t3.micro"
  allocated_storage       = 20
  storage_type            = "gp3"
  storage_encrypted       = true
  kms_key_id              = var.kms_key_arn
  db_name                 = "mesa_ayuda"
  username                = "mesa_admin"
  password                = var.db_password
  db_subnet_group_name    = aws_db_subnet_group.main.name
  vpc_security_group_ids  = [var.rds_sg_id]
  parameter_group_name    = aws_db_parameter_group.pg16.name
  publicly_accessible     = false
  backup_retention_period = 7
  skip_final_snapshot     = true
  deletion_protection     = false

  tags = { Phase = "F3" }
}

resource "aws_db_instance" "read_replica" {
  count                  = var.enable_read_replica ? 1 : 0
  identifier             = "${var.project}-${var.env}-pg-replica"
  replicate_source_db    = aws_db_instance.postgres.identifier
  instance_class         = "db.t3.micro"
  storage_encrypted      = true
  kms_key_id             = var.kms_key_arn
  vpc_security_group_ids = [var.rds_sg_id]
  publicly_accessible    = false
  skip_final_snapshot    = true

  tags = { Phase = "F3" }
}
