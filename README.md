# Mesa de Ayuda: reporte final del Proyecto Integrador en la Nube

| | |
|---|---|
| Institución | Instituto Politécnico Nacional (IPN) |
| Escuela | Escuela Superior de Cómputo (ESCOM) |
| Materia | Sistemas Distribuidos, grupo 7CV1 (semestre 27/1) |
| Docente | Rodrigo Ojeda Santillán |
| Proyecto | Tema 9 de la convocatoria: mesa de ayuda (tickets) con notificaciones |
| Integrantes | Rangel Mata Jose Luis (zeedatik), boleta 2023630577. [Agregar al resto del equipo: nombre y boleta] |
| Repositorio | https://github.com/zeedatik/ticketing |
| Sitio en producción | https://redesnoc-alert.xyz |
| Fecha de corte de este reporte | 8 de diciembre de 2026 |

**Cómo leer este reporte.** El servidor es Ubuntu Server y no tiene interfaz gráfica, así que las evidencias no son capturas del
panel de AWS sino **salidas de comandos guardadas como texto en `docs/evidencias/`**. Cada afirmación indica el archivo que la
respalda y el comando que la regenera (sección 9). Las únicas imágenes son las capturas de la interfaz web tomadas con un
navegador sin pantalla (`docs/evidencias/web/`). Donde algo no está cumplido, o depende del equipo, se dice de forma explícita.

---

## 1. Resumen ejecutivo

Mesa de Ayuda es una plataforma de gestión de incidentes y solicitudes de soporte: los usuarios registran tickets, los agentes
los asignan y les dan seguimiento, y el sistema avisa por correo en cada cambio. Está construida como microservicios sobre
**Kubernetes (k3s)** en un servidor propio, apoyada en servicios gestionados de AWS para identidad (Cognito), mensajería
(SNS y SQS con cola de mensajes muertos) y correo (SES con dominio propio y DKIM). Se publica por un túnel de Cloudflare, sin
abrir puertos en el router. Toda la infraestructura de AWS se define con Terraform.

Resultados medidos el 7 de diciembre de 2026:

| Indicador | Resultado | Evidencia |
|---|---|---|
| Pruebas automáticas del backend | 19 de 19 correctas | `docs/evidencias/tests-backend.txt` |
| Pruebas de la web en navegador real | 230 correctas, 0 fallas | `docs/evidencias/web-resultado-final.txt` |
| Prueba de carga (120 usuarios virtuales, 3,5 min) | 184 485 peticiones, 0 % de errores, latencia p95 de 182 ms | `docs/evidencias/carga-autoescalado.txt` |
| Autoescalado | API de 2 a 6 réplicas; front de 2 a 4 | `docs/evidencias/carga-autoescalado.txt` |
| Failover con tráfico activo | 200 de 200 pares de peticiones correctos | `docs/evidencias/failover.txt` |
| Costo real del mes | 0,017 USD (límite del presupuesto: 25 USD) | `docs/evidencias/costos-reales.txt` |

### Estado frente a la rúbrica de la convocatoria

| Criterio de la rúbrica | Pts | Estado | Dónde se sustenta |
|---|---|---|---|
| Arquitectura y decisiones justificadas (Fases 1 a 4) | 20 | Cumplido, con una limitación declarada: los datos no están particionados ni replicados (sección 2.3) | Secciones 2 y 3, `docs/arquitectura.md` |
| Seguridad: IAM mínimo, red segmentada, cifrado y secretos (Fase 5) | 15 | Cumplido. Redirección a HTTPS, regla de tasa y Bot Fight Mode activos en Cloudflare (sección 4) | Sección 4 |
| Microservicios en Kubernetes con observabilidad (Fase 7) | 25 | Cumplido | Sección 2.3 (F7) |
| Escalabilidad y resiliencia demostradas | 15 | Cumplido: prueba de carga y failover medidos | Sección 5 |
| Reporte final y bitácora en Git | 10 | Parcial: este reporte y `docs/bitacora.md` están listos; falta que todos los integrantes tengan commits propios | Sección 11 |
| Exposición y preguntas individuales | 10 | Del equipo | |
| Fases y checkpoints a tiempo | 5 | Del equipo | |

