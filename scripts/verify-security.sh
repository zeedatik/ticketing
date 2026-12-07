#!/usr/bin/env bash
# Evidencia de seguridad del despliegue en Kubernetes. Solo lectura y pruebas de conexion; no modifica nada.
# Se ejecuta EN EL SERVIDOR:   bash scripts/verify-security.sh | tee evidencia-seguridad.txt
# No imprime valores de secretos ni direcciones privadas del servidor.
set -uo pipefail
export KUBECONFIG="${KUBECONFIG:-$HOME/.kube/config}"
NS=mesa-ayuda
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# probe <deployment> <host> <puerto>: intenta una conexion TCP desde dentro de un pod (3 s de limite)
probe() {
  kubectl -n "$NS" exec "deploy/$1" -- python -c "
import socket
s = socket.socket()
s.settimeout(3)
try:
    s.connect(('$2', $3))
    print('CONECTA')
except socket.timeout:
    print('BLOQUEADO')
except Exception:
    print('RECHAZADO')
" 2>/dev/null || echo "sin python en el pod"
}

echo "################ 1. Contenedores: sin root, solo lectura, sin capacidades, con limites"
kubectl -n "$NS" get pods -o json > "$TMP/pods.json"
python3 - "$TMP/pods.json" <<'PY'
import json, sys
for p in json.load(open(sys.argv[1]))["items"]:
    pod_sc = p["spec"].get("securityContext", {})
    for c in p["spec"]["containers"]:
        sc = c.get("securityContext", {})
        lim = c.get("resources", {}).get("limits")
        print(
            f"{p['metadata']['name']:46s} "
            f"uid={sc.get('runAsUser', pod_sc.get('runAsUser'))} "
            f"noRoot={pod_sc.get('runAsNonRoot')} "
            f"soloLectura={sc.get('readOnlyRootFilesystem')} "
            f"allowPrivilegeEscalation={sc.get('allowPrivilegeEscalation')} "
            f"caps_drop={sc.get('capabilities', {}).get('drop')} "
            f"limites={lim}"
        )
PY
echo
echo "################ 2. RBAC: la API de tickets solo puede LEER su namespace"
SA="system:serviceaccount:$NS:tickets-service"
for v in "get pods" "list deployments.apps" "list horizontalpodautoscalers.autoscaling" "get pods.metrics.k8s.io"; do
  echo "puede $v en $NS: $(kubectl auth can-i $v -n $NS --as=$SA)"
done
for v in "delete pods" "create pods" "get secrets" "update deployments.apps"; do
  echo "puede $v en $NS: $(kubectl auth can-i $v -n $NS --as=$SA)   (esperado: no)"
done
echo "puede get pods en kube-system: $(kubectl auth can-i get pods -n kube-system --as=$SA)   (esperado: no)"
python3 - "$TMP/pods.json" <<'PY'
import json, sys
items = json.load(open(sys.argv[1]))["items"]
n = sum(1 for p in items if p["spec"].get("automountServiceAccountToken") is False)
print(f"pods sin token de servicio montado: {n} de {len(items)} (solo tickets-service lo necesita)")
PY
echo
echo "################ 3. Politicas de red: todo denegado salvo el flujo necesario"
kubectl -n "$NS" get networkpolicy
echo
echo "--- Conexiones que DEBEN funcionar"
echo "tickets-service -> postgres:5432            : $(probe tickets-service postgres 5432)"
echo "tickets-service -> AWS Cognito :443          : $(probe tickets-service cognito-idp.us-east-1.amazonaws.com 443)"
echo "notifications-service -> postgres:5432      : $(probe notifications-service postgres 5432)"
echo "--- Conexiones que DEBEN estar bloqueadas (BLOQUEADO = descartada, RECHAZADO = rechazada por la politica; ambas significan denegado)"
echo "tickets-service -> frontend:8080            : $(probe tickets-service frontend 8080)"
echo "tickets-service -> internet :80 (solo 443)  : $(probe tickets-service 1.1.1.1 80)"
echo "notifications-service -> tickets-service    : $(probe notifications-service tickets-service 8000)"
echo "notifications-service -> frontend:8080      : $(probe notifications-service frontend 8080)"
echo "frontend -> postgres:5432                   : $(kubectl -n $NS exec deploy/frontend -- sh -c 'nc -z -w3 postgres 5432 && echo CONECTA || echo BLOQUEADO' 2>/dev/null)"
echo
echo "################ 4. Exposicion del servicio"
NODEIP=$(kubectl get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}')
echo "front en loopback 127.0.0.1:8080           : $(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:8080/nginx-health)"
echo "front en la IP de la LAN (esperado 000)     : $(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://$NODEIP:8080/nginx-health")"
echo "puertos del host que escuchan en todas las interfaces:"
ss -ltnH | awk '{print $4}' | grep -E '^(\*|0\.0\.0\.0|\[::\]):' | sort -u | sed 's/^/   /'
echo
echo "################ 5. Secretos (solo nombres de claves, nunca valores)"
kubectl -n "$NS" get secret mesa-secrets -o json > "$TMP/secret.json"
python3 - "$TMP/secret.json" <<'PY'
import json, sys
print(sorted(json.load(open(sys.argv[1]))["data"].keys()))
PY
echo
echo "################ 6. Autoescalado y disponibilidad"
kubectl -n "$NS" get hpa
kubectl -n "$NS" get pdb
echo
echo "################ 7. Uso de recursos"
kubectl top pods -n "$NS" 2>/dev/null
