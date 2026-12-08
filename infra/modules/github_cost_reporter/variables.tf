variable "project" { type = string }
variable "env" { type = string }
variable "github_repo" {
  description = "Repositorio autorizado, con el formato usuario/repositorio"
  type        = string
}
variable "github_owner_id" {
  description = "ID numerico del dueno del repositorio (publico). GitHub lo incluye en el sujeto del token OIDC"
  type        = string
  default     = ""
}
variable "github_repo_id" {
  description = "ID numerico del repositorio (publico). Es inmutable: protege contra renombrar o recrear el repositorio"
  type        = string
  default     = ""
}
variable "budget_name" {
  description = "Nombre del presupuesto que el rol puede leer"
  type        = string
}