Requisitos técnicos de la sección 4 de la convocatoria: alertas de presupuesto (obligatorio): **cumplido**
(`docs/evidencias/presupuesto-alertas.txt`). Infraestructura como código (puntos extra): **cumplido** (Terraform).
Diagrama de arquitectura: **cumplido** (sección 2.1). README con pasos exactos de despliegue: **cumplido** (sección 8).
Tabla de costos con la calculadora del proveedor: **parcial** (sección 6). Repositorio con commits de todos: **parcial**.

---

## 2. Arquitectura y decisiones por fase

### 2.1 Arquitectura final

```mermaid
flowchart TB
  U[Navegador] -->|HTTPS, HSTS, TLS 1.3| CF[Cloudflare: DNS, TLS, reglas de tasa]
  CF -->|Tunel cifrado| CD[cloudflared en el servidor]
  CD -->|http://localhost:8080 solo loopback| NP[NodePort 8080]

  subgraph K3S[k3s - namespace mesa-ayuda]
    NP --> FE[frontend: nginx sin privilegios<br/>HPA 2 a 4 - CSP - limites de tasa]
    FE -->|:8000| API[tickets-service: FastAPI<br/>HPA 2 a 6 - PDB]
    API -->|:5432| PG[(PostgreSQL<br/>StatefulSet + volumen)]
    NS[notifications-service: worker] -->|:5432| PG
    BK[CronJob de respaldo diario] -->|:5432| PG
    API -.->|solo lectura RBAC| K8S[API de Kubernetes<br/>metrics-server]
  end

  API -->|HTTPS 443| COG[AWS Cognito<br/>registro, login, roles]
  API -->|publica evento| SNS[AWS SNS]
  SNS --> SQS[AWS SQS]
  SQS -->|3 reintentos| DLQ[AWS SQS DLQ]
  SQS --> NS
  NS -->|HTTPS 443| SES[AWS SES<br/>dominio propio con DKIM]
  SES --> MAIL[Correo del usuario]
  TF[Terraform] -.->|aprovisiona| COG
  TF -.-> SNS
  TF -.-> SQS
  TF -.-> SES
  TF -.-> IAM[IAM minimo, KMS, CloudTrail, presupuesto]
```

Roles de usuario (grupos de Cognito): **solicitante** (crea tickets y ve solo los suyos), **agente** (ve todos, asigna y cambia
estados) y **administrador** (además gestiona roles y consulta el panel **Sistema** de observabilidad).

### 2.2 Componentes

| Componente | Tecnología | Función |
|---|---|---|
| frontend | nginx sin privilegios, SPA de un solo archivo | Sitio web, proxy de `/api`, CSP, HSTS, límites de tasa, lista de IPs bloqueadas |
| tickets-service | FastAPI (Python), PostgreSQL | API REST: roles, tickets, comentarios, perfil, verificación de correo, panel de sistema |
| notifications-service | Python, boto3 | Consume SQS y envía correo con SES; registra cada resultado de forma idempotente |
| PostgreSQL 16 | StatefulSet con volumen persistente | Datos de la aplicación; respaldo diario con CronJob |
| Cognito | AWS, gestionado | Registro, inicio de sesión y grupos de roles |
| SNS, SQS y DLQ | AWS, gestionados | Desacoplan la API del envío de correo, con reintentos y cola de mensajes muertos |
| SES | AWS, gestionado | Correo desde `alertas@redesnoc-alert.xyz`, firmado con DKIM |
| Terraform | IaC | 58 recursos gestionados (`docs/evidencias/terraform-recursos.txt`) |

### 2.3 Decisiones por fase

**F1. Modelo de servicio y despliegue.** Se eligió un modelo mixto. Lo que no conviene operar uno mismo se consume como servicio
gestionado (identidad, mensajería con reintentos y correo con reputación de envío): Cognito, SNS, SQS y SES. El cómputo corre en
un servidor propio con Kubernetes (k3s, distribución certificada por la CNCF). Se descartaron EKS y un balanceador administrado
porque el plano de control y los nodos cuestan del orden de cien dólares al mes o más (sección 6) sin aportar al objetivo del
curso nada que k3s no demuestre. La infraestructura de EKS, NAT y RDS existe en Terraform pero **apagada por banderas**
(`enable_eks`, `enable_nat_gateway`, `enable_rds`), de modo que puede encenderse sin reescribir nada.

