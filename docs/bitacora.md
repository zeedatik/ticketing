# Bitacora del proyecto

Registro cronologico de decisiones, avances e incidentes. Cada integrante debe agregar sus propias entradas y
confirmarlas con su usuario de Git, porque el historial se revisa.

## 6 de diciembre de 2026
- **Cuenta de AWS:** se dejo de usar el usuario raiz. Se trabaja con un usuario IAM administrador con MFA.
- **Infraestructura como codigo:** `terraform apply` creo 53 recursos (red, KMS, CloudTrail, ECR, Cognito con tres grupos,
  SNS, SQS con DLQ, SES, presupuesto con alertas e IAM de minimo privilegio). Se corrigieron dos errores del modulo original
  (borrado forzado del repositorio ECR y un filtro faltante en el ciclo de vida del bucket de CloudTrail). Los componentes
  costosos (EKS, NAT, RDS) quedaron apagados por banderas.
- **Aplicacion:** API de tickets (FastAPI), worker de notificaciones y front. Pruebas automaticas contra PostgreSQL real con AWS simulado.
- **Despliegue inicial** en servidor propio con Docker Compose. Acceso de administracion por SSH solo con llave a traves de
  un tunel privado de Cloudflare (WARP).

## 7 de diciembre de 2026
### Seguridad
- Se aplico una revision de seguridad guiada por un plan priorizado. Resultados: documentacion de la API oculta al publico,
  limites de tasa (mas estrictos en login y registro), CSP con hash del script, HSTS, cabeceras de seguridad, bloqueo de IPs,
  contenedores sin root con sistema de archivos de solo lectura y limites de recursos.
- Endurecimiento del host: fail2ban, SSH con limites de intentos y restriccion de origen por firewall.
- Cognito revisado: contraseña minima de 8 caracteres con mayuscula, minuscula y numero; MFA apagado (decision de alcance del MVP).

### Dominio y correo
- Dominio propio migrado a Cloudflare conservando todos los registros existentes. Publicacion de la aplicacion por Cloudflare Tunnel.
- **Incidente:** los correos de notificacion llegaban a spam porque salian a nombre de una cuenta personal de Gmail a traves de SES.
  **Solucion:** identidad de dominio propio en SES con DKIM y remitente de ese dominio; permisos de IAM acotados a ese remitente.
- La aplicacion solicita automaticamente la verificacion del correo de cada usuario cuando confirma su cuenta (SES esta en sandbox).

### Funcionalidad
- Perfil de usuario editable (correo y rol de solo lectura).
- Portada de bienvenida, rediseño visual sobrio estilo consola de service desk y panel **Sistema** para administradores
  con datos de observabilidad.
- Sesion persistente en `localStorage`, enrutado con historial del navegador (boton Atras) y logo que lleva al inicio.

### Kubernetes
- Migracion de Docker Compose a **k3s** en el mismo servidor: Deployments con autoescalado (HPA), PodDisruptionBudget,
  PostgreSQL como StatefulSet con volumen persistente, Secrets cifrados en reposo, NetworkPolicy con denegacion por defecto
  y RBAC de solo lectura para el panel de observabilidad.
- **Incidente:** al arrancar dos replicas del API a la vez, ambas intentaron crear las tablas y una fallo con `UniqueViolation`.
  **Solucion:** candado transaccional de PostgreSQL (`pg_advisory_xact_lock`) en la migracion y prueba automatica de concurrencia.
- **Incidente:** un script de endurecimiento terminaba en silencio por el uso de `yes |` con `set -o pipefail`.
  **Solucion:** `ufw --force delete` y revision de las demas tuberias con `grep -q`.
- Se hizo un respaldo de la base de datos antes del cambio y el volumen anterior se conservo para poder revertir.

