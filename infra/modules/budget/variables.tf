variable "project" { type = string }
variable "env" { type = string }

variable "monthly_limit_usd" {
  description = "Límite mensual en USD para disparar alertas de presupuesto"
  type        = string
  default     = "25"
}

variable "alert_emails" {
  description = "Lista de correos del equipo que recibirán las alertas de costo"
  type        = list(string)
}
