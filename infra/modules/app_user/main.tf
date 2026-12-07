# Usuario IAM de MENOR PRIVILEGIO para la app que corre en el servidor local (MVP).
# La llave de acceso NO se crea aqui (quedaria en el state): se crea a mano con
# `aws iam create-access-key` y se guarda solo en el .env del servidor.
resource "aws_iam_user" "app" {
  name = "${var.project}-${var.env}-app-local"
  tags = { Phase = "MVP" }
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

data "aws_iam_policy_document" "app" {
  statement {
    sid       = "PublishTicketEvents"
    actions   = ["sns:Publish"]
    resources = [var.sns_topic_arn]
  }
  statement {
    sid       = "ConsumeNotificationsQueue"
    actions   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "sqs:ChangeMessageVisibility"]
    resources = [var.sqs_queue_arn]
  }
  statement {
    sid       = "SendEmailFromVerifiedSender"
    actions   = ["ses:SendEmail", "ses:SendRawEmail"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "ses:FromAddress"
      values   = var.ses_from_emails
    }
  }
  # Auto-verificacion de correos de usuarios al confirmar su cuenta (SES sandbox).
  # Solo crear y consultar: NO borrar ni modificar identidades.
  statement {
    sid       = "RequestEmailVerificationForUsers"
    actions   = ["ses:CreateEmailIdentity", "ses:GetEmailIdentity"]
    resources = ["arn:aws:ses:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:identity/*"]
  }
  statement {
    sid = "ManageRolesInUserPool"
    actions = [
      "cognito-idp:AdminAddUserToGroup",
      "cognito-idp:AdminRemoveUserFromGroup",
      "cognito-idp:AdminListGroupsForUser",
      "cognito-idp:AdminGetUser",
      "cognito-idp:ListUsers",
      "cognito-idp:ListUsersInGroup",
      "cognito-idp:AdminConfirmSignUp",
    ]
    resources = [var.user_pool_arn]
  }
}

resource "aws_iam_user_policy" "app" {
  name   = "${var.project}-${var.env}-app-local-policy"
  user   = aws_iam_user.app.name
  policy = data.aws_iam_policy_document.app.json
}
