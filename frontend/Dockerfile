# Etapa 1: genera nginx.conf con el hash CSP del script actual
FROM python:3.12-alpine AS prep
WORKDIR /w
COPY index.html nginx.conf.tpl csp.py ./
RUN python csp.py

# Etapa 2: nginx SIN privilegios (no corre como root, escucha en 8080)
FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY --from=prep /w/default.conf /etc/nginx/conf.d/default.conf
COPY security-headers.conf proxy.conf blocklist.conf /etc/nginx/snippets/
COPY index.html /usr/share/nginx/html/index.html