**F2. SLA y SLOs.** Los SLOs medibles están en la sección 3. El sistema compuesto no puede prometer más que su eslabón más
débil: el servidor propio de un solo nodo (sección 10).

**F3. Partición y elasticidad.** La **elasticidad sí está implementada y medida**: el autoescalado horizontal (HPA) lleva el API
de 2 a 6 réplicas y el front de 2 a 4 según la CPU (sección 5). **La partición y la replicación de datos no están
implementadas**: hay una única instancia de PostgreSQL. Lo que sí existe es el respaldo diario con restauración probada
(`docs/evidencias/respaldo-restauracion.txt`) y, en Terraform, los módulos de RDS y réplica de lectura apagados por bandera. Es
una limitación reconocida del alcance.

**F4. Balanceo.** El tráfico se reparte entre las réplicas con el Service de Kubernetes (kube-proxy) y el autoescalado ajusta el
número de réplicas. Un PodDisruptionBudget garantiza al menos un pod disponible durante mantenimientos. La entrada pública es
el túnel de Cloudflare, por lo que no hay balanceador externo propio. La evidencia está en la prueba de carga.

**F5. Seguridad.** Sección 4.

**F6. Servicio web y API.** API REST documentada con OpenAPI 3.1 (17 operaciones), exportada en
`docs/evidencias/openapi.json`. La interfaz interactiva (`/api/docs`) **no es pública por diseño**: nginx solo la sirve a
peticiones locales, para no exponer el mapa completo de la API a internet.

| Grupo | Operaciones |
|---|---|
| Autenticación | `POST /api/v1/auth/signup`, `/auth/confirm`, `/auth/login` |
| Tickets | `GET` y `POST /api/v1/tickets`, `GET` y `PATCH /api/v1/tickets/{id}`, `POST /api/v1/tickets/{id}/comments` |
| Usuarios | `GET /api/v1/users`, `PUT /api/v1/users/{id}/role`, `GET` y `PATCH /api/v1/users/me`, `GET /api/v1/users/me/notifications`, `POST /api/v1/users/me/notifications/verify` |
| Administración | `GET /api/v1/admin/system` (solo administradores) |
| Salud | `GET /healthz`, `GET /readyz` |

**F7. Microservicios sobre Kubernetes con observabilidad.** Tres servicios (frontend, API y worker) más la base de datos, como
Deployments y StatefulSet en el namespace `mesa-ayuda` (`docs/evidencias/k8s-estado.txt`). La observabilidad básica se compone de:
metrics-server de Kubernetes (`kubectl top`), el estado del autoescalado y, para los administradores, el panel **Sistema** de la
propia aplicación, que actualiza cada 5 segundos los pods con su CPU y memoria, las réplicas, el HPA, los tickets por estado y
prioridad, las notificaciones y las métricas de la instancia que responde. Los datos salen de la API de Kubernetes con un
permiso de solo lectura limitado al namespace y de la base de datos.

---

## 3. SLOs y su cumplimiento medido

| SLO | Objetivo | Resultado medido | Veredicto |
|---|---|---|---|
| Latencia de la API | p95 menor a 800 ms con 120 usuarios virtuales | p95 = 182 ms (`carga-autoescalado.txt`) | Cumple |
| Tasa de errores | Menos de 2 % de las peticiones | 0,00 % de 184 485 peticiones | Cumple |
| Recuperación ante falla de un pod | Sin interrupción visible | 200 de 200 pares correctos al eliminar un pod del API y uno del front (`failover.txt`) | Cumple |
| Entrega de notificaciones | 95 % en menos de 60 s | 0,9 s para un ticket nuevo y 0,5 s para un comentario (`notificaciones-latencia.txt`) | Cumple en las pruebas; muestra pequeña, no estadística |
| Disponibilidad del sitio | 99,5 % mensual | Sin medición de un mes completo: el sistema lleva horas en Kubernetes. Método: comprobar `/healthz` del dominio público de forma periódica | Sin medir |

---

## 4. Seguridad aplicada (Fase 5)

