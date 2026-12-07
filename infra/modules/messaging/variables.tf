variable "project" { type = string }
variable "env" { type = string }
variable "kms_key_arn" { type = string }
variable "ses_domain" {
  description = "Dominio propio para enviar correo con DKIM (vacio = no crear)"
  type        = string
  default     = ""
}
variable "ses_verified_emails" {
  description = "Correos del equipo/profesor a verificar en SES (sandbox)"
  type        = list(string)
}
