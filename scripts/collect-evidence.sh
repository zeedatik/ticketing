#!/usr/bin/env bash
# Regenera como TEXTO las evidencias de AWS, Kubernetes y del sitio publico en docs/evidencias/.
# Pensado para un servidor sin interfaz grafica: cada comprobacion es un comando que se puede repetir.
#
# Requisitos: AWS CLI con un usuario administrador (NO root) y acceso SSH al servidor.
#   SERVER=usuario@ip-del-servidor KEY=~/.ssh/<llave> DOMAIN=<dominio-publico> bash scripts/collect-evidence.sh
#
# Solo lectura (una consulta de Cost Explorer cuesta unos 0.01 USD). Enmascara el ID de cuenta y de recursos;
# nunca imprime secretos.
set -uo pipefail
cd "$(dirname "$0")/.."
: "${SERVER:?define SERVER=usuario@ip}" "${KEY:?define KEY=ruta/a/la/llave}" "${DOMAIN:?define DOMAIN=dominio}"

OUT=docs/evidencias
mkdir -p "$OUT"
REGION="${AWS_REGION:-us-east-1}"
PROJECT="${PROJECT:-mesa-ayuda-dev}"

WHO="$(aws sts get-caller-identity --query Arn --output text)"
case "$WHO" in *":root") echo "Se detecto el usuario root: abortando (usa un usuario IAM)"; exit 1;; esac
ACC="$(aws sts get-caller-identity --query Account --output text)"
POOL="$(aws cognito-idp list-user-pools --max-results 20 --region "$REGION" --query "UserPools[?starts_with(Name,'${PROJECT%-dev}')].Id | [0]" --output text 2>/dev/null)"
CLIENT=""
[ -n "$POOL" ] && [ "$POOL" != "None" ] && CLIENT="$(aws cognito-idp list-user-pool-clients --user-pool-id "$POOL" --region "$REGION" --query 'UserPoolClients[0].ClientId' --output text 2>/dev/null)"

# Enmascara identificadores de la cuenta antes de guardar nada
mask() {
  sed -E "s/${ACC}/<ID_CUENTA>/g; s/${POOL:-NOPOOL}/<ID_POOL>/g; s/${CLIENT:-NOCLIENT}/<ID_CLIENTE>/g; \
          s/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/<UUID>/g; s/AKIA[0-9A-Z]{16}/<ID_LLAVE>/g"
}
hdr() { echo "# $1"; echo "# Generado: $(date -u +%Y-%m-%dT%H:%M:%SZ)  |  Comando: bash scripts/collect-evidence.sh"; echo; }
remote() { ssh -o BatchMode=yes -i "$KEY" "$SERVER" "export KUBECONFIG=\$HOME/.kube/config; $1"; }

echo "1/8 presupuesto y alertas"
{
  hdr "Alertas de presupuesto de AWS (requisito obligatorio)"
  aws budgets describe-budgets --account-id "$ACC" \
    --query 'Budgets[].{Nombre:BudgetName,LimiteUSD:BudgetLimit.Amount,Periodo:TimeUnit,GastoRealUSD:CalculatedSpend.ActualSpend.Amount,PronosticoUSD:CalculatedSpend.ForecastedSpend.Amount}' --output table
  echo
  echo "Notificaciones configuradas (umbral en porcentaje del limite):"
  aws budgets describe-notifications-for-budget --account-id "$ACC" --budget-name "${PROJECT}-monthly-budget" \
    --query 'Notifications[].{Tipo:NotificationType,Umbral:Threshold,Comparacion:ComparisonOperator}' --output table
} 2>&1 | mask > "$OUT/presupuesto-alertas.txt"

