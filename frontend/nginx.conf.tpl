# nginx del front (imagen sin privilegios, escucha en 8080).
# __SCRIPT_HASH__ lo sustituye csp.py durante el build con el hash del <script> de index.html.

# --- Limites por IP real del cliente ---
limit_req_zone $binary_remote_addr zone=api:10m rate=20r/s;
limit_req_zone $binary_remote_addr zone=auth:10m rate=10r/m;   # login, registro y confirmacion
limit_conn_zone $binary_remote_addr zone=perip:10m;
limit_req_status 429;
limit_conn_status 429;

# Cloudflare siempre agrega CF-Connecting-IP. Si falta, la peticion es local (tunel SSH).
# La documentacion de la API solo se sirve a peticiones locales.
map $http_cf_connecting_ip $docs_blocked {
  default 1;
  ""      0;
}

# IPs bloqueadas (ver blocklist.conf): 403 inmediato antes de cualquier otro procesamiento.
geo $blocked_ip {
  default 0;
  include snippets/blocklist.conf;
}

# Forzar HTTPS: estas cabeceras solo se envian cuando la visita llego por HTTPS.
# (En http://localhost por el tunel SSH no se aplican, para no romper las pruebas locales.)
map $http_x_forwarded_proto $hsts {
  https   "max-age=15552000; includeSubDomains";
  default "";
}
map $http_x_forwarded_proto $csp_upgrade {
  https   "; upgrade-insecure-requests";
  default "";
}

server {
  listen 8080;
  server_name _;
  server_tokens off;

  # IP real del visitante: solo se confia en la cabecera si la conexion viene de la red local/docker
  set_real_ip_from 127.0.0.1;
  set_real_ip_from 10.0.0.0/8;
  set_real_ip_from 172.16.0.0/12;
  set_real_ip_from 192.168.0.0/16;
  real_ip_header CF-Connecting-IP;

  client_max_body_size 1m;
  client_header_timeout 10s;
  client_body_timeout 10s;
  send_timeout 15s;
  keepalive_timeout 15s;
  limit_conn perip 30;

  if ($blocked_ip) { return 403; }
  if ($request_method !~ ^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$) { return 405; }

  # Archivos ocultos nunca
  location ~ /\. { return 404; }

  # Salud interna del contenedor
  location = /nginx-health {
    access_log off;
    default_type text/plain;
    return 200 "ok\n";
  }

  location = /healthz {
    limit_req zone=api burst=20 nodelay;
    include snippets/proxy.conf;
    proxy_pass http://tickets-service:8000;
  }

  # Documentacion de la API: solo local (sin cabecera de Cloudflare)
  location ~ ^/api/(docs|redoc|openapi\.json) {
    if ($docs_blocked) { return 404; }
    include snippets/security-headers.conf;
    include snippets/proxy.conf;
    proxy_pass http://tickets-service:8000;
  }

  # Login / registro / confirmacion: limite estricto contra fuerza bruta y spam de correos
  location /api/v1/auth/ {
    limit_req zone=auth burst=10 nodelay;
    limit_req zone=api burst=40 nodelay;
    include snippets/security-headers.conf;
    add_header Cache-Control "no-store" always;
    include snippets/proxy.conf;
    proxy_pass http://tickets-service:8000;
  }

  location /api/ {
    limit_req zone=api burst=40 nodelay;
    include snippets/security-headers.conf;
    add_header Cache-Control "no-store" always;
    include snippets/proxy.conf;
    proxy_pass http://tickets-service:8000;
  }

  # Front estatico. no-cache: el navegador siempre revalida y ve las versiones nuevas.
  location / {
    root /usr/share/nginx/html;
    try_files $uri /index.html;
    include snippets/security-headers.conf;
    add_header Cache-Control "no-cache" always;
    add_header Content-Security-Policy "default-src 'none'; script-src 'sha256-__SCRIPT_HASH__'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'$csp_upgrade" always;
  }
}
