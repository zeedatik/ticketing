# Pruebas web (front) de Mesa de Ayuda

Script unico: `webtest.mjs` (Playwright + Chromium headless). Toda la API (`/api/v1/**`)
se simula con `context.route()`, el token es un JWT falso y cualquier peticion a un host
distinto de 127.0.0.1 se aborta y se registra. No usa Cognito, AWS ni credenciales reales.

Cubre 11 escenarios: portada, navegacion publica, sesion persistente, historial/Atras
(incluye un fuzz de 60 pasos), roles y menu, panel Sistema (autorefresco), tickets y perfil,
seguridad (XSS, CSP, cabeceras), responsive, accesibilidad y teclado.

## Ejecucion con Docker (en el servidor donde el front escucha en 127.0.0.1:8080)

    mkdir -p $HOME/webtest && cp webtest.mjs $HOME/webtest/ && cd $HOME/webtest
    IMG=mcr.microsoft.com/playwright:v1.49.1-noble
    docker run --rm --network host --ipc=host --memory 2g --user 1000:1000 -e HOME=/tmp \
      -v $HOME/webtest:/work -w /work $IMG sh -c 'npm init -y >/dev/null && npm pkg set type=module && npm i playwright@1.49.1 --no-audit --no-fund'
    docker run --rm --network host --ipc=host --memory 2g --user 1000:1000 -e HOME=/tmp \
      -v $HOME/webtest:/work -w /work $IMG node webtest.mjs

Salida: lineas PASA/FALLA/INFO por comprobacion, `out/results.json` y capturas PNG en `out/`.
Variables: `BASE_URL` (def. http://127.0.0.1:8080), `OUT_DIR` (def. /work/out). Dura unos 3 minutos.
