#!/usr/bin/env bash
# Genera el .env de la app SIN mostrar secretos en pantalla.
# Requisitos: haber corrido `terraform apply` en infra/envs/dev y tener `aws` configurado con tu usuario IAM (no root).
# Uso (desde la carpeta mesa-ayuda-mvp):   bash scripts/make-env.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TF_DIR="$ROOT/infra/envs/dev"
ENV_FILE="$ROOT/.env"

if [ -e "$ENV_FILE" ]; then
  echo "Ya existe $ENV_FILE. Renombralo o borralo si quieres regenerarlo."; exit 1
fi

# Seguridad: no continuar si el CLI esta usando root
ARN="$(aws sts get-caller-identity --query Arn --output text)"
case "$ARN" in *":root") echo "ERROR: estas usando root ($ARN). Usa tu usuario IAM."; exit 1;; esac
echo "Usuario AWS: $ARN"

cd "$TF_DIR"
out() { terraform output -raw "$1"; }
REGION="$(out aws_region)"
POOL="$(out cognito_user_pool_id)"
CLIENT="$(out cognito_app_client_id)"
TOPIC="$(out sns_topic_arn)"
QUEUE="$(out sqs_queue_url)"
IAM_USER="$(out app_iam_user)"
FROM="$(grep -E '^[[:space:]]*ses_from_email' terraform.tfvars | sed -E 's/.*=[[:space:]]*"([^"]+)".*/\1/')"
[ -n "$FROM" ] || { echo "No pude leer ses_from_email de terraform.tfvars"; exit 1; }

read -r -p "¿Ya hiciste clic en los enlaces de verificacion de SES en tus correos? (s/n): " OK
if [ "$OK" = "s" ] || [ "$OK" = "S" ]; then SEND="true"; else SEND="false"; fi
read -r -p "URL publica (APP_URL), Enter para omitir por ahora: " APP_URL || true

# Llave de acceso del usuario de la app (minimo privilegio). No se imprime.
KEY_JSON="$(aws iam create-access-key --user-name "$IAM_USER" --output json)" || {
  echo "No se pudo crear la llave (si ya hay 2, borra una: aws iam list-access-keys --user-name $IAM_USER)"; exit 1; }
AKID="$(printf '%s' "$KEY_JSON" | python3 -c 'import sys,json;print(json.load(sys.stdin)["AccessKey"]["AccessKeyId"])')"
SECRET="$(printf '%s' "$KEY_JSON" | python3 -c 'import sys,json;print(json.load(sys.stdin)["AccessKey"]["SecretAccessKey"])')"
unset KEY_JSON
DBPASS="$(openssl rand -hex 24)"

umask 077
cat > "$ENV_FILE" <<EOF
DB_PASSWORD=$DBPASS
AWS_REGION=$REGION
AWS_ACCESS_KEY_ID=$AKID
AWS_SECRET_ACCESS_KEY=$SECRET
COGNITO_USER_POOL_ID=$POOL
COGNITO_APP_CLIENT_ID=$CLIENT
SNS_TOPIC_ARN=$TOPIC
SQS_QUEUE_URL=$QUEUE
SES_FROM_EMAIL=$FROM
SEND_EMAILS=$SEND
APP_URL=$APP_URL
CLOUDFLARE_TUNNEL_TOKEN=
EOF
chmod 600 "$ENV_FILE"
echo "Listo: $ENV_FILE creado (permisos 600). Contiene secretos: NO lo subas a git ni lo compartas."
echo "SEND_EMAILS=$SEND  |  usuario de la app: $IAM_USER"
