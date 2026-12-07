#!/usr/bin/env bash
# Construye las imagenes, las sube al registro local (127.0.0.1:5000) y aplica los manifiestos de k8s/.
# Se ejecuta EN EL SERVIDOR, como usuario normal (sin sudo), desde la raiz del proyecto:
#   bash scripts/k8s-deploy.sh             # primer despliegue o cambios en manifiestos
#   bash scripts/k8s-deploy.sh --restart   # ademas reinicia los pods para tomar imagenes nuevas
# Requisitos: k3s instalado (scripts/install-k3s.sh) y un .env con los valores de `terraform output`.
set -euo pipefail
cd "$(dirname "$0")/.."
export KUBECONFIG="${KUBECONFIG:-$HOME/.kube/config}"

REG=localhost:5000/mesa
NS=mesa-ayuda
[ -f .env ] || { echo "Falta .env en $(pwd)"; exit 1; }
kubectl version --request-timeout=10s >/dev/null 2>&1 || { echo "kubectl no llega al cluster (kubeconfig?)"; exit 1; }

echo "== 1/5 Construyendo imagenes"
docker build -q -t "$REG/tickets-service:latest" services/tickets-service >/dev/null
docker build -q -t "$REG/notifications-service:latest" services/notifications-service >/dev/null
docker build -q -t "$REG/frontend:latest" frontend >/dev/null
echo "   listas"

echo "== 2/5 Subiendo al registro local"
for img in tickets-service notifications-service frontend; do
  docker push -q "$REG/$img:latest" >/dev/null
done
echo "   subidas"

echo "== 3/5 Namespace y secretos (los valores nunca se imprimen)"
kubectl apply -f k8s/00-namespace.yaml >/dev/null
kubectl -n "$NS" create secret generic mesa-secrets --from-env-file=.env --dry-run=client -o yaml \
  | kubectl apply -f - >/dev/null
echo "   secreto mesa-secrets actualizado"

echo "== 4/5 Aplicando manifiestos"
kubectl apply -f k8s/10-postgres.yaml >/dev/null
kubectl -n "$NS" rollout status statefulset/postgres --timeout=180s
kubectl apply -f k8s/20-tickets-service.yaml -f k8s/30-notifications-service.yaml \
              -f k8s/40-frontend.yaml -f k8s/50-networkpolicies.yaml >/dev/null
if [ "${1:-}" = "--restart" ]; then
  kubectl -n "$NS" rollout restart deployment/tickets-service deployment/notifications-service deployment/frontend >/dev/null
fi

echo "== 5/5 Esperando a que todo quede listo"
kubectl -n "$NS" rollout status deployment/tickets-service --timeout=240s
kubectl -n "$NS" rollout status deployment/notifications-service --timeout=120s
kubectl -n "$NS" rollout status deployment/frontend --timeout=120s
echo
kubectl -n "$NS" get pods,hpa,svc
