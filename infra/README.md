# Infraestructura Terraform — Proyecto 9: Mesa de Ayuda (AWS)

Estructura modular diseñada para cumplir con las fases F1–F7 del curso, priorizando **control de costos**, **menor privilegio** y **reproducibilidad**.

## Módulos incluidos
1. `bootstrap/` — Bucket S3 cifrado y tabla DynamoDB para el estado remoto de Terraform (ejecutar primero una sola vez).
2. `modules/budget/` — Presupuesto mensual en AWS Budgets con alertas al 50%, 80% y 100% (actual y pronosticado).
3. `modules/network/` — VPC `10.0.0.0/16` en 2 AZ con 3 capas de subredes (pública, app privada, datos privada), 1 NAT Gateway opcional, VPC Endpoint S3 y Security Groups mínimos.
4. `modules/security/` — Llave KMS con rotación, secretos de BD en SSM Parameter Store (`SecureString`) y CloudTrail de auditoría.
5. `modules/ecr/` — Repositorios ECR con escaneo automático al hacer push y política de ciclo de vida (máx. 5 imágenes).
6. `modules/messaging/` — Topic SNS `ticket-events`, cola SQS `notifications-queue`, DLQ `notifications-dlq` e identidades verificadas en SES.
7. `modules/auth/` — Cognito User Pool con grupos `requester`, `agent` y `admin`, y App Client público (PKCE).
8. `modules/data/` — RDS PostgreSQL cifrado con KMS, `rds.force_ssl=1`, backups de 7 días y réplica de lectura opcional para F3.
9. `modules/eks/` — Clúster EKS, OIDC para IRSA, Managed Node Group (`t3.small`), add-ons y roles IAM de menor privilegio por microservicio.
10. `envs/dev/` — Orquestador principal con banderas (`enable_rds`, `enable_eks`, `enable_nat_gateway`) para encender recursos por fase y destruir los costosos al terminar cada sesión.

## Flujo de uso recomendado
```bash
# 1. Inicializar estado remoto (opcional, una sola vez)
cd bootstrap && terraform init && terraform apply

# 2. Ir al entorno dev y copiar variables
cd ../envs/dev
cp terraform.tfvars.example terraform.tfvars
# Editar terraform.tfvars con tu account_id, owner y correos reales (sin secretos)

# 3. Validar y previsualizar SIEMPRE antes de aplicar
terraform init
terraform fmt -recursive
terraform validate
terraform plan -out=tfplan
terraform apply tfplan

# 4. Al terminar la sesión de trabajo, apagar cómputo costoso:
terraform apply -var="enable_eks=false" -var="enable_nat_gateway=false" -var="enable_rds_read_replica=false"
# O al finalizar el semestre:
terraform destroy
```
