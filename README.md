# Mesa de Ayuda

Plataforma de gestión de incidentes y solicitudes de soporte (tickets) con notificaciones por correo.
Proyecto integrador de Sistemas Distribuidos (ESCOM, IPN). Corre en **Kubernetes (k3s)** sobre un servidor
propio y usa servicios gestionados de **AWS** para identidad (Cognito), mensajería (SNS y SQS) y correo (SES).

## Arquitectura

```
Navegador
   | HTTPS (Cloudflare: TLS, HSTS, reglas de tasa)
   v
Cloudflare Tunnel (cloudflared en el host)
   | http://localhost:8080  (solo loopback)
   v
Kubernetes (k3s, namespace mesa-ayuda)
   frontend (nginx sin privilegios, HPA 2-4) ----> tickets-service (FastAPI, HPA 2-6) ----> PostgreSQL (StatefulSet + PVC)
                                                         |  publica evento
                                                         v
   AWS:  SNS --> SQS (con DLQ) --> notifications-service (worker) --> SES --> correo
   AWS:  Cognito (registro, login y grupos requester / agent / admin)
```

| Componente | Tecnología | Función |
|---|---|---|
| frontend | nginx (imagen sin privilegios) | Sitio web, proxy de `/api`, CSP, HSTS, límites de tasa, lista de IPs bloqueadas |
| tickets-service | FastAPI, PostgreSQL | API REST documentada (OpenAPI), roles, tickets, comentarios, perfil, panel de sistema |
| notifications-service | Python, boto3 | Consume SQS, envía correo con SES, registra resultados de forma idempotente |
| PostgreSQL | StatefulSet con volumen persistente | Datos de la aplicación |
| AWS Cognito | Servicio gestionado | Registro, inicio de sesión y roles |
| AWS SNS, SQS (DLQ) | Servicios gestionados | Desacoplan la API del envío de correo con reintentos |
| AWS SES | Servicio gestionado | Correo desde un dominio propio con DKIM |
| Terraform | Infraestructura como código | Cognito, SNS, SQS, SES, KMS, presupuesto, IAM de mínimo privilegio |

## Roles y funciones
- **Solicitante:** crea tickets, ve solo los suyos y comenta.
- **Agente:** ve todos los tickets, los asigna y cambia su estado.
- **Administrador:** además gestiona roles de usuarios y consulta el panel **Sistema** (observabilidad).

## Seguridad aplicada
| Área | Medida |
|---|---|
| IAM | Usuario de la app con permisos mínimos y acotados por recurso. Envío de correo restringido a un remitente. Sin borrado de identidades. |
| Red | Todo denegado por defecto (NetworkPolicy): frontend, API y base de datos solo se hablan entre sí por el puerto necesario. Egreso a AWS solo por 443. |
| Exposición | Sin puertos publicados a la red. El front escucha solo en loopback y se publica por túnel de Cloudflare. El firewall del host solo permite SSH. |
| Cifrado | HTTPS obligatorio con HSTS. Secretos de Kubernetes cifrados en reposo. Cola y temas con KMS. |
| Secretos | Fuera del repositorio. Se cargan como Secret de Kubernetes y se inyectan por variable de entorno clave a clave. |
| Contenedores | Sin root, sistema de archivos de solo lectura, sin capacidades, perfil seccomp, límites de CPU y memoria. |
| Aplicación | Validación de JWT de Cognito (firma, emisor, audiencia, expiración), autorización por rol en el servidor, consultas parametrizadas, mensajes de error genéricos. |
| Borde | CSP con hash del script, cabeceras de seguridad, límites de tasa por IP (más estrictos en login y registro), documentación de la API solo accesible localmente, bloqueo de IPs. |
| Host | Autenticación SSH solo por llave, fail2ban, actualizaciones automáticas de seguridad. |
| Costos | Alertas de presupuesto de AWS al 50, 80 y 100 por ciento del gasto real y al 100 por ciento del pronóstico. |