| Área | Medida | Evidencia |
|---|---|---|
| IAM de mínimo privilegio | El usuario de la aplicación solo puede publicar en un tema SNS, consumir una cola SQS, enviar correo desde un único remitente, crear y consultar identidades de correo y gestionar los grupos de su user pool. Sin políticas administradas; una sola llave de acceso. El seguimiento diario de costos usa un rol aparte, de solo lectura de un único presupuesto, que solo este repositorio puede asumir por OIDC (sin llaves). Se simuló que **no** puede lanzar instancias, crear usuarios IAM, leer S3, usar KMS, borrar identidades de SES, borrar el user pool ni crear EKS o RDS | `iam-minimo-privilegio.txt` |
| Segmentación de red | Todo el tráfico entre pods está denegado por defecto (NetworkPolicy); solo existen los flujos frontend a API a base de datos, hacia AWS por el puerto 443 y la lectura de la API de Kubernetes. Se probaron conexiones permitidas y bloqueadas | `seguridad-k8s.txt` |
| Exposición | Sin puertos publicados a la red: el front escucha solo en loopback y se publica por túnel de Cloudflare. El firewall del servidor solo admite SSH. Desde otra máquina de la LAN el puerto 8080 no responde | `seguridad-k8s.txt`, `hardening-host.txt` |
| Cifrado en tránsito | TLS 1.3 con certificado válido, HSTS, CSP con `upgrade-insecure-requests`. Hacia AWS solo HTTPS (puerto 443). El último tramo, de `cloudflared` a nginx, es loopback dentro del mismo servidor | `https-publico.txt` |
| Cifrado en reposo | SQS con cifrado administrado por SQS (cola y DLQ); SNS con la llave KMS administrada por AWS; bucket de CloudTrail con AES256 y acceso público bloqueado; llave KMS propia con rotación anual (cifra el parámetro SSM de la contraseña para la fase con RDS, apagada); Secrets de Kubernetes cifrados en reposo (`secrets-encryption` de k3s) | `cifrado-auditoria.txt`, `k8s-estado.txt` |
| Secretos | Fuera del repositorio (`.gitignore`; se verificó que `.env` y el estado de Terraform devuelven 404 en GitHub). Se cargan como Secret de Kubernetes y se inyectan clave por clave. Los pods que no necesitan hablar con la API de Kubernetes no montan token | `seguridad-k8s.txt` |
| Contenedores | Sin root, sistema de archivos de solo lectura (salvo PostgreSQL), todas las capacidades retiradas, sin escalada de privilegios, perfil seccomp, límites de CPU y memoria | `seguridad-k8s.txt` |
| Aplicación | Validación del JWT de Cognito (firma, emisor, audiencia, expiración), autorización por rol en el servidor, consultas parametrizadas, mensajes de error genéricos, escape del contenido de usuario en el front, CSP con hash del script | `https-publico.txt`, `web-resultado-final.txt` |
| Identidad | Contraseña mínima de 8 caracteres con mayúscula, minúscula y número; el login no revela qué correos existen (`PreventUserExistenceErrors`); MFA apagado por decisión de alcance | `cognito-ses.txt` |
| Borde web | Redirección obligatoria de http a https (Always Use HTTPS de Cloudflare), regla de tasa de Cloudflare `limite-auth` sobre `/api/v1/auth/*` (5 peticiones por 10 s por IP, bloqueo de 10 s), Bot Fight Mode activado (confirmado por el responsable de la cuenta; no verificable desde fuera), límites de tasa por IP en nginx (más estrictos en login y registro), documentación de la API no pública, bloqueo de IPs (`frontend/blocklist.conf`), métodos y archivos ocultos rechazados | `https-publico.txt` y panel de Cloudflare (Security, Security rules) |
| Servidor | SSH solo con llave, sin root, 3 intentos, solo el usuario administrador; fail2ban; firewall con límite de conexiones por IP; actualizaciones automáticas de seguridad; arranque automático de todos los servicios | `hardening-host.txt` |
| Auditoría | CloudTrail activo con validación de integridad de los archivos de registro | `cifrado-auditoria.txt` |
| Costos | Alertas de presupuesto al 50, 80 y 100 % del gasto real y al 100 % del pronóstico | `presupuesto-alertas.txt` |

