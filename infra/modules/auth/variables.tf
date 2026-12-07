variable "project" { type = string }
variable "env" { type = string }
variable "callback_urls" {
  type    = list(string)
  default = ["http://localhost:3000/callback"]
}
