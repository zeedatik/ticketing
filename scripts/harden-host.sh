#!/usr/bin/env bash
# Endurecimiento del host (Ubuntu 24.04) para el servidor de Mesa de Ayuda.
# Se ejecuta EN EL SERVIDOR con sudo. Es idempotente y seguro de repetir.
#
#   sudo bash harden-host.sh apply <IP_DE_TU_MAC>       # fail2ban + SSH + firewall (IP de tu Mac)
#   sudo bash harden-host.sh status                    # estado de todo
#   sudo bash harden-host.sh add-ip <IP_OTRA_MAQUINA> "nombre"   # permitir otra maquina por SSH
#   sudo bash harden-host.sh close-lan <IP_DE_TU_MAC>   # SOLO tras probar una 2a sesion SSH
#
# 'apply' NO cierra el acceso actual: agrega reglas y las prueba. 'close-lan' es el paso que
# deja SSH solo para las IP que registraste (tu Mac y las que agregues con add-ip).
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Ejecuta con sudo: sudo bash $0 $*"; exit 1; }
ADMIN_USER="${SUDO_USER:-zeedatik}"
IP_RE='^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$'
valid_ip() { [[ "$1" =~ $IP_RE ]]; }

apply() {
  local mac="${1:-}"
  valid_ip "$mac" || { echo "Falta la IP de tu Mac. Ej: sudo bash $0 apply <IP_DE_TU_MAC>"; exit 1; }

  echo "== 1/4 fail2ban (bloquea IPs con intentos fallidos de SSH)"
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq fail2ban >/dev/null
  cat > /etc/fail2ban/jail.d/10-mesa.local <<EOF
[DEFAULT]
# Tu Mac nunca se banea a si misma
ignoreip = 127.0.0.1/8 ::1 ${mac}
bantime = 1h
findtime = 10m
maxretry = 4
bantime.increment = true

[sshd]
enabled = true
backend = systemd
EOF
  systemctl enable --now fail2ban >/dev/null 2>&1
  systemctl restart fail2ban
  sleep 2
  fail2ban-client status sshd | sed 's/^/   /'

  echo "== 2/4 SSH: limites y menos superficie (llave sigue siendo obligatoria)"
  cat > /etc/ssh/sshd_config.d/01-hardening.conf <<EOF
# Mesa de Ayuda: endurecimiento adicional (la contrasena y root ya estaban desactivados)
MaxAuthTries 3
LoginGraceTime 20
PermitEmptyPasswords no
X11Forwarding no
AllowUsers ${ADMIN_USER}
ClientAliveInterval 300
ClientAliveCountMax 2
# Se mantiene AllowTcpForwarding por defecto: lo necesita 'ssh -L 8080:localhost:8080'
EOF
  if sshd -t; then
    systemctl reload ssh
    echo "   sshd recargado (tu sesion actual no se corta)"
  else
    rm -f /etc/ssh/sshd_config.d/01-hardening.conf
    echo "   ERROR de configuracion: se revirtio el cambio"; exit 1
  fi

  echo "== 3/4 Firewall: solo tu Mac con limite de conexiones (se inserta ANTES de las reglas de LAN)"
  ufw status | grep "Status: active" >/dev/null || { echo "   ufw esta inactivo; no lo activo yo. Revisalo antes."; exit 1; }
  ufw insert 1 limit from "$mac" to any port 22 proto tcp comment "SSH Mac Luis" >/dev/null
  echo "   regla agregada"

  echo "== 4/4 Estado"
  ufw status numbered | sed 's/^/   /'
  cat <<EOF

LISTO. Las reglas amplias de la LAN (192.168.1.0/24 y 192.168.100.0/24) siguen activas,
asi que NO puedes quedarte fuera. Para cerrar el acceso a todo lo que no sea tu Mac:
  1) Abre OTRA terminal en tu Mac y conectate: ssh -i ~/.ssh/<tu_llave> ${ADMIN_USER}@<IP_DEL_SERVIDOR>
  2) Si entra bien, ejecuta:  sudo bash $0 close-lan ${mac}
EOF
}

add_ip() {
  local ip="${1:-}" name="${2:-extra}"
  valid_ip "$ip" || { echo "Uso: sudo bash $0 add-ip <IP> \"nombre\""; exit 1; }
  ufw insert 1 limit from "$ip" to any port 22 proto tcp comment "SSH ${name}" >/dev/null
  echo "IP ${ip} (${name}) puede conectarse por SSH."
  echo "Recuerda: tambien necesita su LLAVE PUBLICA en /home/${ADMIN_USER}/.ssh/authorized_keys"
  ufw status numbered | grep -E "SSH|22" | sed 's/^/   /'
}

close_lan() {
  local mac="${1:-}"
  valid_ip "$mac" || { echo "Uso: sudo bash $0 close-lan <IP_de_tu_Mac>"; exit 1; }
  ufw status | grep -F "$mac" >/dev/null || { echo "No existe la regla de ${mac}. Ejecuta primero 'apply'."; exit 1; }
  local n deleted=0
  # se borran de mayor a menor numero para no desfasar la numeracion
  while n=$(ufw status numbered | grep -E "22.*ALLOW IN +192\.168\.(1|100)\.0/24" | tail -1 | sed -E 's/^\[ *([0-9]+)\].*/\1/'); [ -n "$n" ]; do
    ufw --force delete "$n" >/dev/null
    deleted=$((deleted+1))
    [ "$deleted" -lt 10 ] || break
  done
  echo "Reglas amplias de LAN eliminadas: ${deleted}"
  ufw status numbered | sed 's/^/   /'
  echo "SSH ahora solo desde las IP registradas. El tunel de Cloudflare/WARP sigue funcionando"
  echo "(entra por la interfaz local del propio servidor)."
}

status() {
  echo "== ufw"; ufw status numbered
  echo "== fail2ban"; fail2ban-client status sshd 2>&1 || echo "fail2ban no instalado"
  echo "== sshd (valores efectivos)"
  sshd -T 2>/dev/null | grep -iE "^(passwordauthentication|permitrootlogin|maxauthtries|logingracetime|x11forwarding|allowusers|allowtcpforwarding)" | sed 's/^/   /'
  echo "== actualizaciones automaticas"; systemctl is-enabled unattended-upgrades
}

case "${1:-}" in
  apply)     shift; apply "$@" ;;
  add-ip)    shift; add_ip "$@" ;;
  close-lan) shift; close_lan "$@" ;;
  status)    status ;;
  *) sed -n '2,12p' "$0"; exit 1 ;;
esac
