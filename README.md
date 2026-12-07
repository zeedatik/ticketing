# Mesa de Ayuda — MVP (Proyecto 9)

App de tickets con notificaciones. **Corre en tu servidor local** (Docker Compose) y usa AWS solo para
**Cognito** (login/roles), **SNS + SQS** (cola de eventos) y **SES** (correo). Costo esperado ≈ USD 1/mes.

```
Navegador ─HTTPS─► Cloudflare Tunnel ─► nginx (frontend + /api) ─► tickets-service ─► PostgreSQL
                                                                         │ publica evento
                                                                         ▼
                                            AWS: SNS ─► SQS (+DLQ) ─► notifications-service ─► SES ─► correo
                                            AWS: Cognito (login, grupos requester / agent / admin)
```

## ⚠️ Recordatorios (léelos cada vez que vayas a tocar AWS)
1. **No uses el usuario root para trabajar.** Entra una sola vez para crear un usuario IAM administrador con MFA y sal de root. La app NUNCA usa root.
2. **Cero secretos en git, chats o capturas**: `.env` y llaves solo en el servidor.
3. **SES está en sandbox**: solo envía a correos *verificados*. Verifica el correo remitente y los de tus pruebas/profesor.
4. **Este MVP no enciende nada caro.** No actives `enable_eks`, `enable_nat_gateway` ni `enable_rds` hasta que toque esa fase (EKS ≈ USD 0.10/h, NAT ≈ 0.045/h; todo sale de los créditos).
5. Revisa Billing → Credits y que el presupuesto/alertas existan (los crea Terraform).
6. La cuenta debe seguir siendo cuenta independiente: **no la unas a una AWS Organization** (los créditos se pierden).

## Qué se probó y qué NO
- ✅ Probado aquí: la API completa (roles, permisos, validaciones, JWT de Cognito simulado), el flujo SNS → SQS → worker → SES (simulado con `moto`), idempotencia y reintentos hacia la DLQ, contra un PostgreSQL real. `python3 -m pytest tests -q`.
- ⚠️ NO probado aquí (no hay Docker ni Terraform en mi entorno): `docker compose up` y `terraform apply`. Corre `terraform validate` y `terraform plan` y **lee el plan antes de aplicar**; si algo falla, pega el error (sin llaves) y se corrige.
- ⚠️ El login real con Cognito y el envío real por SES solo se pueden comprobar en tu cuenta (paso 6).

---

## Paso 0 — Seguridad de la cuenta (≈ 10 min, dueño de la cuenta)
1. Con root: activa **MFA** (Security credentials → Assign MFA device).
2. Crea un usuario IAM (o IAM Identity Center) administrador **con MFA** para el trabajo diario y cierra sesión de root.
3. Billing → *IAM user and role access to Billing* = activado.

## Paso 1 — Herramientas en tu Mac
```bash
brew install awscli terraform
aws configure           # con el usuario IAM administrador (NO root). Región: us-east-1
aws sts get-caller-identity   # debe mostrar tu usuario IAM, no "root"
```

## Paso 2 — Infraestructura base (cuesta ≈ 0; todo en `false`)
```bash
cd infra/envs/dev
cp terraform.tfvars.example terraform.tfvars
# edita: owner, alert_emails, ses_verified_emails y ses_from_email (el remitente DEBE estar en ses_verified_emails)
terraform init
terraform validate
terraform plan -out=tfplan      # revisa: no debe aparecer EKS, NAT ni RDS
terraform apply tfplan
terraform output                # guarda estos valores para el .env
```
Crea: presupuesto con alertas, VPC (sin NAT), KMS, parámetro SSM, CloudTrail, ECR, SNS/SQS/DLQ, SES (identidades), Cognito (3 grupos) y un **usuario IAM de permisos mínimos** `mesa-ayuda-dev-app-local`.
(Se omite `bootstrap/`: para el MVP el estado de Terraform queda local. Si trabajan varios, hagan `bootstrap` y `backend.tf`.)

## Paso 3 — Verificar correos en SES
Llegarán correos de AWS a cada dirección de `ses_verified_emails`: **abre el enlace de cada uno**. Mientras estés en sandbox, solo esos correos recibirán notificaciones. Para salir de sandbox: SES → *Account dashboard* → *Request production access*.
> Los correos de **verificación de cuenta de Cognito** (código al registrarse) no dependen de SES y llegan a cualquier correo (límite diario del remitente por defecto de Cognito).

