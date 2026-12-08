# Orquestador del entorno dev: enciende por fases y apaga lo costoso al terminar sesión
locals {
  cluster_name = "${var.project}-${var.env}-eks"
}

module "budget" {
  source            = "../../modules/budget"
  project           = var.project
  env               = var.env
  monthly_limit_usd = var.monthly_budget_usd
  alert_emails      = var.alert_emails
}

module "network" {
  source             = "../../modules/network"
  project            = var.project
  env                = var.env
  cluster_name       = local.cluster_name
  enable_nat_gateway = var.enable_nat_gateway
}

module "security" {
  source  = "../../modules/security"
  project = var.project
  env     = var.env
}

module "ecr" {
  source  = "../../modules/ecr"
  project = var.project
}

module "messaging" {
  source              = "../../modules/messaging"
  project             = var.project
  env                 = var.env
  kms_key_arn         = module.security.kms_key_arn
  ses_verified_emails = var.ses_verified_emails
  ses_domain          = var.ses_domain
}

module "auth" {
  source  = "../../modules/auth"
  project = var.project
  env     = var.env
}

module "data" {
  count               = var.enable_rds ? 1 : 0
  source              = "../../modules/data"
  project             = var.project
  env                 = var.env
  data_subnet_ids     = module.network.data_subnet_ids
  rds_sg_id           = module.network.rds_sg_id
  kms_key_arn         = module.security.kms_key_arn
  db_password         = module.security.db_password_value
  enable_read_replica = var.enable_rds_read_replica
}

module "eks" {
  count           = var.enable_eks ? 1 : 0
  source          = "../../modules/eks"
  project         = var.project
  env             = var.env
  cluster_name    = local.cluster_name
  app_subnet_ids  = module.network.app_subnet_ids
  eks_nodes_sg_id = module.network.eks_nodes_sg_id
  kms_key_arn     = module.security.kms_key_arn
  sns_topic_arn   = module.messaging.sns_topic_arn
  sqs_queue_arn   = module.messaging.sqs_queue_arn
  ses_from_email  = var.ses_from_email
}

# MVP: usuario IAM minimo para la app en el servidor local (sin costo)
module "app_user" {
  source          = "../../modules/app_user"
  project         = var.project
  env             = var.env
  sns_topic_arn   = module.messaging.sns_topic_arn
  sqs_queue_arn   = module.messaging.sqs_queue_arn
  user_pool_arn   = module.auth.user_pool_arn
  ses_from_emails = distinct(concat([var.ses_from_email], var.ses_extra_from_emails))
}

# Seguimiento diario de costos: rol de solo lectura del presupuesto que asume el flujo de GitHub Actions por OIDC.
# Solo se crea si se define github_repo.
module "github_cost_reporter" {
  count           = var.github_repo == "" ? 0 : 1
  source          = "../../modules/github_cost_reporter"
  project         = var.project
  env             = var.env
  github_repo     = var.github_repo
  github_owner_id = var.github_owner_id
  github_repo_id  = var.github_repo_id
  budget_name     = module.budget.budget_name
}

check "remitente_ses_verificado" {
  assert {
    condition     = contains(var.ses_verified_emails, var.ses_from_email) || (var.ses_domain != "" && endswith(var.ses_from_email, "@${var.ses_domain}"))
    error_message = "ses_from_email debe estar en ses_verified_emails o pertenecer a ses_domain (si no, SES rechaza los envios)."
  }
}
