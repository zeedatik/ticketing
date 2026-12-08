# Rol de AWS que el flujo diario de GitHub Actions asume por OIDC para LEER el gasto del presupuesto.
# - Sin llaves ni secretos guardados: AWS entrega credenciales temporales (15 minutos) solo al flujo.
# - Solo el repositorio indicado y solo su rama principal pueden asumirlo (condicion sobre el claim "sub").
# - Solo puede ver UN presupuesto (budgets:ViewBudget); no puede modificar nada. La API de Budgets no tiene costo.
data "aws_caller_identity" "current" {}

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
  tags           = { Phase = "F5" }
}

locals {
  owner = split("/", var.github_repo)[0]
  repo  = split("/", var.github_repo)[1]
  # GitHub emite el sujeto con los IDs numericos: repo:dueno@ID/repo@ID:ref:refs/heads/main (inmutable).
  # Si no se indican los IDs se usa el formato antiguo por nombre.
  oidc_subject = (var.github_owner_id != "" && var.github_repo_id != ""
    ? "repo:${local.owner}@${var.github_owner_id}/${local.repo}@${var.github_repo_id}:ref:refs/heads/main"
  : "repo:${var.github_repo}:ref:refs/heads/main")
}

data "aws_iam_policy_document" "trust" {
  statement {
    sid     = "SoloElRepositorioDelProyecto"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [local.oidc_subject]
    }
  }
}

resource "aws_iam_role" "cost_reporter" {
  name                 = "${var.project}-${var.env}-github-cost-reporter"
  assume_role_policy   = data.aws_iam_policy_document.trust.json
  max_session_duration = 3600
  tags                 = { Phase = "F5" }
}

data "aws_iam_policy_document" "permissions" {
  statement {
    sid       = "LeerSoloElPresupuestoDelProyecto"
    actions   = ["budgets:ViewBudget"]
    resources = ["arn:aws:budgets::${data.aws_caller_identity.current.account_id}:budget/${var.budget_name}"]
  }
}

resource "aws_iam_role_policy" "cost_reporter" {
  name   = "${var.project}-${var.env}-cost-reporter-policy"
  role   = aws_iam_role.cost_reporter.id
  policy = data.aws_iam_policy_document.permissions.json
}
