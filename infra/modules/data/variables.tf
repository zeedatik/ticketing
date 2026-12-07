variable "project" { type = string }
variable "env" { type = string }
variable "data_subnet_ids" { type = list(string) }
variable "rds_sg_id" { type = string }
variable "kms_key_arn" { type = string }
variable "db_password" {
  type      = string
  sensitive = true
}
variable "enable_read_replica" {
  description = "Activar réplica de lectura solo durante evidencia de F3 para ahorrar costos"
  type        = bool
  default     = false
}
