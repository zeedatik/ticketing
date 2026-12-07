variable "project" { type = string }
variable "repositories" {
  type    = list(string)
  default = ["tickets-service", "users-service", "notifications-service", "frontend"]
}
