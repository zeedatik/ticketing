variable "project" { type = string }
variable "env" { type = string }
variable "github_repo" {
  description = "Repositorio autorizado, con el formato usuario/repositorio"
  type        = string
}
variable "budget_name" {
  description = "Nombre del presupuesto que el rol puede leer"
  type        = string
}
