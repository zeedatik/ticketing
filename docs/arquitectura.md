# Arquitectura y SLOs

## Diagrama

```mermaid
flowchart TB
  U[Navegador] -->|HTTPS, HSTS, TLS 1.2+| CF[Cloudflare: DNS, TLS, reglas de tasa, Bot Fight Mode]
  CF -->|Tunel cifrado| CD[cloudflared en el host]
  CD -->|http://localhost:8080 solo loopback| NP[NodePort 8080]

  subgraph K3S[k3s - un nodo - namespace mesa-ayuda]
    NP --> FE[frontend: nginx sin privilegios\nHPA 2 a 4 - CSP - limites de tasa]
    FE -->|:8000| API[tickets-service: FastAPI\nHPA 2 a 6 - PDB]
    API -->|:5432| PG[(PostgreSQL\nStatefulSet + PVC)]
    NS[notifications-service: worker] -->|:5432| PG
    API -.->|lectura RBAC| K8S[API de Kubernetes\nmetrics-server]
  end

  API -->|HTTPS 443| COG[AWS Cognito\nregistro, login, grupos]
  API -->|publica evento| SNS[AWS SNS]
  SNS --> SQS[AWS SQS]
  SQS -->|reintentos| DLQ[AWS SQS DLQ]
  SQS --> NS
  NS -->|HTTPS 443| SES[AWS SES\ndominio propio con DKIM]
  SES --> MAIL[Correo del usuario]

  TF[Terraform] -.->|aprovisiona| COG
  TF -.-> SNS
  TF -.-> SQS
  TF -.-> SES
  TF -.-> IAM[IAM de minimo privilegio, KMS, presupuesto]
```

## Segmentacion de red (NetworkPolicy)
Todo el trafico esta denegado por defecto. Solo existen estos flujos:

| Origen | Destino | Puerto |
|---|---|---|
| Visitantes (por el tunel) | frontend | 8080 |
| frontend | tickets-service | 8000 |
| tickets-service, notifications-service | postgres | 5432 |
| tickets-service, notifications-service | AWS (solo internet publico) | 443 |
| tickets-service | API de Kubernetes (solo lectura) | 6443 |
| todos los pods | DNS del cluster | 53 |

La evidencia de pruebas reales de conexion (permitidas y bloqueadas) esta en `docs/evidencias/seguridad-k8s.txt` y se
regenera con `scripts/verify-security.sh`.

## Objetivos de nivel de servicio (SLOs)

| SLO | Objetivo | Como se mide |
|---|---|---|
| Disponibilidad del sitio | 99,5 % mensual | Comprobacion de `/healthz` por el dominio publico y `kubectl get pods` |
| Latencia de la API | p95 menor a 800 ms con 120 usuarios virtuales | Umbral en `k8s/loadtest/k6.js` |
| Tasa de errores | menos de 2 % de las peticiones | Umbral en `k8s/loadtest/k6.js` y contador 5xx del panel Sistema |
| Entrega de notificaciones | 95 % enviadas en menos de 60 s | Tabla `notifications_log` (estado SENT) y panel Sistema |
| Recuperacion ante falla de un pod | Sin interrupcion visible del servicio | Prueba de failover descrita en el README |

Los valores medidos de cada prueba se registran en la bitacora con fecha y evidencia.

## Decisiones principales
- **Kubernetes ligero (k3s) en servidor propio** en lugar de EKS: cumple el requisito de microservicios sobre Kubernetes sin
  el costo del plano de control y los nodos administrados. La infraestructura de EKS existe en Terraform apagada por bandera.
- **Servicios gestionados de AWS para lo que no conviene operar**: identidad (Cognito), mensajeria desacoplada con reintentos
  y cola de mensajes muertos (SNS, SQS) y correo (SES).
- **Cloudflare Tunnel** para publicar sin abrir puertos en el router ni en el firewall.
- **Secretos fuera del repositorio**, como Secret de Kubernetes con cifrado en reposo, inyectados clave por clave.
- **IAM de minimo privilegio**: la aplicacion solo publica en un tema, consume una cola, envia correo desde un remitente
  concreto y crea o consulta identidades de correo.