Los hallazgos de seguridad que se encontraron y corrigieron durante el proyecto están en `docs/bitacora.md`.

---

## 5. Resultados de la prueba de carga y del failover

**Carga** (`k8s/loadtest/k6.js`, k6, hasta 120 usuarios virtuales durante 3,5 minutos). Cada usuario virtual envía una IP distinta
en `CF-Connecting-IP` para simular clientes diferentes frente al límite de tasa por IP. Sin cuenta de prueba, las peticiones a la
API reciben 401, pero recorren nginx, el servicio y la validación del JWT, lo que basta para cargar la CPU.

| Métrica | Valor |
|---|---|
| Peticiones totales | 184 485 (unas 878 por segundo) |
| Errores | 0,00 % |
| Latencia | media 36 ms, mediana 3,7 ms, p90 95 ms, p95 182 ms |
| Autoescalado del API | 2 réplicas, luego 4 (a los 45 s) y 6 (a los 75 s) |
| Autoescalado del front | 2 réplicas, luego 4 (a los 45 s) |

**Failover.** Con una petición cada 0,1 s al sitio, se eliminó un pod del API (t = 6 s) y uno del front (t = 20 s):

| Métrica | Valor |
|---|---|
| Pares de peticiones medidos | 200 |
| Respuestas correctas (200) | 200 (0 fallos) |
| Pods reemplazados | Ambos pods nuevos estaban listos a los 26 s (el del front en menos de 6 s) |

Evidencia completa en `docs/evidencias/carga-autoescalado.txt` y `docs/evidencias/failover.txt`.

---

## 6. Costos: reales frente a estimados

**Costo real** (Cost Explorer, del 1 al 7 de diciembre de 2026): **0,017 USD**, con un pronóstico mensual de 0,089 USD frente a un
presupuesto de 25 USD (`costos-reales.txt`, `presupuesto-alertas.txt`). Ningún recurso facturable está encendido: 0 instancias EC2,
0 NAT gateways, 0 IPs elásticas, 0 balanceadores, 0 clústeres EKS, 0 bases de datos RDS y 0 volúmenes EBS. Cost Explorer asigna
unas centésimas de dólar a RDS aunque no existe ninguna base de datos de ese servicio, probablemente por uso residual de la cuenta
antes de este proyecto.

**Seguimiento diario del costo (automático).** Un flujo de GitHub Actions (`.github/workflows/costos.yml`) consulta cada día el
gasto del presupuesto de AWS, agrega una fila a `docs/evidencias/costos-diarios.csv` y reescribe el bloque siguiente, sin
intervención humana. No guarda llaves ni tokens: asume por OIDC un rol de solo lectura de un único presupuesto
(`infra/modules/github_cost_reporter`), con credenciales temporales de 15 minutos que solo este repositorio y su rama `main` pueden
obtener. La consulta a AWS Budgets y GitHub Actions en un repositorio público no tienen costo. Para ejecutarlo a mano:
`python3 scripts/update-costs.py`.

<!-- COSTOS-DIARIOS:INICIO -->
Última actualización automática: 2026-12-12 06:00 UTC, con el presupuesto de AWS Budgets (consulta sin costo).

| Dato | Valor |
|---|---|
| Gasto acumulado del mes | 0.2690 USD |
| Gasto estimado de hoy | 0.0450 USD |
| Pronóstico del mes | 0.3290 USD |
| Límite del presupuesto | 25.00 USD |
| Porcentaje del límite usado | 1.08 % |

Últimos 7 días:

| Fecha (UTC) | Gasto del día (USD) | Acumulado del mes (USD) |
|---|---|---|
| 2026-12-12 | 0.0450 | 0.2690 |
| 2026-12-11 | 0.0460 | 0.2240 |
| 2026-12-10 | 0.0225 | 0.1780 |
| 2026-12-08 | 0.1160 | 0.1330 |
| 2026-12-07 | 0.0170 | 0.0170 |

AWS actualiza el presupuesto con un retraso de varias horas, por lo que el gasto de un día puede ajustarse al siguiente. El primer registro de cada mes muestra todo lo acumulado desde el día 1. Historial completo: `docs/evidencias/costos-diarios.csv`.
<!-- COSTOS-DIARIOS:FIN -->

