variable "project" { type = string }
variable "env" { type = string }
variable "sns_topic_arn" { type = string }
variable "sqs_queue_arn" { type = string }
variable "user_pool_arn" { type = string }
variable "ses_from_emails" { type = list(string) }
