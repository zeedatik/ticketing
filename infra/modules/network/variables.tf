variable "project" { type = string }
variable "env" { type = string }
variable "vpc_cidr" {
  type    = string
  default = "10.0.0.0/16"
}
variable "azs" {
  description = "Dos zonas de disponibilidad para alta disponibilidad (F4/F5)"
  type        = list(string)
  default     = ["us-east-1a", "us-east-1b"]
}
variable "enable_nat_gateway" {
  description = "Crear NAT Gateway (~0.045 USD/h). Activar solo al encender EKS en subredes privadas"
  type        = bool
  default     = false
}
variable "cluster_name" {
  type = string
}