**Costo mensual estimado** de la arquitectura desplegada (precios públicos de AWS; **validar con la calculadora de AWS**):

| Concepto | Estimado mensual |
|---|---|
| Cognito, SNS, SQS | 0 USD (capa gratuita para este volumen) |
| SES | 0,10 USD por cada mil correos; límite de sandbox de 200 al día |
| KMS | Aproximadamente 1 USD por llave |
| CloudTrail y S3 | Centavos |
| Presupuestos de AWS | Incluidos |
| Dominio | 14,21 USD al año (aproximadamente 1,18 USD al mes) |
| Cloudflare (DNS, túnel, TLS, reglas) | 0 USD (plan gratuito) |
| Servidor propio | Consumo eléctrico (supuesto: 20 a 30 W continuos, del orden de 2 a 3 USD al mes) |
| **Total estimado** | **Aproximadamente 4 a 6 USD al mes** |

**Alternativa descartada, EKS**: el plano de control (0,10 USD por hora, unos 73 USD al mes), dos nodos medianos, un NAT gateway,
un balanceador y una base de datos gestionada suman del orden de **200 USD al mes**. Pendiente del equipo: exportar la
estimación de https://calculator.aws con estos supuestos y enlazarla aquí.

---

## 7. Observabilidad y operación

- **Panel Sistema** (administradores): sección 2.3 (F7).
- **Consola:** `kubectl top pods -n mesa-ayuda`, `kubectl -n mesa-ayuda get hpa -w`, `kubectl -n mesa-ayuda logs deploy/tickets-service`.
- **Respaldos:** CronJob diario a las 3:00 con retención de 7 días (`k8s/60-backup.yaml`). Respaldo manual:
  `kubectl -n mesa-ayuda create job backup-manual --from=cronjob/postgres-backup`. Restauración de prueba en una base temporal:
  `kubectl apply -f k8s/ops/restore-test-job.yaml`.
- **Bloquear una IP:** agregarla a `frontend/blocklist.conf` y ejecutar `bash scripts/k8s-deploy.sh --restart`.
- **Actualizar la aplicación:** `bash scripts/k8s-deploy.sh --restart`.
- **Reinicio del servidor:** k3s, Docker (registro de imágenes con volumen y reinicio automático), cloudflared, fail2ban y el
  firewall arrancan solos; no hay reinicio automático por actualizaciones.

---

## 8. Reproducibilidad: despliegue paso a paso

Requisitos: cuenta de AWS con un usuario administrador (no el usuario raíz), AWS CLI, Terraform, un servidor Ubuntu con Docker,
un dominio en Cloudflare y una cuenta de Cloudflare Zero Trust.

**1. Infraestructura en AWS**
```bash
cd infra/envs/dev
cp terraform.tfvars.example terraform.tfvars   # editar: owner, alert_emails, correos y dominio de SES
terraform init && terraform validate
terraform plan -out=tfplan                      # revisar el plan antes de aplicar
terraform apply tfplan
terraform output
```
Publicar en el DNS los tres CNAME de `ses_dkim_tokens` para verificar el dominio de correo. Crear la llave de acceso de la app y
guardarla solo en el `.env` del servidor (nunca en git): `aws iam create-access-key --user-name <usuario-app>`. Generar el `.env`
con `scripts/make-env.sh` (plantilla en `.env.example`).

**2. Kubernetes en el servidor**
```bash
sudo bash scripts/install-k3s.sh     # k3s endurecido: sin Traefik ni servicelb, NodePort en loopback, secretos cifrados
bash scripts/k8s-deploy.sh           # construye imágenes, crea el Secret y aplica k8s/
kubectl -n mesa-ayuda get pods,hpa
```

**3. Publicación**: en Cloudflare Zero Trust, dentro del túnel, crear una aplicación publicada hacia `http://localhost:8080`.
Activar Always Use HTTPS, Bot Fight Mode y una regla de tasa sobre `/api/v1/auth/*`.

**3b. Seguimiento diario de costos (opcional)**: define en `terraform.tfvars` los valores `github_repo`, `github_owner_id` y
`github_repo_id` (los IDs son públicos: `gh api repos/<usuario>/<repo> --jq '.id, .owner.id'`), aplica Terraform y guarda el ARN del
rol como *secret* del repositorio (un secret se oculta en los registros públicos de Actions; una variable no):
```bash
terraform apply
gh secret set AWS_ROLE_ARN --body "$(terraform output -raw cost_reporter_role_arn)"
gh workflow run costos.yml          # primera ejecución; después corre solo cada día
```

