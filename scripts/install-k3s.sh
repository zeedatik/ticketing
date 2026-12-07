#!/usr/bin/env bash
# Instala k3s (Kubernetes ligero) en el servidor y lo deja listo para desplegar Mesa de Ayuda.
# Se ejecuta EN EL SERVIDOR con sudo:   sudo bash install-k3s.sh
# Es idempotente: se puede repetir sin romper nada.
#
# Decisiones de seguridad:
#  - Traefik y servicelb desactivados: no se abre ningun puerto 80/443 en el host.
#  - Los NodePort escuchan SOLO en 127.0.0.1 (kube-proxy nodeport-addresses) y en el rango 8080-8090,
#    asi el front sigue en 127.0.0.1:8080 y el tunel de Cloudflare no cambia.
#  - Secretos cifrados en reposo en etcd (secrets-encryption).
#  - Registro local de imagenes solo en 127.0.0.1:5000 (sin exponer a la red).
#  - El firewall solo deja que los pods lleguen a la API (6443) y al kubelet (10250).
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Ejecuta con sudo: sudo bash $0"; exit 1; }
ADMIN_USER="${SUDO_USER:-zeedatik}"
ADMIN_HOME="$(getent passwd "$ADMIN_USER" | cut -d: -f6)"

echo "== 1/6 Registro local de imagenes en 127.0.0.1:5000"
if docker ps -a --format '{{.Names}}' | grep -x registry >/dev/null; then
  docker start registry >/dev/null 2>&1 || true
else
  docker run -d --restart=always --name registry -p 127.0.0.1:5000:5000 --memory 128m registry:2 >/dev/null
fi
echo "   registro listo"

echo "== 2/6 Configuracion de k3s"
mkdir -p /etc/rancher/k3s
cat > /etc/rancher/k3s/registries.yaml <<'EOF'
mirrors:
  "localhost:5000":
    endpoint:
      - "http://localhost:5000"
EOF
cat > /etc/rancher/k3s/config.yaml <<'EOF'
write-kubeconfig-mode: "0600"
secrets-encryption: true
disable:
  - traefik
  - servicelb
service-node-port-range: "8080-8090"
kube-proxy-arg:
  - "nodeport-addresses=127.0.0.0/8"
EOF
echo "   config escrita en /etc/rancher/k3s/"

echo "== 3/6 Firewall: pods -> API y kubelet (nada mas)"
if ufw status | grep "Status: active" >/dev/null; then
  ufw allow from 10.42.0.0/16 to any port 6443 proto tcp comment 'k3s pods a API' >/dev/null
  ufw allow from 10.42.0.0/16 to any port 10250 proto tcp comment 'k3s metrics a kubelet' >/dev/null
  echo "   reglas agregadas"
else
  echo "   ufw inactivo: no se tocan reglas"
fi

echo "== 4/6 Instalacion de k3s (instalador oficial, canal stable)"
curl -sfL https://get.k3s.io -o /tmp/k3s-install.sh
INSTALL_K3S_CHANNEL=stable sh /tmp/k3s-install.sh >/tmp/k3s-install.log 2>&1 || { tail -20 /tmp/k3s-install.log; exit 1; }
rm -f /tmp/k3s-install.sh
echo "   instalado: $(k3s --version | head -1)"

echo "== 5/6 Esperando al nodo"
for i in $(seq 1 60); do
  if k3s kubectl get nodes 2>/dev/null | grep -w Ready >/dev/null; then break; fi
  sleep 3
done
k3s kubectl get nodes

echo "== 6/6 kubectl para el usuario ${ADMIN_USER}"
install -d -m 700 -o "$ADMIN_USER" -g "$ADMIN_USER" "$ADMIN_HOME/.kube"
install -m 600 -o "$ADMIN_USER" -g "$ADMIN_USER" /etc/rancher/k3s/k3s.yaml "$ADMIN_HOME/.kube/config"
echo "   kubeconfig en $ADMIN_HOME/.kube/config (solo lectura para ${ADMIN_USER})"

cat <<EOF

LISTO. Verifica con:  kubectl get nodes ; kubectl get pods -A
Los pods de kube-system tardan 1-2 minutos en quedar Running (metrics-server incluido).
Avisame cuando termine y sigo con el despliegue de la aplicacion.
EOF
