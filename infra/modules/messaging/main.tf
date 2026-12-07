# Mensajería asíncrona SNS -> SQS (+ DLQ) y verificación de identidades SES (F7)
resource "aws_sns_topic" "ticket_events" {
  name = "${var.project}-${var.env}-ticket-events"
  # Llave administrada por AWS: la CMK propia requeriria politica de llave para SNS/SQS (si no, SNS->SQS falla en silencio)
  kms_master_key_id = "alias/aws/sns"
  tags              = { Phase = "F7" }
}

resource "aws_sqs_queue" "notifications_dlq" {
  name                      = "${var.project}-${var.env}-notifications-dlq"
  sqs_managed_sse_enabled   = true
  message_retention_seconds = 1209600
  tags                      = { Phase = "F7" }
}

resource "aws_sqs_queue" "notifications" {
  name                       = "${var.project}-${var.env}-notifications-queue"
  sqs_managed_sse_enabled    = true
  visibility_timeout_seconds = 60
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.notifications_dlq.arn
    maxReceiveCount     = 3
  })
  tags = { Phase = "F7" }
}

resource "aws_sqs_queue_policy" "allow_sns" {
  queue_url = aws_sqs_queue.notifications.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "sns.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.notifications.arn
      Condition = {
        ArnEquals = { "aws:SourceArn" = aws_sns_topic.ticket_events.arn }
      }
    }]
  })
}

resource "aws_sns_topic_subscription" "sqs" {
  topic_arn            = aws_sns_topic.ticket_events.arn
  protocol             = "sqs"
  endpoint             = aws_sqs_queue.notifications.arn
  raw_message_delivery = true
}

resource "aws_ses_email_identity" "team" {
  for_each = toset(var.ses_verified_emails)
  email    = each.value
}

# Dominio propio como remitente (Easy DKIM): evita que Gmail marque los avisos como spam.
# Tras el apply hay que publicar los 3 CNAME de ses_dkim_tokens en el DNS (DNS only).
resource "aws_ses_domain_identity" "domain" {
  count  = var.ses_domain == "" ? 0 : 1
  domain = var.ses_domain
}

resource "aws_ses_domain_dkim" "domain" {
  count  = var.ses_domain == "" ? 0 : 1
  domain = aws_ses_domain_identity.domain[0].domain
}