**4. Primer administrador**: registrarse en la aplicación, confirmar el correo y, con un usuario administrador de AWS:
```bash
aws cognito-idp admin-add-user-to-group --user-pool-id <user_pool_id> --username <correo> --group-name admin
```
Cerrar sesión y volver a entrar, porque el rol viaja en el token.

**5. Endurecimiento del servidor**: `sudo bash scripts/harden-host.sh apply <IP-de-administracion>` (fail2ban, SSH y firewall).

---

## 9. Mapa de evidencias y cómo reproducirlas

Todas están en `docs/evidencias/`. Las marcadas con el script se regeneran con
`SERVER=usuario@ip KEY=~/.ssh/<llave> DOMAIN=<dominio> bash scripts/collect-evidence.sh` (solo lectura; enmascara el ID de cuenta).

| Qué demuestra | Archivo | Cómo reproducirlo |
|---|---|---|
| Alertas de presupuesto | `presupuesto-alertas.txt` | `collect-evidence.sh` |
| IAM de mínimo privilegio | `iam-minimo-privilegio.txt` | `collect-evidence.sh` |
| Costos reales y recursos facturables en cero | `costos-reales.txt` | `collect-evidence.sh` |
| Costo diario acumulado, actualizado solo | `costos-diarios.csv` y la sección 6 | Flujo `.github/workflows/costos.yml` o `python3 scripts/update-costs.py` |
| Cognito y SES (DKIM, sandbox, política de contraseñas) | `cognito-ses.txt` | `collect-evidence.sh` |
| Cifrado en reposo y auditoría | `cifrado-auditoria.txt` | `collect-evidence.sh` |
| Infraestructura como código | `terraform-recursos.txt` | `collect-evidence.sh` |
| Estado de Kubernetes y configuración de k3s | `k8s-estado.txt` | `collect-evidence.sh` |
| HTTPS, cabeceras, API no pública y límites de nginx | `https-publico.txt` | `collect-evidence.sh` |
| Especificación OpenAPI | `openapi.json` | `collect-evidence.sh` |
| Contenedores, RBAC, políticas de red y exposición | `seguridad-k8s.txt` | `bash scripts/verify-security.sh` en el servidor |
| Pruebas del backend | `tests-backend.txt` | `bash scripts/run-tests.sh` |
| Pruebas de la web en navegador real y capturas | `web-resultado-final.txt`, `web/` | `tests/web/README.md` |
| Prueba de carga y autoescalado | `carga-autoescalado.txt` | `docker run --rm -i --network host grafana/k6 run - < k8s/loadtest/k6.js` y, en otra terminal, `kubectl -n mesa-ayuda get hpa -w` |
| Failover | `failover.txt` | Eliminar un pod con `kubectl -n mesa-ayuda delete pod -l app=tickets-service` mientras se mide el sitio |
| Respaldo y restauración | `respaldo-restauracion.txt` | `kubectl apply -f k8s/ops/restore-test-job.yaml` |
| Latencia de notificaciones | `notificaciones-latencia.txt` | Consulta SQL sobre `notifications_log` y `tickets` (descrita en el archivo) |
| Endurecimiento del servidor | `hardening-host.txt` | `sudo bash scripts/harden-host.sh status` |

---

## 10. Limitaciones, riesgos y trabajo futuro

- **Un solo nodo:** la alta disponibilidad se demuestra a nivel de pods, no de máquina. Si el servidor falla, el servicio se cae.
- **Sin partición ni replicación de datos** (F3): una sola instancia de PostgreSQL con respaldo diario. El trabajo futuro natural
  son los módulos de RDS con réplica de lectura que ya existen en Terraform.
- **Secretos en un archivo `.env`** del servidor, cargados como Secret de Kubernetes. Una mejora sería AWS Secrets Manager o
  un gestor externo, y rotar periódicamente la llave de acceso de la aplicación.