## Observabilidad
El panel **Sistema** (solo administradores) muestra en tiempo real, con actualización cada 5 segundos:
despliegues y réplicas, estado del autoescalado (HPA), pods con CPU, memoria y reinicios, tickets por estado
y prioridad, notificaciones enviadas y fallidas, usuarios por rol y métricas de la instancia que responde.
Los datos salen de la API de Kubernetes (con permisos de solo lectura limitados al namespace) y de la base de datos.
Para ver el consumo desde la consola: `kubectl top pods -n mesa-ayuda`.

## Despliegue reproducible

### 1. Infraestructura en AWS
```bash
cd infra/envs/dev
cp terraform.tfvars.example terraform.tfvars   # editar: owner, alert_emails, correos, dominio de SES
terraform init && terraform validate
terraform plan -out=tfplan                      # revisar el plan antes de aplicar
terraform apply tfplan
terraform output
```
Después de aplicar, publicar en el DNS los tres registros CNAME de `ses_dkim_tokens` para verificar el dominio de correo.
Crear la llave de acceso de la app y guardarla solo en el `.env` del servidor:
```bash
aws iam create-access-key --user-name <usuario-app-de-terraform-output>
```
Generar el `.env` con `scripts/make-env.sh` (plantilla en `.env.example`). El archivo nunca se versiona.

### 2. Kubernetes (k3s) en el servidor
```bash
sudo bash scripts/install-k3s.sh     # instala k3s con la configuración endurecida
bash scripts/k8s-deploy.sh           # construye imágenes, crea el Secret y aplica k8s/
kubectl -n mesa-ayuda get pods,hpa
```
`install-k3s.sh` desactiva Traefik y servicelb, limita los NodePort a loopback, activa el cifrado de secretos y
levanta un registro de imágenes local solo en `127.0.0.1:5000`.

### 3. Publicación con Cloudflare Tunnel
En Zero Trust, dentro del túnel, crear una aplicación publicada que apunte a `http://localhost:8080`.
Activar Always Use HTTPS, HSTS y Bot Fight Mode en el dominio. El tramo final hacia nginx es loopback dentro del mismo servidor.

### 4. Primer administrador
Registrarse en la aplicación y confirmar el correo. Después, con un usuario administrador de AWS:
```bash
aws cognito-idp admin-add-user-to-group --user-pool-id <user_pool_id> --username <correo> --group-name admin
```
Cerrar sesión y volver a entrar, porque el rol viaja en el token.

### Correos
SES inicia en modo sandbox y solo envía a direcciones verificadas. La aplicación solicita la verificación del
correo de cada usuario cuando confirma su cuenta, y el usuario debe abrir el enlace que envía AWS.

## Pruebas

### Automáticas
```bash
python3 -m pytest tests -q
```
Cubren la API (roles, permisos, validaciones), la validación de JWT, el flujo SNS, SQS, worker y SES con `moto`,
la idempotencia y los reintentos hacia la DLQ, el perfil, la verificación de correos y el panel de sistema.
Se ejecutan contra un PostgreSQL real.

### Web (navegador real)
`tests/web/webtest.mjs` ejecuta 11 escenarios con Chromium headless (Playwright) contra el front desplegado, con la API
simulada: portada, navegacion, sesion persistente, historial del navegador, roles, panel Sistema, seguridad (XSS, CSP),
responsive, accesibilidad y teclado. Resultado actual: 230 comprobaciones correctas y 0 fallas
(`docs/evidencias/web-resultado-final.txt`, capturas en `docs/evidencias/web/`). Instrucciones en `tests/web/README.md`.

### Carga y autoescalado
Se ejecuta desde el servidor con una cuenta de prueba:
```bash
export EMAIL=<cuenta-de-prueba> PASSWORD=<su-contraseña>
docker run --rm -i --network host -e EMAIL -e PASSWORD grafana/k6 run - < k8s/loadtest/k6.js
kubectl -n mesa-ayuda get hpa -w        # en otra terminal: se ve cómo suben las réplicas
```
La prueba usa IPs distintas por usuario virtual para simular clientes diferentes frente al límite de tasa por IP.
Sin cuenta de prueba, las peticiones a la API reciben 401, pero recorren nginx, el servicio y la validación del JWT, lo que
basta para cargar la CPU. Resultado medido: 184 485 peticiones a unas 878 por segundo, 0 por ciento de errores y latencia p95 de
182 ms (objetivo: 800 ms); el API escaló de 2 a 6 réplicas y el front de 2 a 4 (`docs/evidencias/carga-autoescalado.txt`).