## Paso 4 — Llave de acceso de la app (solo la app, mínimo privilegio)
```bash
aws iam create-access-key --user-name mesa-ayuda-dev-app-local
```
Copia `AccessKeyId` y `SecretAccessKey` **directo al `.env` del servidor** (paso 5). No las pegues en chats ni en git.

## Paso 5 — Desplegar en tu servidor
```bash
# En tu Mac: copia el proyecto al servidor (sin .env ni estado de terraform)
rsync -av --exclude '.env' --exclude '.terraform' --exclude '*.tfstate*' ./ usuario@servidor:~/mesa-ayuda/
ssh usuario@servidor
cd ~/mesa-ayuda
cp .env.example .env && nano .env     # llena los valores de `terraform output` y la llave del paso 4
docker compose up -d --build
docker compose ps                     # todo "healthy/running"
docker compose logs -f notifications-service   # debe decir "Worker listo"
curl -s localhost:8080/healthz        # {"status":"ok"}
```
Primera prueba **sin correo real**: pon `SEND_EMAILS=false` en `.env` y `docker compose up -d`; los envíos se ven en el log como `[SIMULADO]`. Luego cambia a `true`.

## Paso 6 — Exponer a internet (Cloudflare Tunnel)
- **Rápido (URL temporal):** `cloudflared tunnel --url http://localhost:8080` → te da una URL `https://xxxx.trycloudflare.com`.
- **Estable (con dominio en Cloudflare):** Zero Trust → Networks → Tunnels → crea túnel → copia el *token* a `CLOUDFLARE_TUNNEL_TOKEN` del `.env` → *Public hostname* apuntando a `http://frontend:80` → `docker compose --profile tunnel up -d`.
- Pon la URL en `APP_URL` (sale en los correos). Opcional: protege con **Cloudflare Access** mientras sea demo.
- No abras puertos del router; la BD no se publica (no tiene `ports`).

## Paso 7 — Primer administrador y roles
1. Abre la URL → **Crear cuenta** → confirma con el código que llega por correo → entra.
2. Hazte admin (una sola vez, con tu usuario IAM administrador):
```bash
aws cognito-idp admin-add-user-to-group --user-pool-id <user_pool_id> --username tu@correo.com --group-name admin
```
3. Cierra sesión y entra de nuevo (el rol viaja en el token).
4. Para promover a otros: `/api/docs` → `PUT /api/v1/users/{id}/role` (solo admin) con `{"role":"agent"}`. El usuario debe volver a iniciar sesión.

## Paso 8 — Prueba de humo (checklist del MVP)
- [ ] Usuario A crea un ticket → el staff (agentes/admin) recibe correo "Nuevo ticket".
- [ ] Agente se asigna y cambia el estado → A recibe correos.
- [ ] Comentario → le llega a la otra parte (no al autor).
- [ ] A no puede ver tickets de otros ni cambiar estados (403/404).
- [ ] `/api/docs` muestra el OpenAPI.
- [ ] Un correo no verificado en SES queda `FAILED` en `notifications_log` y el mensaje termina en la DLQ tras 3 intentos:
  `docker compose exec db psql -U mesa -c "select event_type,recipient,status,error from notifications_log order by sent_at desc limit 10;"`

## Limitaciones conocidas (honestas)
- El token dura 1 h y no hay refresco: al expirar, vuelve a iniciar sesión.
- Sin rate limiting ni WAF (Cloudflare ayuda); sin adjuntos; sin particionado de tablas (F3).
- Kubernetes/EKS, RDS, observabilidad con alarmas y prueba de carga **no están en este MVP**: ya están en `infra/` (módulos `eks`, `data`) para las siguientes fases. El curso pide Kubernetes en la nube; **confirma con el profesor** si el MVP en servidor propio cuenta como avance parcial.

## Apagar / limpiar
`docker compose down` (conserva datos) · `docker compose down -v` (borra la BD) · `terraform destroy` en `infra/envs/dev` (borra todo lo de AWS; antes `aws iam delete-access-key` de la llave de la app).

## Problemas comunes
| Síntoma | Causa probable |
|---|---|
| Login: `NotAuthorized` / `User is not confirmed` | Falta confirmar con el código del correo |
| 401 "Token invalido" | `COGNITO_USER_POOL_ID` / `COGNITO_APP_CLIENT_ID` / `AWS_REGION` mal en `.env` |
| Tickets se crean pero no llegan correos | Remitente o destinatario sin verificar en SES; revisa `notifications_log` y la DLQ |
| `AccessDenied` en logs | La llave del `.env` no es la del usuario `mesa-ayuda-dev-app-local` |
| Cambié el rol en Cognito y sigue igual | Cierra sesión y vuelve a entrar |
