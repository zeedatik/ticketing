#!/usr/bin/env bash
# Ejecuta la suite de pruebas del backend en contenedores desechables: un PostgreSQL temporal y Python con AWS simulado (moto).
# No toca produccion. Requiere Docker. Se ejecuta desde la raiz del proyecto:
#   bash scripts/run-tests.sh | tee docs/evidencias/tests-backend.txt
set -euo pipefail
cd "$(dirname "$0")/.."

NET=mesa-test-net
DB=mesa-test-db
cleanup() {
  docker rm -f "$DB" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

docker network create "$NET" >/dev/null
docker run -d --name "$DB" --network "$NET" -e POSTGRES_USER=mesa -e POSTGRES_DB=mesa \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine >/dev/null
for _ in $(seq 1 30); do
  docker exec "$DB" pg_isready -U mesa -d mesa >/dev/null 2>&1 && break
  sleep 1
done

echo "Pruebas del backend (PostgreSQL 16 temporal, AWS simulado con moto)"
docker run --rm --network "$NET" \
  -e TEST_DATABASE_URL="postgresql://mesa@$DB:5432/mesa" -e PYTHONDONTWRITEBYTECODE=1 \
  -v "$PWD/services:/work/services:ro" -v "$PWD/tests:/work/tests:ro" -w /work python:3.12-slim bash -c '
    pip install -q --no-cache-dir -r services/tickets-service/requirements.txt \
      -r services/notifications-service/requirements.txt pytest httpx "moto[sns,sqs,ses]" >/dev/null 2>&1
    python -m pytest tests -p no:cacheprovider -v -W ignore --tb=short 2>&1'
