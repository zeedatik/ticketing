import os

DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://mesa:mesa@db:5432/mesa")
AWS_REGION = os.environ.get("AWS_REGION", "us-east-1")
COGNITO_USER_POOL_ID = os.environ.get("COGNITO_USER_POOL_ID", "")
COGNITO_APP_CLIENT_ID = os.environ.get("COGNITO_APP_CLIENT_ID", "")
SNS_TOPIC_ARN = os.environ.get("SNS_TOPIC_ARN", "")
# Si es "false" los eventos solo se escriben en el log (util para probar sin AWS)
PUBLISH_EVENTS = os.environ.get("PUBLISH_EVENTS", "true").lower() == "true"
CORS_ORIGINS = [o for o in os.environ.get("CORS_ORIGINS", "").split(",") if o]

ISSUER = f"https://cognito-idp.{AWS_REGION}.amazonaws.com/{COGNITO_USER_POOL_ID}"
JWKS_URL = f"{ISSUER}/.well-known/jwks.json"

VALID_STATUS = ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED", "REOPENED"]
VALID_PRIORITY = ["LOW", "MEDIUM", "HIGH", "URGENT"]
ROLES = ["requester", "agent", "admin"]

# Si es "false" no se solicita la verificacion de identidad en SES al confirmar la cuenta
AUTO_VERIFY_SES = os.environ.get("AUTO_VERIFY_SES", "true").lower() == "true"
