output "sns_topic_arn" { value = aws_sns_topic.ticket_events.arn }
output "sqs_queue_url" { value = aws_sqs_queue.notifications.url }
output "sqs_queue_arn" { value = aws_sqs_queue.notifications.arn }
output "sqs_dlq_arn" { value = aws_sqs_queue.notifications_dlq.arn }
output "ses_dkim_tokens" { value = var.ses_domain == "" ? [] : aws_ses_domain_dkim.domain[0].dkim_tokens }