## Resultados de las pruebas (7 de diciembre de 2026)
| Prueba | Resultado | Evidencia |
|---|---|---|
| Pruebas automaticas del backend | 19 correctas (API, roles, JWT, SNS-SQS-SES, idempotencia, perfil, panel, migracion concurrente) | `tests/test_mvp.py` |
| Pruebas de la web en navegador real | 230 correctas, 0 fallas, 0 peticiones externas | `docs/evidencias/web-resultado-final.txt`, `docs/evidencias/web/` |
| Prueba de carga (120 usuarios virtuales, 3,5 min) | 184 485 peticiones, 0 por ciento de errores, p95 de 182 ms (objetivo 800 ms) | `docs/evidencias/carga-autoescalado.txt` |
| Autoescalado | API de 2 a 6 replicas y front de 2 a 4 en menos de 90 s | `docs/evidencias/carga-autoescalado.txt` |
| Failover (pod del API y del front eliminados bajo trafico) | 200 de 200 pares correctos; los pods nuevos estaban listos en menos de 20 s (el del front en menos de 6 s) | `docs/evidencias/failover.txt` |
| Respaldo y restauracion | Restauracion de un respaldo con datos (2 usuarios, 2 tickets, 2 comentarios, 4 notificaciones) en una base temporal | `docs/evidencias/respaldo-restauracion.txt` |
| Seguridad de Kubernetes | Sin root, solo lectura, RBAC de lectura, politicas de red con conexiones permitidas y bloqueadas verificadas | `docs/evidencias/seguridad-k8s.txt` |

### Hallazgos de las pruebas y su correccion
- **Pruebas web:** los contadores "Abiertos" y "Urgentes" no coincidian con la lista al hacer clic (se agregaron los filtros
  "Abiertos" y "Activos"); el menu movil cerrado era enfocable con Tab; el aviso de error de un campo reemplazaba la pista de
  accesibilidad; contraste insuficiente de los numeros de los indicadores en modo oscuro; los datos permanecian en el DOM oculto
  tras cerrar sesion.
- **Respaldo:** el primer respaldo aceptaba un archivo vacio si `pg_dump` fallaba, y un pod nuevo no podia conectar a PostgreSQL
  durante cerca de 1 s por la propagacion de la politica de red. Se valida el cierre del volcado y los jobs esperan con reintentos.
- **Cognito:** el login revelaba si un correo existia. Se activo `PreventUserExistenceErrors`.

## Cierre del proyecto (7 de diciembre de 2026)
- **Auditoria:** se activo la validacion de integridad de los archivos de CloudTrail (cambio en sitio, sin costo).
- **Evidencias reproducibles:** scripts `collect-evidence.sh`, `run-tests.sh` y `verify-security.sh` regeneran como texto las evidencias,
  porque el servidor no tiene interfaz grafica. Al revisarlas se corrigieron afirmaciones imprecisas del propio reporte: SNS usa la llave
  administrada por AWS y SQS su cifrado propio (no la llave KMS del proyecto), y la rotacion de la llave se consulta por su ID.
- **Reporte final:** el README se reescribio como reporte con la rubrica, las decisiones por fase, los SLOs medidos, la seguridad,
  los costos y el mapa de evidencias, declarando tambien las limitaciones (datos sin particionar ni replicar, un solo nodo).
- **Operacion sin supervision:** se verifico que tras un reinicio arrancan solos k3s, Docker, cloudflared, fail2ban, el firewall y SSH,
  que el registro de imagenes conserva sus datos y que no hay reinicio automatico por actualizaciones.

- **Costos que se actualizan solos:** un flujo diario de GitHub Actions lee el gasto del presupuesto de AWS y reescribe la seccion de
  costos del README y `docs/evidencias/costos-diarios.csv`. Usa un rol de solo lectura de un unico presupuesto, que solo este repositorio
  puede asumir por OIDC (sin llaves ni tokens guardados). La consulta no tiene costo.

- **Cloudflare:** se activaron Always Use HTTPS (http responde 301 hacia https), la regla de tasa `limite-auth` sobre `/api/v1/auth/*` y Bot Fight Mode.

## Pendiente
- Reporte final: tabla de contribucion individual, tabla de costos con la calculadora de AWS y resultados de los SLOs.
- Commits de todos los integrantes del equipo.