- **Cifrado del disco del servidor:** no verificado en este proyecto; los datos de PostgreSQL viven en un volumen local.
- **MFA apagado** en Cognito; las contraseñas exigen 8 caracteres con mayúscula, minúscula y número.
- **SES en sandbox:** las notificaciones solo llegan a direcciones verificadas. La aplicación solicita la verificación del correo de
  cada usuario al confirmar su cuenta, pero el usuario debe abrir el enlace de AWS.
- **Sesión de una hora** sin refresco automático del token.
- **Disponibilidad de un mes** sin medir todavía (sección 3).
- **Dominio con renovación automática apagada** (vence el 21 de junio de 2027).

---

## 11. Estado al cierre y pendientes

Pendientes que **no se pueden resolver desde el servidor** porque dependen de la cuenta de Cloudflare, de AWS o del equipo:

| Pendiente | Responsable | Impacto |
|---|---|---|
| MFA en las cuentas de Porkbun, Cloudflare y AWS, y renovación automática del dominio | Dueños de cada cuenta | Protege contra la toma de cuentas |
| Exportar la estimación de la calculadora de AWS (sección 6) | Equipo | Requisito de la convocatoria |
| Commits propios de todos los integrantes en este repositorio | Equipo | Requisito: el historial se revisa |
| Completar integrantes y la tabla de contribución individual | Equipo | Requisito del reporte |

### Tabla de contribución individual

| Integrante | Responsabilidad principal | Evidencia (commits o archivos) |
|---|---|---|
| Rangel Mata Jose Luis (zeedatik) | Dirección técnica y operación: cuenta y presupuesto de AWS, aplicación de la infraestructura con Terraform, servidor y red (k3s, dominio y túnel de Cloudflare), endurecimiento del servidor y validación de los resultados. [Revisar y ajustar a la aportación real] | Commits del repositorio (cuenta de GitHub `zeedatik`), salvo los del bot de costos; ejecución de `terraform apply` y de los scripts de `scripts/` en el servidor; configuración de Cloudflare y del dominio; ver `docs/bitacora.md` |
| [Completar] | [Completar] | [Completar] |
| [Completar] | [Completar] | [Completar] |

---

## 12. Herramientas y uso de inteligencia artificial generativa

La convocatoria permite el uso de IA generativa siempre que se declare. Se declara lo siguiente:

| Herramienta | Para qué se usó |
|---|---|
| Claude Code (Anthropic, modelos Claude Sonnet 5.5) | Asistente de programación y operación bajo la dirección del equipo: código del API, worker y front; Terraform; manifiestos de Kubernetes; scripts de despliegue y de evidencias; pruebas automáticas; redacción de documentación. Parte del trabajo se delegó en subagentes para tareas acotadas (rediseño visual del front, pruebas de navegador, panel de observabilidad) y cada resultado se revisó antes de desplegarse |
| Terraform | Infraestructura como código de AWS |
| k3s y kubectl | Kubernetes y su operación |
| Docker | Construcción de imágenes y entornos de prueba desechables |
| k6 | Prueba de carga |
| Playwright (Chromium sin pantalla) | Pruebas de la interfaz web |
| pytest y moto | Pruebas del backend con AWS simulado |
| Cloudflare (DNS, Tunnel, WARP) | Publicación y acceso de administración sin abrir puertos |
| fail2ban, ufw, sshd | Endurecimiento del servidor |

Las decisiones de arquitectura, las aprobaciones de despliegue y la responsabilidad de entender y poder modificar en vivo cada
pieza son del equipo.

---

## 13. Estructura del repositorio

```
infra/       Terraform (red, seguridad, datos, ECR, EKS opcional, Cognito, mensajería, presupuesto, IAM)
k8s/         Manifiestos de Kubernetes, políticas de red, respaldos, prueba de restauración y prueba de carga
services/    tickets-service y notifications-service
frontend/    Sitio web, configuración de nginx y lista de IPs bloqueadas
scripts/     Instalación de k3s, despliegue, pruebas, evidencias, endurecimiento del host y generación del .env
tests/       Pruebas del backend (pytest) y de la web (Playwright)
docs/        Arquitectura y SLOs, bitácora y evidencias
```

Bitácora del proyecto: `docs/bitacora.md`. Arquitectura y SLOs: `docs/arquitectura.md`.
