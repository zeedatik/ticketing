// Prueba de carga con k6 contra el front (nginx) -> API -> base de datos.
// Se ejecuta DESDE EL SERVIDOR (el front solo escucha en 127.0.0.1:8080):
//   docker run --rm -i --network host -e EMAIL -e PASSWORD grafana/k6 run - < k8s/loadtest/k6.js
// EMAIL y PASSWORD son de una cuenta de prueba (se leen del entorno de tu terminal; no se guardan).
// Cada usuario virtual manda una IP distinta en CF-Connecting-IP para simular clientes diferentes
// (nginx aplica 20 peticiones/s por IP; sin esto toda la carga saldria de una sola IP y se limitaria).
import http from 'k6/http';
import { check, sleep } from 'k6';

// Las respuestas 401 de la API (peticiones sin token) son esperadas y no cuentan como error
http.setResponseCallback(http.expectedStatuses(200, 401));

const BASE = __ENV.BASE_URL || 'http://127.0.0.1:8080';

export const options = {
  stages: [
    { duration: '30s', target: 20 },
    { duration: '2m', target: 120 },
    { duration: '30s', target: 120 },
    { duration: '30s', target: 0 },
  ],
  thresholds: {
    http_req_failed: ['rate<0.02'],     // SLO: menos de 2 % de errores
    http_req_duration: ['p(95)<800'],   // SLO: p95 de latencia menor a 800 ms
  },
};

export function setup() {
  if (!__ENV.EMAIL || !__ENV.PASSWORD) return { token: null };
  const r = http.post(`${BASE}/api/v1/auth/login`, JSON.stringify({ email: __ENV.EMAIL, password: __ENV.PASSWORD }), {
    headers: { 'Content-Type': 'application/json' },
  });
  check(r, { 'login ok': (x) => x.status === 200 });
  return { token: r.status === 200 ? r.json('id_token') : null };
}

export default function (data) {
  const ip = `203.0.${Math.floor(__VU / 250)}.${(__VU % 250) + 1}`;
  const h = { 'CF-Connecting-IP': ip };
  const auth = data.token ? { ...h, Authorization: `Bearer ${data.token}` } : h;

  check(http.get(`${BASE}/`, { headers: h }), { 'front 200': (r) => r.status === 200 });
  check(http.get(`${BASE}/healthz`, { headers: h }), { 'health 200': (r) => r.status === 200 });
  // Con cuenta de prueba: consultas reales (JWT + base de datos). Sin cuenta: la API responde 401, pero la
  // peticion igual recorre nginx, el servicio y la validacion del JWT, que es suficiente para cargar la CPU.
  const esperado = data.token ? 200 : 401;
  check(http.get(`${BASE}/api/v1/tickets?page_size=50`, { headers: auth }), { 'tickets': (r) => r.status === esperado });
  check(http.get(`${BASE}/api/v1/users/me`, { headers: auth }), { 'me': (r) => r.status === esperado });
  check(http.get(`${BASE}/api/v1/users/me/notifications`, { headers: auth }), { 'avisos': (r) => r.status === esperado });
  sleep(0.2);
}