### Recuperación ante fallas (failover)
```bash
kubectl -n mesa-ayuda get pods -l app=tickets-service -w     # terminal 1
kubectl -n mesa-ayuda delete pod -l app=tickets-service --wait=false   # terminal 2
```
El servicio sigue respondiendo porque hay al menos dos réplicas y un PodDisruptionBudget; Kubernetes recrea los pods eliminados.
Resultado medido: eliminando un pod del API y uno del front con el sitio bajo medición, 200 de 200 pares de peticiones
respondieron 200 y los pods se recrearon en unos 6 segundos (`docs/evidencias/failover.txt`).

## Operación
- **Bloquear una IP:** agregarla a `frontend/blocklist.conf` y ejecutar `bash scripts/k8s-deploy.sh --restart`.
- **Actualizar la aplicación:** `bash scripts/k8s-deploy.sh --restart`.
- **Acceso SSH restringido:** `scripts/harden-host.sh` (fail2ban, endurecimiento de SSH y reglas de firewall por IP).
- **Respaldos de la base de datos:** un CronJob (`k8s/60-backup.yaml`) hace un `pg_dump` comprimido todos los dias a las 3:00,
  con retencion de 7 dias en un volumen propio. Respaldo manual: `kubectl -n mesa-ayuda create job backup-manual --from=cronjob/postgres-backup`.
- **Probar una restauracion** (en una base temporal que se elimina sola): `kubectl apply -f k8s/ops/restore-test-job.yaml` y
  `kubectl -n mesa-ayuda logs job/restore-test`. Evidencia en `docs/evidencias/respaldo-restauracion.txt`.
- **Evidencia de seguridad de Kubernetes:** `bash scripts/verify-security.sh` (contenedores, RBAC, politicas de red con pruebas de conexion).

## Costos
Servicios en AWS dentro de capas gratuitas o con costo de centavos al mes. Los componentes costosos de Terraform
(EKS, NAT, RDS) están apagados por banderas `enable_*` y no se usan.

| Concepto | Costo estimado |
|---|---|
| Cognito, SNS, SQS | Capa gratuita para este volumen |
| SES | 0.10 USD por mil correos (límite del sandbox: 200 por día) |
| KMS | Aproximadamente 1 USD al mes por llave |
| CloudTrail y S3 | Centavos al mes |
| Presupuesto de AWS | Alertas incluidas |
| Dominio | Aproximadamente 14 USD al año |
| Cloudflare (DNS, túnel, TLS) | Plan gratuito |
| Servidor | Hardware propio, solo consumo eléctrico |

Para comparar, un despliegue equivalente en EKS costaría del orden de 100 a 200 USD al mes. Verificar cifras actuales en la calculadora de precios de AWS.

## Estructura del repositorio
```
infra/       Terraform (módulos de red, seguridad, datos, ECR, EKS opcional, Cognito, mensajería, presupuesto, IAM)
k8s/         Manifiestos de Kubernetes, políticas de red y prueba de carga
services/    tickets-service y notifications-service
frontend/    Sitio web, configuración de nginx y lista de IPs bloqueadas
scripts/     Instalación de k3s, despliegue, endurecimiento del host y generación del .env
tests/       Pruebas automáticas
```

## Limitaciones conocidas
- El token de sesión dura una hora y no hay refresco automático: al expirar, hay que iniciar sesión de nuevo.
- Un solo nodo: la alta disponibilidad se demuestra a nivel de pods, no de máquina.
- Sin adjuntos en los tickets y sin particionado de tablas.
- SES en sandbox: las notificaciones solo llegan a direcciones verificadas.
- Los contadores del panel Sistema para cada instancia son por proceso.