echo "2/8 IAM de minimo privilegio"
{
  hdr "IAM de minimo privilegio del usuario de la aplicacion"
  U="${PROJECT}-app-local"
  echo "## Politica en linea (lo unico que puede hacer la aplicacion)"
  aws iam get-user-policy --user-name "$U" --policy-name "${U}-policy" --query PolicyDocument --output json
  echo
  echo "## Politicas administradas adjuntas (esperado: ninguna)"
  aws iam list-attached-user-policies --user-name "$U" --query 'AttachedPolicies[].PolicyName' --output text; echo "(fin)"
  echo "## Llaves de acceso (solo estado y fecha; el identificador no se muestra)"
  aws iam list-access-keys --user-name "$U" --query 'AccessKeyMetadata[].{Estado:Status,Creada:CreateDate}' --output table
  echo
  echo "## Simulacion de permisos (acciones que la aplicacion NO debe poder hacer)"
  aws iam simulate-principal-policy --policy-source-arn "arn:aws:iam::${ACC}:user/${U}" \
    --action-names ec2:RunInstances iam:CreateUser s3:GetObject kms:Decrypt ses:DeleteEmailIdentity cognito-idp:DeleteUserPool eks:CreateCluster rds:CreateDBInstance \
    --query 'EvaluationResults[].{Accion:EvalActionName,Resultado:EvalDecision}' --output table
  echo "## Rol de GitHub Actions para el seguimiento diario de costos (credenciales temporales por OIDC, sin llaves)"
  RN="${PROJECT}-github-cost-reporter"
  echo "Confianza: quien puede asumir el rol"
  aws iam get-role --role-name "$RN" --query 'Role.AssumeRolePolicyDocument.Statement[0].{Accion:Action,Condicion:Condition}' --output json 2>&1
  echo "Permisos del rol (solo lectura de un presupuesto)"
  aws iam get-role-policy --role-name "$RN" --policy-name "${PROJECT}-cost-reporter-policy" --query 'PolicyDocument.Statement[0].{Accion:Action,Recurso:Resource}' --output json 2>&1
  echo
  echo "## Simulacion de permisos (acciones que SI necesita, sobre su recurso)"
  TOPIC="$(aws sns list-topics --region "$REGION" --query "Topics[?contains(TopicArn,'${PROJECT}-ticket-events')].TopicArn | [0]" --output text)"
  aws iam simulate-principal-policy --policy-source-arn "arn:aws:iam::${ACC}:user/${U}" \
    --action-names sns:Publish --resource-arns "$TOPIC" \
    --query 'EvaluationResults[].{Accion:EvalActionName,Resultado:EvalDecision}' --output table
} 2>&1 | mask > "$OUT/iam-minimo-privilegio.txt"

echo "3/8 costos reales"
{
  hdr "Costos reales del mes en curso y recursos facturables"
  S="$(python3 -c 'import datetime;print(datetime.date.today().replace(day=1))')"
  E="$(python3 -c 'import datetime;print(datetime.date.today()+datetime.timedelta(days=1))')"
  echo "## Cost Explorer: del $S al $E, por servicio (USD)"
  aws ce get-cost-and-usage --region us-east-1 --time-period "Start=$S,End=$E" --granularity MONTHLY --metrics UnblendedCost \
    --group-by Type=DIMENSION,Key=SERVICE --query 'ResultsByTime[].Groups[].{Servicio:Keys[0],USD:Metrics.UnblendedCost.Amount}' --output table
  echo
  echo "## Recursos de AWS que cuestan dinero si se dejan encendidos (todos deben estar en cero)"
  printf "instancias EC2 activas        : %s\n" "$(aws ec2 describe-instances --region "$REGION" --query 'length(Reservations[].Instances[?State.Name!=`terminated`][])' --output text)"
  printf "NAT gateways                  : %s\n" "$(aws ec2 describe-nat-gateways --region "$REGION" --query 'length(NatGateways[?State!=`deleted`])' --output text)"
  printf "IPs elasticas                 : %s\n" "$(aws ec2 describe-addresses --region "$REGION" --query 'length(Addresses)' --output text)"
  printf "balanceadores de carga        : %s\n" "$(aws elbv2 describe-load-balancers --region "$REGION" --query 'length(LoadBalancers)' --output text)"
  printf "clusteres EKS                 : %s\n" "$(aws eks list-clusters --region "$REGION" --query 'length(clusters)' --output text)"
  printf "bases de datos RDS            : %s\n" "$(aws rds describe-db-instances --region "$REGION" --query 'length(DBInstances)' --output text)"
  printf "volumenes EBS                 : %s\n" "$(aws ec2 describe-volumes --region "$REGION" --query 'length(Volumes)' --output text)"
  echo
  echo "## Unico costo recurrente conocido: llaves KMS administradas por el cliente (aprox. 1 USD al mes cada una)"
  aws kms list-aliases --region "$REGION" --query "Aliases[?!starts_with(AliasName,'alias/aws/')].AliasName" --output text
} 2>&1 | mask > "$OUT/costos-reales.txt"

