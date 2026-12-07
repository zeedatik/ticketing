variable "project" { type = string }
variable "env" { type = string }
variable "cluster_name" { type = string }
variable "cluster_version" {
  type    = string
  default = "1.31"
}
variable "app_subnet_ids" { type = list(string) }
variable "eks_nodes_sg_id" { type = string }
variable "kms_key_arn" { type = string }
variable "sns_topic_arn" { type = string }
variable "sqs_queue_arn" { type = string }
variable "ses_from_email" { type = string }
