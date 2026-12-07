# Cognito User Pool con 3 grupos de rol (requester, agent, admin) y App Client PKCE (F6)
resource "aws_cognito_user_pool" "main" {
  name                     = "${var.project}-${var.env}-users"
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  password_policy {
    minimum_length    = 8
    require_lowercase = true
    require_uppercase = true
    require_numbers   = true
    require_symbols   = false
  }

  schema {
    name                = "name"
    attribute_data_type = "String"
    mutable             = true
    required            = true
  }

  tags = { Phase = "F6" }
}

resource "aws_cognito_user_group" "roles" {
  for_each     = toset(["requester", "agent", "admin"])
  name         = each.value
  user_pool_id = aws_cognito_user_pool.main.id
  description  = "Rol ${each.value} de Mesa de Ayuda"
}

resource "aws_cognito_user_pool_client" "spa" {
  name                                 = "${var.project}-${var.env}-spa-client"
  user_pool_id                         = aws_cognito_user_pool.main.id
  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = var.callback_urls
  # Login con usuario inexistente y con contrasena incorrecta devuelven el mismo error (evita enumerar correos)
  prevent_user_existence_errors = "ENABLED"
  explicit_auth_flows = [
    "ALLOW_USER_SRP_AUTH",
    "ALLOW_REFRESH_TOKEN_AUTH",
    "ALLOW_USER_PASSWORD_AUTH"
  ]
}