echo "4/8 Cognito y SES"
{
  hdr "Identidad (Cognito) y correo (SES)"
  echo "## Cognito: politica de contrasenas, MFA y verificacion de correo"
  aws cognito-idp describe-user-pool --user-pool-id "$POOL" --region "$REGION" \
    --query 'UserPool.{Contrasena:Policies.PasswordPolicy,MFA:MfaConfiguration,AutoVerificar:AutoVerifiedAttributes,AltaSoloPorAdmin:AdminCreateUserConfig.AllowAdminCreateUserOnly}' --output json
  echo "## Cognito: cliente de la aplicacion (PreventUserExistenceErrors=ENABLED evita enumerar correos)"
  aws cognito-idp describe-user-pool-client --user-pool-id "$POOL" --client-id "$CLIENT" --region "$REGION" \
    --query 'UserPoolClient.{Flujos:ExplicitAuthFlows,SinSecretoDeCliente:(ClientSecret==null),PreventUserExistenceErrors:PreventUserExistenceErrors}' --output json
  echo "## Cognito: grupos (roles)"
  aws cognito-idp list-groups --user-pool-id "$POOL" --region "$REGION" --query 'Groups[].GroupName' --output text
  echo
  echo "## SES: cuenta (ProductionAccessEnabled=false significa sandbox) y cuota"
  aws sesv2 get-account --region "$REGION" --query '{ProduccionHabilitada:ProductionAccessEnabled,Max24h:SendQuota.Max24HourSend,Enviados24h:SendQuota.SentLast24Hours}' --output json
  echo "## SES: identidades de dominio (DKIM verificado = correo firmado por el dominio propio)"
  for d in $(aws sesv2 list-email-identities --region "$REGION" --query "EmailIdentities[?IdentityType=='DOMAIN'].IdentityName" --output text); do
    echo "dominio: $d"
    aws sesv2 get-email-identity --email-identity "$d" --region "$REGION" --query '{VerificadaParaEnviar:VerifiedForSendingStatus,DKIM:DkimAttributes.Status,FirmaDKIM:DkimAttributes.SigningEnabled}' --output json
  done
} 2>&1 | mask > "$OUT/cognito-ses.txt"

echo "5/8 cifrado y auditoria"
{
  hdr "Cifrado en reposo y auditoria"
  echo "## KMS: rotacion automatica de la llave"
  KID="$(aws kms describe-key --key-id "alias/${PROJECT}" --region "$REGION" --query 'KeyMetadata.KeyId' --output text 2>/dev/null)"
  echo "rotacion automatica anual: $(aws kms get-key-rotation-status --key-id "$KID" --region "$REGION" --query 'KeyRotationEnabled' --output text 2>&1)"
  echo "## SQS: cifrado de la cola y de la cola de mensajes muertos (DLQ)"
  for q in $(aws sqs list-queues --queue-name-prefix "$PROJECT" --region "$REGION" --query 'QueueUrls[]' --output text); do
    echo "$(basename "$q"):"; aws sqs get-queue-attributes --queue-url "$q" --attribute-names KmsMasterKeyId SqsManagedSseEnabled RedrivePolicy --region "$REGION" --query 'Attributes' --output json
  done
  echo "## SNS: cifrado del tema"
  for t in $(aws sns list-topics --region "$REGION" --query "Topics[?contains(TopicArn,'${PROJECT}')].TopicArn" --output text); do
    aws sns get-topic-attributes --topic-arn "$t" --region "$REGION" --query 'Attributes.{KmsMasterKeyId:KmsMasterKeyId}' --output json
  done
  echo "## CloudTrail: auditoria activa"
  aws cloudtrail describe-trails --region "$REGION" --query 'trailList[].{Nombre:Name,ValidacionDeArchivos:LogFileValidationEnabled,MultiRegion:IsMultiRegionTrail}' --output table
  TR="$(aws cloudtrail describe-trails --region "$REGION" --query 'trailList[0].Name' --output text)"
  aws cloudtrail get-trail-status --name "$TR" --region "$REGION" --query '{Registrando:IsLogging}' --output json
  echo "## S3 del trail: acceso publico bloqueado y cifrado"
  B="$(aws cloudtrail describe-trails --region "$REGION" --query 'trailList[0].S3BucketName' --output text)"
  aws s3api get-public-access-block --bucket "$B" --query 'PublicAccessBlockConfiguration' --output json
  aws s3api get-bucket-encryption --bucket "$B" --query 'ServerSideEncryptionConfiguration.Rules[].ApplyServerSideEncryptionByDefault.SSEAlgorithm' --output text
} 2>&1 | mask > "$OUT/cifrado-auditoria.txt"

