variable "aws_region" {
  type    = string
  default = "us-east-1"
}
variable "project" {
  type    = string
  default = "mesa-ayuda"
}
variable "env" {
  type    = string
  default = "dev"
}
variable "owner" {
  description = "Nombre del integrante que despliega"
  type        = string
}
variable "alert_emails" {
  description = "Correos para alertas de AWS Budgets"
  type        = list(string)
}
variable "ses_verified_emails" {
  description = "Correos del equipo/profesor para verificar en SES Sandbox"
  type        = list(string)
}
variable "github_repo" {
  description = "Repositorio (usuario/repositorio) autorizado para el seguimiento diario de costos; vacio = no se crea el rol"
  type        = string
  default     = ""
}
variable "github_owner_id" {
  description = "ID numerico (publico) del dueno del repositorio; se obtiene con: gh api repos/usuario/repo --jq .owner.id"
  type        = string
  default     = ""
}
variable "github_repo_id" {
  description = "ID numerico (publico) del repositorio; se obtiene con: gh api repos/usuario/repo --jq .id"
  type        = string
  default     = ""
}
variable "ses_domain" {
  description = "Dominio propio verificado en SES con DKIM (vacio = no usar)"
  type        = string
  default     = ""
}
variable "ses_extra_from_emails" {
  description = "Remitentes adicionales permitidos por IAM durante una transicion"
  type        = list(string)
  default     = []
}
variable "ses_from_email" {
  description = "Correo remitente verificado en SES para notifications-service (debe estar tambien en ses_verified_emails)"
  type        = string
}
variable "monthly_budget_usd" {
  type    = string
  default = "25"
}

# Banderas para encender/apagar infraestructura costosa por fase
variable "enable_nat_gateway" {
  type    = bool
  default = false
}
variable "enable_rds" {
  type    = bool
  default = false
}
variable "enable_rds_read_replica" {
  type    = bool
  default = false
}
variable "enable_eks" {
  type    = bool
  default = false
}
