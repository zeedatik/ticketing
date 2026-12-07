# Variables para crear el backend remoto de Terraform (S3 + DynamoDB)
variable "aws_region" {
  description = "Región única del proyecto (recomendado us-east-1)"
  type        = string
  default     = "us-east-1"
}

variable "project" {
  description = "Nombre del proyecto para etiquetas y nombres de recursos"
  type        = string
  default     = "mesa-ayuda"
}

variable "owner" {
  description = "Responsable del despliegue (para etiqueta Owner)"
  type        = string
  default     = "equipo-7cv1"
}