echo "6/8 Terraform"
{
  hdr "Infraestructura como codigo: recursos gestionados por Terraform (cantidad por tipo)"
  if command -v terraform >/dev/null 2>&1; then
    ( cd infra/envs/dev && terraform state list 2>/dev/null | grep -v 'data\.' | sed -E 's/\[.*//' | awk -F. '{print $(NF-1)}' | sort | uniq -c | sort -rn )
    echo
    echo "Total de recursos (sin fuentes de datos): $( cd infra/envs/dev && terraform state list 2>/dev/null | grep -vc 'data\.' )"
    echo "Banderas de recursos costosos (deben ser false):"
    grep -E "^enable_" infra/envs/dev/terraform.tfvars 2>/dev/null || echo "(terraform.tfvars no esta en el repositorio por seguridad)"
  else
    echo "terraform no esta instalado en este equipo"
  fi
} 2>&1 | mask > "$OUT/terraform-recursos.txt"

echo "7/8 Kubernetes"
{
  hdr "Estado de Kubernetes (k3s) del namespace mesa-ayuda"
  remote 'kubectl version 2>/dev/null | grep -E "Server Version"; kubectl get nodes; echo; kubectl -n mesa-ayuda get deploy,statefulset,svc,hpa,pdb,cronjob,pvc; echo; kubectl -n mesa-ayuda get pods; echo; echo "Imagenes en uso:"; kubectl -n mesa-ayuda get pods -o jsonpath="{range .items[*]}{.metadata.name}{\"  \"}{range .spec.containers[*]}{.image}{\" \"}{end}{\"\\n\"}{end}"; echo; echo "Configuracion de k3s (sin secretos): "; cat /etc/rancher/k3s/config.yaml; echo; echo "Consumo:"; kubectl top pods -n mesa-ayuda'
} 2>&1 | mask > "$OUT/k8s-estado.txt"

echo "8/8 sitio publico y API"
{
  hdr "Sitio publico: HTTPS, cabeceras y comportamiento de la API"
  echo "## Certificado y version de TLS"
  curl -sv --max-time 20 -o /dev/null "https://$DOMAIN/" 2>&1 | grep -E "SSL connection using|subject:|issuer:|expire date" | sed 's/^\* //'
  echo
  echo "## Cabeceras de seguridad de la portada"
  curl -sI --max-time 20 "https://$DOMAIN/" | grep -iE "^(HTTP|strict-transport|content-security|x-frame|x-content|referrer|permissions|cross-origin|cache-control|server)" | sed -E "s/(script-src 'sha256-)[^']*/\1<hash>/"
  echo
  echo "## Redireccion de http a https (301 o 308 esperado con Always Use HTTPS)"
  printf "http://%s/ -> " "$DOMAIN"; curl -s -o /dev/null -w "%{http_code} %{redirect_url}\n" --max-time 20 "http://$DOMAIN/"
  echo
  echo "## La documentacion de la API no es publica (404 esperado)"
  for p in /api/docs /api/openapi.json /api/redoc; do printf "%s -> %s\n" "$p" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "https://$DOMAIN$p")"; done
  echo
  echo "## Prueba local de limites y bloqueos de nginx (desde el servidor, 25 peticiones)"
  remote 'U=http://127.0.0.1:8080; c(){ curl -s -o /dev/null -w "%{http_code}" "$@"; }
    echo "docs local (sin cabecera Cloudflare): $(c $U/api/docs)  (200 esperado)"
    echo "docs con cabecera Cloudflare        : $(c -H "CF-Connecting-IP: 203.0.113.9" $U/api/docs)  (404 esperado)"
    echo "metodo TRACE                        : $(c -X TRACE $U/)  (405 esperado)"
    echo "archivo oculto /.env                : $(c $U/.env)  (404 esperado)"
    printf "25 peticiones seguidas a /api/v1/auth/*  : "; for i in $(seq 1 25); do c -H "CF-Connecting-IP: 198.51.100.1" $U/api/v1/auth/x; printf " "; done; echo
    echo "(las respuestas 404 son esperadas porque la ruta no existe; los 429 demuestran que el limite de 10 por minuto por IP se activa)"'
} 2>&1 | mask > "$OUT/https-publico.txt"

echo "API: especificacion OpenAPI (Fase 6)"
remote 'curl -s http://127.0.0.1:8080/api/openapi.json' | python3 -m json.tool > "$OUT/openapi.json"

echo "Listo. Archivos en $OUT/:"
ls -1 "$OUT" | grep -vE "^web$"
