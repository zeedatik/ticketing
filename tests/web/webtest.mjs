// Pruebas E2E del front de Mesa de Ayuda (SPA de un solo archivo) con Playwright/Chromium.
//
// - Toda la API (/api/v1/**) se simula con context.route(): no se usa Cognito ni AWS.
// - Cualquier peticion a un host distinto de 127.0.0.1 se aborta y se registra.
// - El token es un JWT FALSO (solo se lee "exp" en el front).
// - Genera capturas en $OUT_DIR y un results.json con PASA/FALLA por comprobacion.
//
// Variables: BASE_URL (def. http://127.0.0.1:8080), OUT_DIR (def. /work/out)

import { chromium } from 'playwright';
import crypto from 'node:crypto';
import fs from 'node:fs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const OUT = process.env.OUT_DIR || '/work/out';
fs.mkdirSync(OUT, { recursive: true });

/* ------------------------------------------------------------------ utilidades */
const wait = ms => new Promise(r => setTimeout(r, ms));
const b64u = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
// JWT falso: header.payload.firma. expOffset en segundos (negativo = expirado).
const jwt = (expOffset = 3600) =>
  `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u({ sub: 'u-1', exp: Math.floor(Date.now() / 1000) + expOffset })}.${b64u('firma-falsa')}`;

const results = [];
let curSc = '?';
const ck = (name, ok, detail = '') => {
  results.push({ sc: curSc, name, ok: !!ok, detail: String(detail).slice(0, 400) });
  console.log(`${ok ? 'PASA ' : 'FALLA'} [E${curSc}] ${name}${ok ? '' : ' :: ' + String(detail).slice(0, 300)}`);
};
const info = (name, detail) => {
  results.push({ sc: curSc, name, ok: true, info: true, detail: String(detail).slice(0, 600) });
  console.log(`INFO  [E${curSc}] ${name} :: ${String(detail).slice(0, 300)}`);
};

/* ------------------------------------------------------------------ datos simulados */
const ID = n => `${n}0000000-0000-4000-8000-00000000000${n}`;
const now = Date.now();
const iso = ago => new Date(now - ago * 60000).toISOString();
const XSS1 = '<img src=x onerror=window.__xss=1>';
const XSS2 = '<script>window.__xss=1</script>';

function seedTickets() {
  const T = (n, title, status, priority, extra = {}) => ({
    id: ID(n), number: n, title, status, priority, description: `Descripcion del ticket ${n}`,
    requester_id: 'u-req', requester_name: 'Ana Prueba', requester_email: 'ana@example.test',
    assignee_id: null, assignee_name: null, assignee_email: null,
    created_at: iso(500 - n), updated_at: iso(60 * n), comments: [], ...extra,
  });
  return [
    T(1, 'Impresora de planta baja sin tinta', 'OPEN', 'MEDIUM'),
    T(2, 'No puedo acceder a la VPN', 'IN_PROGRESS', 'HIGH', { assignee_id: 'u-ag', assignee_name: 'Agente Uno', assignee_email: 'agente@example.test',
      comments: [{ id: 'c1', author_name: 'Agente Uno', author_email: 'agente@example.test', body: 'Revisando credenciales.', created_at: iso(30) }] }),
    T(3, XSS1, 'OPEN', 'LOW', { description: XSS2, comments: [{ id: 'c2', author_name: XSS1, author_email: 'x@example.test', body: XSS2 + ' ' + XSS1, created_at: iso(5) }] }),
    T(4, XSS2, 'RESOLVED', 'LOW'),
    T(5, 'Servidor de correo lento', 'OPEN', 'URGENT'),
    T(6, 'Solicitud de licencia', 'CLOSED', 'LOW'),
    T(7, 'Monitor parpadea', 'REOPENED', 'HIGH'),
    T(8, 'Titulo muy largo ' + 'x'.repeat(300), 'IN_PROGRESS', 'URGENT'),
  ];
}
const AGENTS = [
  { id: 'u-ag', name: 'Agente Uno', email: 'agente@example.test', role: 'agent' },
  { id: 'u-ag2', name: 'Agente Dos', email: 'agente2@example.test', role: 'agent' },
];
function seedSystem() {
  return {
    generated_at: new Date().toISOString(),
    service: { pod: 'tickets-service-abc12', uptime_seconds: 93784, requests_total: 1200, errors_5xx: 6, avg_latency_ms: 42.5 },
    cluster: {
      available: true, namespace: 'mesa-ayuda',
      deployments: [{ name: 'frontend', desired: 2, ready: 2, available: 2 }, { name: 'tickets-service', desired: 2, ready: 1, available: 1 }],
      hpa: [{ name: 'tickets-hpa', min: 1, max: 4, current_replicas: 2, desired_replicas: 2, cpu_current_pct: 45, cpu_target_pct: 70 }],
      pods: [
        { name: 'frontend-1', app: 'frontend', phase: 'Running', ready: true, restarts: 0, age_seconds: 4000, cpu_millicores: 3, memory_mib: 12 },
        { name: 'tickets-service-abc12', app: 'tickets', phase: 'Running', ready: true, restarts: 1, age_seconds: 93784, cpu_millicores: 120, memory_mib: 210 },
        { name: 'tickets-service-def34', app: XSS1, phase: 'Pending', ready: false, restarts: 3, age_seconds: 50, cpu_millicores: null, memory_mib: null },
      ],
    },
    tickets: { total: 8, by_status: { OPEN: 3, IN_PROGRESS: 2, RESOLVED: 1, CLOSED: 1, REOPENED: 1 }, by_priority: { URGENT: 2, HIGH: 2, MEDIUM: 1, LOW: 3 },
      open_urgent: 2, created_last_24h: 5, avg_resolution_hours: 7.25 },
    notifications: { total: 20, sent: 18, failed: 2, last_sent_at: new Date().toISOString() },
    users: { total: 4, by_role: { requester: 2, agent: 1, admin: 1 } },
  };
}

function makeMock(role) {
  const m = {
    role,
    user: { id: role === 'agent' ? 'u-ag' : role === 'admin' ? 'u-adm' : 'u-req', email: 'ana@example.test', name: 'Ana Prueba', role, phone: '', department: '' },
    notif: { status: 'VERIFIED' },
    tickets: seedTickets(),
    system: seedSystem(),
    counts: {}, log: [], override: {},
  };
  m.cnt = k => m.counts[k] || 0;
  m.last = k => [...m.log].reverse().find(l => l.key === k);
  return m;
}
const J = (status, body) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function handleApi(m, route, req) {
  const u = new URL(req.url());
  const path = u.pathname.replace(/^\/api\/v1/, '');
  const key = `${req.method()} ${path}`;
  m.counts[key] = (m.counts[key] || 0) + 1;
  const body = req.postData() ? (() => { try { return JSON.parse(req.postData()); } catch { return {}; } })() : {};
  m.log.push({ t: Date.now(), key, url: req.url(), body, auth: req.headers()['authorization'] || '' });

  const ov = m.override[key];
  if (ov) {
    const r = typeof ov === 'function' ? await ov(req, m, body) : ov;
    if (r === 'abort') return route.abort('failed');
    return route.fulfill(J(r.status || 200, r.body ?? {}));
  }
  const ok = (b, s = 200) => route.fulfill(J(s, b));
  let mt;
  if (key === 'POST /auth/login') return ok({ id_token: jwt() });
  if (key === 'POST /auth/signup') return ok({ ok: true });
  if (key === 'POST /auth/confirm') return ok({ ok: true });
  if (key === 'GET /users/me') return ok(m.user);
  if (key === 'PATCH /users/me') { Object.assign(m.user, body); return ok(m.user); }
  if (key === 'GET /users/me/notifications') return ok(m.notif);
  if (key === 'POST /users/me/notifications/verify') { m.notif = { status: 'PENDING' }; return ok(m.notif); }
  if (key === 'GET /tickets') {
    let it = m.tickets;
    if (u.searchParams.get('assignee') === 'me') it = it.filter(t => t.assignee_id === m.user.id);
    return ok({ items: it.map(({ comments, ...t }) => t), total: it.length });
  }
  if (key === 'POST /tickets') {
    const t = { id: ID(m.tickets.length + 1), title: body.title, description: body.description, priority: body.priority, status: 'OPEN',
      requester_name: m.user.name, requester_email: m.user.email, assignee_id: null, created_at: iso(0), updated_at: iso(0), comments: [] };
    m.tickets.unshift(t); return ok(t, 201);
  }
  if ((mt = path.match(/^\/tickets\/([^/]+)$/))) {
    const t = m.tickets.find(x => x.id === decodeURIComponent(mt[1]));
    if (!t) return ok({ detail: 'Ticket no encontrado' }, 404);
    if (req.method() === 'GET') return ok(t);
    if (req.method() === 'PATCH') {
      if (body.assign_to_me) { t.assignee_id = m.user.id; t.assignee_name = m.user.name; }
      else {
        if (body.status) t.status = body.status;
        if (body.priority) t.priority = body.priority;
        if ('assignee_id' in body) { t.assignee_id = body.assignee_id; const a = AGENTS.find(x => x.id === body.assignee_id); t.assignee_name = a ? a.name : null; }
      }
      return ok(t);
    }
  }
  if ((mt = path.match(/^\/tickets\/([^/]+)\/comments$/)) && req.method() === 'POST') {
    const t = m.tickets.find(x => x.id === decodeURIComponent(mt[1]));
    if (!t) return ok({ detail: 'Ticket no encontrado' }, 404);
    const c = { id: 'c' + Math.random(), author_name: m.user.name, author_email: m.user.email, body: body.body, created_at: iso(0) };
    t.comments.push(c); return ok(c, 201);
  }
  if (key === 'GET /users') {
    if (u.searchParams.get('role') === 'agent') return ok(AGENTS);
    return ok([{ id: m.user.id, name: m.user.name, email: m.user.email, role: m.role },
      { id: 'u-x1', name: XSS1, email: 'x1@example.test', role: 'requester' }, ...AGENTS]);
  }
  if ((mt = path.match(/^\/users\/([^/]+)\/role$/)) && req.method() === 'PUT') return ok({ id: mt[1], role: body.role });
  if (key === 'GET /admin/system') { m.system.generated_at = new Date().toISOString(); return ok(m.system); }
  return ok({ detail: 'No encontrado' }, 404);
}

/* ------------------------------------------------------------------ contextos y paginas */
const open = [];
async function newCtx(browser, { role = 'requester', viewport = { width: 1440, height: 900 }, colorScheme = 'light' } = {}) {
  const ctx = await browser.newContext({ viewport, colorScheme });
  ctx.mock = makeMock(role);
  ctx.external = [];
  await ctx.route('**/*', async route => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.hostname !== '127.0.0.1') { ctx.external.push(req.url()); return route.abort('blockedbyclient'); }
    if (u.pathname.startsWith('/api/v1/')) return handleApi(ctx.mock, route, req);
    return route.continue();
  });
  // Escucha violaciones de CSP desde el documento (la inyeccion CDP no esta sujeta a la CSP).
  await ctx.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', e => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`), true);
  });
  open.push(ctx);
  return ctx;
}
function track(page) {
  const d = { console: [], errors: [], dialogs: [], bad: [], failed: [] };
  page.diag = d;
  page.on('console', msg => { if (['error', 'warning'].includes(msg.type())) d.console.push(`${msg.type()}: ${msg.text()}`); });
  page.on('pageerror', e => d.errors.push(String(e)));
  page.on('dialog', dl => { d.dialogs.push(dl.message()); dl.dismiss().catch(() => {}); });
  page.on('response', r => { if (r.status() >= 400 && !r.url().includes('/api/v1/')) d.bad.push(`${r.status()} ${r.url()}`); });
  page.on('requestfailed', r => { if (new URL(r.url()).hostname === '127.0.0.1') d.failed.push(r.url()); });
  return page;
}
async function newPage(ctx) { return track(await ctx.newPage()); }
// Sesion simulada: siembra el JWT falso en localStorage y abre la ruta indicada (recarga completa).
async function session(browser, role, hash = '#/tickets', o = {}) {
  const ctx = await newCtx(browser, { role, ...o });
  const page = await newPage(ctx);
  await page.goto(BASE + '/');
  await page.evaluate(t => localStorage.setItem('tok', t), o.token || jwt());
  await page.goto(BASE + '/?s=1' + hash);
  return { ctx, page, m: ctx.mock };
}
const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png` });
const appReady = page => page.waitForSelector('#app:not(.hide)', { timeout: 8000 });
const rowsReady = page => page.waitForSelector('#tb tr[tabindex]', { timeout: 8000 });
const settle = (page, ms = 400) => page.waitForTimeout(ms);

// Estado observable de la SPA para comparar URL, vista visible y menu activo.
const state = page => page.evaluate(() => {
  const vis = id => { const e = document.getElementById(id); return !!e && !e.classList.contains('hide'); };
  const views = ['tickets', 'new', 'profile', 'users', 'system'].filter(n => { const e = document.getElementById('v-' + n); return !e.classList.contains('hide'); });
  return {
    hash: location.hash, land: vis('land'), auth: vis('auth'), app: vis('app'), views,
    cur: [...document.querySelectorAll('.side a[aria-current=page]')].map(a => a.dataset.view),
    dlg: !!document.querySelector('#dlgRoot .panel'), rows: document.querySelectorAll('#tb tr[tabindex]').length,
    text: document.body.innerText.trim().length,
  };
});
const HV = { '#/tickets': 'tickets', '#/nuevo': 'new', '#/perfil': 'profile', '#/usuarios': 'users', '#/sistema': 'system' };
function consistent(s) {
  const p = [];
  const n = [s.land, s.auth, s.app].filter(Boolean).length;
  if (n !== 1) p.push(`visibles land/auth/app=${s.land}/${s.auth}/${s.app}`);
  if (s.text < 20) p.push('pantalla casi en blanco');
  const base = s.hash.split('/').slice(0, 2).join('/');
  const isDetail = /^#\/tickets\/.+/.test(s.hash);
  if (s.app) {
    const ev = isDetail ? 'tickets' : HV[s.hash.replace(/\/$/, '')];
    if (!ev) p.push('app visible con hash no valido ' + s.hash);
    else {
      if (s.views.length !== 1 || s.views[0] !== ev) p.push(`vista ${s.views} != ${ev}`);
      if (s.cur.length !== 1 || s.cur[0] !== ev) p.push(`menu activo ${s.cur} != ${ev}`);
    }
    if (s.dlg !== isDetail) p.push(`detalle=${s.dlg} pero hash=${s.hash}`);
  }
  if (s.land && !(s.hash === '#/' || s.hash === '' || s.hash === '#')) p.push('portada con hash ' + s.hash);
  if (s.auth && !['#/acceso', '#/registro', '#/confirmar'].includes(s.hash)) p.push('acceso con hash ' + s.hash);
  return p;
}
async function chk(label, page, wantApp) {
  await settle(page);
  const s = await state(page); const pr = consistent(s);
  ck(`${label}: estado consistente (${s.hash})`, pr.length === 0, pr.join('; ') + ' ' + JSON.stringify(s));
  return s;
}

/* ------------------------------------------------------------------ ejecucion */
const browser = await chromium.launch({ headless: true });
const sc = async (id, title, fn) => {
  curSc = id; console.log(`\n=== Escenario ${id}: ${title}`);
  try { await fn(); } catch (e) { ck('EXCEPCION durante el escenario (harness o app)', false, e.message.split('\n')[0]); }
  while (open.length) await open.pop().close().catch(() => {});
};
const allExternal = () => []; // las externas se anotan por contexto; ver ckNoExternal
const ckNoExternal = ctx => ck('0 peticiones externas (host != 127.0.0.1)', ctx.external.length === 0, ctx.external.join(', '));

/* ============ 1. Portada ============ */
await sc('1', 'Portada sin sesion', async () => {
  const ctx = await newCtx(browser); const page = await newPage(ctx);
  await page.goto(BASE + '/'); await page.waitForSelector('#land:not(.hide)'); await settle(page, 800);
  const t = await page.evaluate(() => ({
    h1: document.querySelector('#lh1')?.textContent, p: document.querySelector('.hero p')?.textContent.length,
    caps: document.querySelectorAll('#lcap + .lgrid .lcard').length, steps: document.querySelectorAll('.steps li').length,
    roles: document.querySelectorAll('#lroles + .lgrid .lcard').length,
    btns: ['lgIn', 'lgUp', 'lgIn2', 'lgUp2'].map(i => { const e = document.getElementById(i); return e && e.offsetParent !== null ? e.textContent : null; }),
    title: document.title, csp: window.__csp,
    portal: document.getElementById('heroAuth').classList.contains('hide'),
  }));
  ck('titulo y descripcion', t.h1 === 'Gestión de incidentes y solicitudes de soporte' && t.p > 40, JSON.stringify(t.h1));
  ck('3 capacidades, 4 pasos, 3 roles', t.caps === 3 && t.steps === 4 && t.roles === 3, `${t.caps}/${t.steps}/${t.roles}`);
  ck('botones Iniciar sesion / Crear cuenta (cabecera y hero)', JSON.stringify(t.btns) === JSON.stringify(['Iniciar sesión', 'Crear cuenta', 'Iniciar sesión', 'Crear cuenta']), JSON.stringify(t.btns));
  ck('0 errores/avisos de consola ni excepciones', page.diag.console.length === 0 && page.diag.errors.length === 0, page.diag.console.concat(page.diag.errors).join(' | '));
  ck('0 violaciones de CSP', t.csp.length === 0, t.csp.join(' | '));
  ck('0 respuestas 4xx/5xx ni peticiones fallidas a recursos del sitio', page.diag.bad.length === 0 && page.diag.failed.length === 0, page.diag.bad.concat(page.diag.failed).join(' | '));
  ckNoExternal(ctx);
  await shot(page, '01-portada-escritorio');
});

/* ============ 2. Navegacion publica ============ */
await sc('2', 'Navegacion publica y logo', async () => {
  const ctx = await newCtx(browser); const page = await newPage(ctx); const m = ctx.mock;
  await page.goto(BASE + '/'); await page.waitForSelector('#land:not(.hide)');
  await page.click('#lgIn'); await settle(page);
  let s = await state(page); ck('portada -> acceso (#/acceso)', s.auth && s.hash === '#/acceso', s.hash);
  await shot(page, '02-acceso-escritorio');
  await page.click('#tSign'); await settle(page);
  s = await state(page); ck('acceso -> registro', s.auth && s.hash === '#/registro' && await page.isVisible('#fSign'), s.hash);
  await shot(page, '03-registro-escritorio');
  await page.fill('#sN', 'Ana Prueba'); await page.fill('#sE', 'ana@example.test'); await page.fill('#sP', 'Abcdef12');
  await page.click('#fSign button[type=submit]'); await settle(page, 600);
  s = await state(page);
  ck('registro valido -> confirmar con aviso', s.hash === '#/confirmar' && await page.isVisible('#fConf') && (await page.textContent('#aMsg')).includes('Cuenta creada'), s.hash + ' ' + await page.textContent('#aMsg'));
  ck('POST /auth/signup enviado una vez', m.cnt('POST /auth/signup') === 1, m.cnt('POST /auth/signup'));
  await page.fill('#cC', '123456'); await page.click('#fConf button'); await settle(page, 600);
  s = await state(page); ck('confirmar -> acceso con mensaje', s.hash === '#/acceso' && (await page.textContent('#aMsg')).includes('ya puedes entrar'), s.hash);
  await page.click('#aBack'); await settle(page);
  s = await state(page); ck('"Volver al inicio" -> portada', s.land && (s.hash === '#/' || s.hash === ''), s.hash);
  await page.click('#lgIn'); await page.click('#aBrand'); await settle(page);
  s = await state(page); ck('logo desde acceso -> portada', s.land && s.hash === '#/', s.hash);
  await page.goto(BASE + '/?c=1#/confirmar'); await settle(page);
  s = await state(page); ck('#/confirmar sin registro previo -> #/registro', s.hash === '#/registro', s.hash);
  // con sesion
  await page.evaluate(t => localStorage.setItem('tok', t), jwt());
  await page.goto(BASE + '/?s=2#/tickets'); await appReady(page); await rowsReady(page);
  await page.click('#appBrand'); await settle(page, 1500);
  s = await state(page);
  ck('logo desde la app -> portada y NO redirige fuera', s.land && s.hash === '#/', JSON.stringify(s));
  const lt = await page.evaluate(() => ({ portal: !document.getElementById('heroAuth').classList.contains('hide'), out: !document.getElementById('lgAuth').classList.contains('hide'),
    user: document.getElementById('lgUser').textContent, anon: document.getElementById('lgAnon').classList.contains('hide'), portalTxt: document.getElementById('lgPortal').textContent }));
  ck('portada con sesion: "Ir al portal de tickets", nombre y "Cerrar sesion"', lt.portal && lt.out && lt.user === 'Ana Prueba' && lt.anon && lt.portalTxt === 'Ir al portal de tickets', JSON.stringify(lt));
  await shot(page, '04-portada-con-sesion');
  await page.click('#lgPortal'); await settle(page); await appReady(page);
  s = await state(page); ck('"Ir al portal" -> #/tickets', s.hash === '#/tickets' && s.app, s.hash);
  await page.click('#appBrand'); await settle(page);
  await page.click('#lgOut'); await settle(page);
  s = await state(page); const tok = await page.evaluate(() => localStorage.getItem('tok'));
  ck('"Cerrar sesion" en portada -> portada anonima y sin token', s.land && tok === null && await page.isVisible('#lgAnon'), `${s.hash} tok=${tok}`);
  // recarga en #/ con sesion
  await page.evaluate(t => localStorage.setItem('tok', t), jwt());
  await page.goto(BASE + '/?s=3#/'); await settle(page, 800);
  s = await state(page);
  info('Comportamiento: abrir/recargar #/ con sesion redirige a #/tickets (por diseno, linea final del script)', `hash=${s.hash} land=${s.land}`);
  ckNoExternal(ctx);
});

/* ============ 3. Sesion persistente ============ */
await sc('3', 'Sesion persistente', async () => {
  const ctx = await newCtx(browser); const page = await newPage(ctx); const m = ctx.mock;
  await page.goto(BASE + '/#/acceso'); await page.waitForSelector('#auth:not(.hide)');
  await page.fill('#lE', 'ana@example.test'); await page.fill('#lP', 'Secreto123'); await page.click('#fLogin button'); await appReady(page); await rowsReady(page);
  let st = await page.evaluate(() => ({ ls: localStorage.getItem('tok'), ss: sessionStorage.getItem('tok'), hash: location.hash }));
  ck('login guarda token en localStorage("tok"), no en sessionStorage, y va a #/tickets', !!st.ls && st.ls.split('.').length === 3 && st.ss === null && st.hash === '#/tickets', JSON.stringify({ ...st, ls: !!st.ls }));
  ck('peticiones llevan Authorization: Bearer', (m.last('GET /users/me') || {}).auth?.startsWith('Bearer '), (m.last('GET /users/me') || {}).auth?.slice(0, 12));
  await page.reload(); await appReady(page); await rowsReady(page);
  st = await state(page); ck('recargar mantiene la sesion', st.app && st.hash === '#/tickets', st.hash);
  // segunda pestana
  const p2 = await newPage(ctx); await p2.goto(BASE + '/'); await appReady(p2);
  st = await state(p2); ck('segunda pestana entra directo a la app', st.app && st.hash === '#/tickets', JSON.stringify(st));
  // logout en pestana 1 -> pestana 2
  await page.click('#out'); await settle(page, 800); await settle(p2, 800);
  st = await state(p2); const t2 = await p2.evaluate(() => localStorage.getItem('tok'));
  ck('cerrar sesion en una pestana cierra la otra (evento storage)', st.land && !st.app && t2 === null, JSON.stringify(st));
  // login en otra pestana -> la anonima entra
  await page.goto(BASE + '/?a=1#/acceso'); await page.waitForSelector('#auth:not(.hide)');
  await p2.evaluate(t => localStorage.setItem('tok', t), jwt()); await settle(page, 1200);
  st = await state(page); ck('iniciar sesion en otra pestana -> la pestana anonima entra a la app', st.app && st.hash === '#/tickets', JSON.stringify(st));
  // token expirado
  const c2 = await newCtx(browser); const pe = await newPage(c2);
  await pe.goto(BASE + '/'); await pe.evaluate(t => localStorage.setItem('tok', t), jwt(-120));
  await pe.goto(BASE + '/?e=1#/tickets'); await settle(pe, 800);
  st = await state(pe); const te = await pe.evaluate(() => localStorage.getItem('tok'));
  ck('token expirado = sin sesion (acceso, token eliminado, 0 llamadas API)', st.auth && te === null && c2.mock.log.length === 0, `${st.hash} tok=${te} api=${c2.mock.log.length}`);
  // 401 simulado
  const s1 = await session(browser, 'requester', '#/tickets'); await appReady(s1.page); await rowsReady(s1.page);
  s1.m.override['GET /tickets'] = { status: 401, body: { detail: 'Token vencido' } };
  await s1.page.click('#rf'); await settle(s1.page, 800);
  st = await state(s1.page); const msg = await s1.page.textContent('#aMsg'); const lt = await s1.page.evaluate(() => localStorage.getItem('tok'));
  ck('401 en una llamada -> #/acceso con "Tu sesión expiró" y token borrado', st.auth && st.hash === '#/acceso' && msg.includes('Tu sesión expiró') && lt === null, `${st.hash} "${msg}" tok=${lt}`);
  delete s1.m.override['GET /tickets'];
  await s1.page.fill('#lE', 'ana@example.test'); await s1.page.fill('#lP', 'x'); await s1.page.click('#fLogin button'); await settle(s1.page, 800);
  st = await state(s1.page); ck('tras expirar, nuevo login vuelve a la ruta pedida (#/tickets)', st.app && st.hash === '#/tickets', st.hash);
  // 401 en /users/me al arrancar
  const s2 = await newCtx(browser); const p3 = await newPage(s2); s2.mock.override['GET /users/me'] = { status: 401, body: { detail: 'x' } };
  await p3.goto(BASE + '/'); await p3.evaluate(t => localStorage.setItem('tok', t), jwt()); await p3.goto(BASE + '/?m=1#/perfil'); await settle(p3, 1000);
  st = await state(p3); ck('401 en /users/me al arrancar -> acceso con aviso', st.auth && (await p3.textContent('#aMsg')).includes('Tu sesión expiró'), `${st.hash} ${await p3.textContent('#aMsg')}`);
  // migracion sessionStorage
  const s3 = await newCtx(browser); const p4 = await newPage(s3);
  await p4.goto(BASE + '/'); await p4.evaluate(t => sessionStorage.setItem('tok', t), jwt()); await p4.goto(BASE + '/?m=2#/tickets'); await appReady(p4);
  const mg = await p4.evaluate(() => ({ ls: !!localStorage.getItem('tok'), ss: sessionStorage.getItem('tok') }));
  ck('migracion: token en sessionStorage pasa a localStorage y se elimina de sessionStorage', mg.ls && mg.ss === null, JSON.stringify(mg));
  ckNoExternal(ctx);
});

/* ============ 4. Historial / boton Atras ============ */
await sc('4', 'Historial y boton Atras', async () => {
  const ctx = await newCtx(browser); const page = await newPage(ctx); const m = ctx.mock;
  await page.goto(BASE + '/'); await page.waitForSelector('#land:not(.hide)');
  await page.click('#lgIn'); await settle(page);
  await page.fill('#lE', 'ana@example.test'); await page.fill('#lP', 'Secreto123'); await page.click('#fLogin button'); await appReady(page); await rowsReady(page);
  let s = await chk('tras login', page); ck('login deja #/tickets', s.hash === '#/tickets' && s.app);
  await page.locator('#tb tr', { hasText: 'Impresora' }).click(); await page.waitForSelector('#dlgRoot .panel');
  s = await chk('detalle abierto', page); ck('abrir detalle -> #/tickets/<id>', s.dlg && s.hash === '#/tickets/' + encodeURIComponent(ID(1)), s.hash);
  await shot(page, '05-detalle-ticket-escritorio');
  await page.goBack(); s = await chk('Atras 1 (cierra detalle)', page); ck('Atras cierra el detalle y sigue en la app', !s.dlg && s.app && s.hash === '#/tickets', JSON.stringify(s));
  await page.goBack(); s = await chk('Atras 2 (portada)', page); ck('Atras llega a la portada (con sesion)', s.land && (s.hash === '#/' || s.hash === ''), JSON.stringify(s));
  ck('portada por Atras muestra "Ir al portal"', await page.isVisible('#lgPortal'));
  await page.goForward(); s = await chk('Adelante 1', page); ck('Adelante vuelve a tickets', s.app && s.hash === '#/tickets' && !s.dlg, JSON.stringify(s));
  await page.goForward(); s = await chk('Adelante 2', page); ck('Adelante reabre el detalle', s.app && s.dlg, JSON.stringify(s));
  // Escape tras abrir por fila: no ensucia el historial
  await page.keyboard.press('Escape'); s = await chk('Esc cierra detalle', page); ck('Esc cierra detalle y queda en #/tickets', !s.dlg && s.hash === '#/tickets', JSON.stringify(s));
  // tras cerrar sesion, Atras no muestra contenido protegido
  await page.click('.side a[data-view=profile]'); await settle(page);
  await page.click('#out'); s = await chk('tras cerrar sesion', page); ck('logout -> portada anonima', s.land && !s.app, JSON.stringify(s));
  const leftover = await page.evaluate(() => ({ rows: document.querySelectorAll('#tb tr[tabindex]').length, text: document.getElementById('tb').innerText.includes('Impresora') }));
  if (leftover.rows) info('DOM oculto conserva filas de tickets tras logout (no visible, higiene de datos)', JSON.stringify(leftover));
  await page.goBack(); s = await chk('Atras tras logout', page);
  ck('Atras tras logout NO muestra contenido protegido (redirige a acceso)', !s.app && s.auth && s.hash === '#/acceso', JSON.stringify(s));
  ck('texto de tickets no visible tras logout+Atras', !(await page.evaluate(() => document.body.innerText.includes('Impresora de planta'))));
  // ruta protegida sin sesion -> acceso -> login -> vuelve a la ruta
  const c2 = await newCtx(browser); const p2 = await newPage(c2);
  await p2.goto(BASE + '/#/perfil'); await settle(p2, 700);
  s = await state(p2); ck('ruta protegida sin sesion -> #/acceso', s.auth && s.hash === '#/acceso', s.hash);
  await p2.fill('#lE', 'ana@example.test'); await p2.fill('#lP', 'x'); await p2.click('#fLogin button'); await appReady(p2); await settle(p2);
  s = await state(p2); ck('tras login vuelve a la ruta pedida (#/perfil)', s.app && s.hash === '#/perfil' && s.views[0] === 'profile', JSON.stringify(s));
  const c3 = await newCtx(browser); const p3 = await newPage(c3);
  await p3.goto(BASE + '/#/tickets/' + ID(2)); await settle(p3, 600);
  await p3.fill('#lE', 'ana@example.test'); await p3.fill('#lP', 'x'); await p3.click('#fLogin button'); await p3.waitForSelector('#dlgRoot .panel', { timeout: 6000 });
  s = await state(p3); ck('enlace directo al detalle sin sesion: tras login abre el detalle', s.dlg && s.hash === '#/tickets/' + ID(2), s.hash);
  // enlace directo con sesion / recarga en perfil
  const a = await session(browser, 'requester', '#/tickets/' + ID(2)); await a.page.waitForSelector('#dlgRoot .panel', { timeout: 6000 });
  s = await chk('enlace directo #/tickets/<id>', a.page); ck('enlace directo con sesion abre el detalle', s.dlg && s.app, JSON.stringify(s));
  const b = await session(browser, 'requester', '#/perfil'); await appReady(b.page); await settle(b.page);
  await b.page.reload(); await appReady(b.page); await settle(b.page, 600);
  s = await chk('recarga en #/perfil', b.page); ck('recargar en #/perfil conserva la vista', s.views[0] === 'profile' && s.hash === '#/perfil', JSON.stringify(s));
  // rol solicitante en rutas de admin
  for (const r of ['usuarios', 'sistema']) {
    const c = await session(browser, 'requester', '#/' + r); await appReady(c.page); await settle(c.page, 700);
    s = await state(c.page); const tt = await c.page.textContent('#toasts');
    ck(`solicitante en #/${r} -> #/tickets con aviso`, s.hash === '#/tickets' && tt.includes('No tienes acceso'), `${s.hash} toast="${tt}"`);
  }
  // rutas desconocidas
  for (const [h, expect, withTok] of [['#/xyz', '#/', false], ['#/xyz', '#/tickets', true], ['#/tickets/a/b', '#/tickets', true], ['#/tickets/%E0%A4%A', '#/tickets', true]]) {
    const c = withTok ? await session(browser, 'requester', h) : { page: await (async () => { const cx = await newCtx(browser); const p = await newPage(cx); await p.goto(BASE + '/' + h); return p; })() };
    await settle(c.page, 800); s = await chk(`ruta desconocida ${h} (${withTok ? 'con' : 'sin'} sesion)`, c.page);
    ck(`ruta desconocida ${h} (${withTok ? 'con' : 'sin'} sesion) -> ${expect}`, s.hash === expect, s.hash);
  }
  // ticket inexistente
  const ni = await session(browser, 'requester', '#/tickets/no-existe'); await settle(ni.page, 900);
  s = await chk('ticket inexistente', ni.page); ck('detalle de ticket inexistente -> toast y #/tickets', s.hash === '#/tickets' && !s.dlg, JSON.stringify(s));
  // fuzz de navegacion
  const fz = await session(browser, 'admin', '#/tickets'); await appReady(fz.page); await rowsReady(fz.page);
  let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const ops = ['tickets', 'nuevo', 'perfil', 'logo', 'row', 'back', 'back', 'forward', 'esc', 'forward', 'portal', 'row'];
  const bad = [];
  for (let i = 0; i < 60; i++) {
    const op = ops[Math.floor(rnd() * ops.length)]; const p = fz.page;
    try {
      if (['tickets', 'nuevo', 'perfil'].includes(op)) { const l = p.locator(`.side a[href="#/${op}"]`); if (await l.isVisible()) await l.click({ timeout: 800 }); }
      else if (op === 'logo') { const l = p.locator('#appBrand'); if (await l.isVisible()) await l.click({ timeout: 800 }); }
      else if (op === 'portal') { const l = p.locator('#lgPortal'); if (await l.isVisible()) await l.click({ timeout: 800 }); }
      else if (op === 'row') { const l = p.locator('#tb tr[tabindex]').first(); if (await l.isVisible()) await l.click({ timeout: 800 }); }
      else if (op === 'back') await p.goBack({ timeout: 1500 });
      else if (op === 'forward') await p.goForward({ timeout: 1500 });
      else if (op === 'esc') await p.keyboard.press('Escape');
    } catch { /* operacion no aplicable */ }
    await settle(p, 350);
    if (!p.url().startsWith(BASE)) { await p.goForward().catch(() => {}); await settle(p, 400); }
    const sx = await state(p); const pr = consistent(sx); if (pr.length) bad.push(`#${i} ${op} ${sx.hash}: ${pr.join(', ')}`);
  }
  ck('fuzz de 60 pasos (menu, logo, filas, Atras, Adelante, Esc): sin estados inconsistentes ni en blanco', bad.length === 0, bad.slice(0, 5).join(' || '));
  ck('sin excepciones JS durante la navegacion', fz.page.diag.errors.length === 0, fz.page.diag.errors.join(' | '));
  ckNoExternal(ctx);
});

/* ============ 5. Roles y menu ============ */
await sc('5', 'Roles y menu', async () => {
  for (const role of ['requester', 'agent', 'admin']) {
    const { page, ctx } = await session(browser, role, '#/tickets'); await appReady(page); await rowsReady(page);
    const r = await page.evaluate(() => ({
      links: [...document.querySelectorAll('.side a')].filter(a => a.offsetParent !== null).map(a => a.textContent.trim()),
      mine: !document.getElementById('mineL').classList.contains('hide'), role: document.getElementById('uRole').textContent }));
    const exp = role === 'admin' ? ['Tickets', 'Nuevo ticket', 'Mi perfil', 'Usuarios', 'Sistema'] : ['Tickets', 'Nuevo ticket', 'Mi perfil'];
    ck(`${role}: menu = ${exp.join(', ')}`, JSON.stringify(r.links) === JSON.stringify(exp), JSON.stringify(r.links));
    ck(`${role}: filtro "Solo asignados a mi" ${role === 'requester' ? 'oculto' : 'visible'}`, r.mine === (role !== 'requester'), String(r.mine));
    ck(`${role}: etiqueta de rol en la barra`, { requester: 'Solicitante', agent: 'Agente', admin: 'Administrador' }[role] === r.role, r.role);
    if (role === 'admin') {
      await page.click('.side a[data-view=users]'); await page.waitForSelector('#ub tr'); await settle(page);
      const u = await page.evaluate(() => ({ n: document.querySelectorAll('#ub tr').length, selfDis: document.querySelector('#r-u-adm')?.disabled, other: document.querySelector('#r-u-ag')?.disabled }));
      ck('admin: Usuarios lista y su propio rol esta deshabilitado', u.n >= 3 && u.selfDis === true && u.other === false, JSON.stringify(u));
      await page.selectOption('#r-u-ag', 'admin'); await settle(page);
      ck('admin: cambiar rol hace PUT /users/<id>/role', ctx.mock.last('PUT /users/u-ag/role')?.body?.role === 'admin', JSON.stringify(ctx.mock.last('PUT /users/u-ag/role')?.body));
    }
    ckNoExternal(ctx);
  }
});

/* ============ 6. Panel Sistema ============ */
await sc('6', 'Panel Sistema', async () => {
  const { page, m, ctx } = await session(browser, 'admin', '#/sistema'); await page.waitForSelector('#sysBody .kpis', { timeout: 8000 }); await settle(page, 500);
  const d = await page.evaluate(() => ({
    kpis: [...document.querySelectorAll('#sysBody .kpis .kpi')].map(k => k.innerText.replace(/\s+/g, ' ')),
    tables: document.querySelectorAll('#sysBody table').length, bars: document.querySelectorAll('#sysBody .bar').length,
    cards: [...document.querySelectorAll('#sysBody .sc h2')].map(h => h.textContent), age: document.getElementById('sysAge').textContent,
    xssText: document.getElementById('sysBody').innerText.includes('<img src=x'), xssImg: document.querySelectorAll('#sysBody img').length }));
  ck('contadores (6 KPI), tablas (despliegues, HPA, pods) y barras', d.kpis.length === 6 && d.tables >= 3 && d.bars > 10, JSON.stringify(d.kpis) + ` tablas=${d.tables} barras=${d.bars}`);
  ck('KPI "Pods listos 2 / 3" y "Replicas listas 3 / 4"', d.kpis[0].includes('2 / 3') && d.kpis[1].includes('3 / 4'), d.kpis.slice(0, 2).join(' | '));
  ck('tarjetas de tickets/estado/prioridad/notificaciones/usuarios presentes', ['Tickets por estado', 'Tickets por prioridad', 'Notificaciones', 'Usuarios por rol', 'Esta instancia'].every(x => d.cards.includes(x)), d.cards.join(', '));
  ck('"Actualizado hace N s" visible', /Actualizado hace \d+ s/.test(d.age), d.age);
  ck('nombre de pod con HTML se muestra como texto', d.xssText && d.xssImg === 0, JSON.stringify({ t: d.xssText, i: d.xssImg }));
  await shot(page, '10-sistema-con-datos-escritorio');
  // autorefresco
  const c0 = m.cnt('GET /admin/system'); await wait(15000); const c1 = m.cnt('GET /admin/system');
  ck('autorefresco dentro de la vista: ~1 peticion cada 5 s (3 en 15 s)', c1 - c0 >= 2 && c1 - c0 <= 4, `${c1 - c0} en 15 s`);
  await page.click('#sysRf'); await settle(page, 500); ck('"Actualizar ahora" hace una peticion', m.cnt('GET /admin/system') === c1 + 1, `${m.cnt('GET /admin/system') - c1}`);
  await page.click('.side a[data-view=tickets]'); await settle(page, 600); const c2 = m.cnt('GET /admin/system'); await wait(15000); const c3 = m.cnt('GET /admin/system');
  ck('al salir de la vista el autorefresco se DETIENE (0 peticiones en 15 s)', c3 === c2, `${c3 - c2} en 15 s`);
  await page.click('.side a[data-view=system]'); await settle(page, 300); const c4 = m.cnt('GET /admin/system'); await wait(10000); const c5 = m.cnt('GET /admin/system');
  ck('al reentrar no se duplican temporizadores (<=3 peticiones en 10 s incl. la inicial)', c5 - c4 >= 1 && c5 - c4 <= 3, `${c5 - c4} en 10 s`);
  // salir hacia la portada via logo tambien lo detiene
  await page.click('#appBrand'); await settle(page, 500); const c6 = m.cnt('GET /admin/system'); await wait(8000);
  ck('ir a la portada (logo) detiene el autorefresco', m.cnt('GET /admin/system') === c6, `${m.cnt('GET /admin/system') - c6}`);
  await page.click('#lgPortal'); await settle(page, 300); await page.click('.side a[data-view=system]'); await settle(page, 400);
  const c7 = m.cnt('GET /admin/system'); await page.click('#out'); await wait(8000);
  ck('cerrar sesion detiene el autorefresco', m.cnt('GET /admin/system') === c7, `${m.cnt('GET /admin/system') - c7}`);
  const lingering = await page.evaluate(() => document.getElementById('sysBody').children.length);
  if (lingering) info('DOM oculto conserva el panel Sistema tras logout (no visible)', `sysBody.children=${lingering}`);
  ckNoExternal(ctx);

  // cluster no disponible
  const u = await session(browser, 'admin', '#/sistema'); u.m.system.cluster = { available: false };
  await u.page.click('#sysRf'); await settle(u.page, 700);
  const un = await u.page.evaluate(() => ({ note: document.querySelector('#sysBody .snote')?.textContent, kpis: [...document.querySelectorAll('#sysBody .kpis .kpi')].map(k => k.innerText.replace(/\s+/g, ' ')),
    tickets: !!document.querySelector('#sysBody .sc[aria-label="Tickets por estado"]'), tbl: document.querySelectorAll('#sysBody table').length }));
  ck('cluster.available=false: aviso y el resto sigue', un.note === 'Métricas del cluster no disponibles' && un.tickets && un.kpis[0].includes('n/d'), JSON.stringify(un));
  await shot(page.isClosed?.() ? u.page : u.page, '11-sistema-cluster-no-disponible');
  // respuesta minima/nula
  u.m.system = {}; await u.page.click('#sysRf'); await settle(u.page, 600);
  ck('respuesta vacia {} no rompe la vista', (await u.page.evaluate(() => document.querySelectorAll('#sysBody .kpi').length)) === 6 && u.page.diag.errors.length === 0, u.page.diag.errors.join('|'));
  // 403
  u.m.system = seedSystem(); u.m.override['GET /admin/system'] = { status: 403, body: { detail: 'Acceso denegado' } };
  await u.page.click('#sysRf'); await settle(u.page, 700);
  let er = await u.page.evaluate(() => ({ t: document.getElementById('sysErr').textContent, v: !document.getElementById('sysErr').classList.contains('hide') }));
  ck('403 muestra mensaje de error en el panel', er.v && er.t.includes('Acceso denegado'), er.t);
  await shot(u.page, '12-sistema-error-403');
  await u.page.click('.side a[data-view=tickets]'); await rowsReady(u.page);
  ck('tras el 403 la app sigue operando (lista de tickets)', (await state(u.page)).rows > 0);
  // fallo de red
  u.m.override['GET /admin/system'] = 'abort'; await u.page.click('.side a[data-view=system]'); await settle(u.page, 900);
  er = await u.page.evaluate(() => ({ t: document.getElementById('sysErr').textContent, v: !document.getElementById('sysErr').classList.contains('hide') }));
  ck('fallo de red muestra "No se pudo conectar" sin romper', er.v && er.t.includes('No se pudo conectar'), er.t);
  delete u.m.override['GET /admin/system']; await wait(5600);
  er = await u.page.evaluate(() => !document.getElementById('sysErr').classList.contains('hide'));
  ck('al volver el servicio el autorefresco recupera y oculta el error', er === false);
  // 401 en sistema
  u.m.override['GET /admin/system'] = { status: 401, body: { detail: 'x' } }; await u.page.click('#sysRf'); await settle(u.page, 800);
  ck('401 en Sistema -> acceso con aviso de sesion expirada', (await state(u.page)).auth && (await u.page.textContent('#aMsg')).includes('Tu sesión expiró'));
  ck('sin excepciones JS en el panel', u.page.diag.errors.length === 0, u.page.diag.errors.join('|'));
  ckNoExternal(u.ctx);
});

/* ============ 7. Tickets, perfil, avisos ============ */
await sc('7', 'Tickets, perfil y avisos por correo', async () => {
  const { page, m, ctx } = await session(browser, 'agent', '#/tickets'); await appReady(page); await rowsReady(page); await settle(page, 400);
  const rows = () => page.locator('#tb tr[tabindex]').count();
  ck('lista: 8 tickets y contador "Mostrando 8 de 8"', (await rows()) === 8 && (await page.textContent('#cnt')).includes('Mostrando 8 de 8'), await page.textContent('#cnt'));
  const kp = await page.$$eval('#kpis .kpi', k => k.map(x => x.innerText.replace(/\s+/g, ' ')));
  ck('KPI: Abiertos 4, En progreso 2, Resueltos 1, Urgentes 2', kp.join('|') === '4 Abiertos|2 En progreso|1 Resueltos|2 Urgentes', kp.join('|'));
  await shot(page, '06-tickets-escritorio');
  await page.click('#kpis .kpi:nth-child(2)'); ck('KPI "En progreso" filtra (2 filas)', (await rows()) === 2 && (await page.inputValue('#fS')) === 'IN_PROGRESS', String(await rows()));
  await page.click('#kpis .kpi:nth-child(4)'); ck('KPI "Urgentes" filtra por prioridad Urgente y estado Activos (sin resueltos ni cerrados)', (await page.inputValue('#fP')) === 'URGENT' && (await page.inputValue('#fS')) === 'ACTIVOS' && (await rows()) === 2, `${await rows()} filas`);
  await page.click('#kpis .kpi:nth-child(1)'); ck('KPI "Abiertos" (4 = OPEN+REOPENED) muestra 4 filas al filtrar', (await rows()) === 4, `KPI dice 4, la lista muestra ${await rows()} (filtro aplicado: estado=${await page.inputValue('#fS')})`);
  await page.selectOption('#fP', ''); await page.selectOption('#fS', 'RESOLVED'); ck('filtro por estado', (await rows()) === 1);
  await page.selectOption('#fS', ''); await page.selectOption('#fP', 'HIGH'); ck('filtro por prioridad', (await rows()) === 2);
  await page.selectOption('#fP', ''); await page.fill('#fQ', 'vpn'); ck('filtro por texto', (await rows()) === 1);
  await page.fill('#fQ', 'zzzz'); ck('sin coincidencias: mensaje vacio', (await page.textContent('#tb')).includes('Ningún ticket coincide'));
  await page.fill('#fQ', ''); await page.fill('#gSearch', 'correo'); await settle(page, 200);
  ck('buscador global sincroniza y filtra', (await page.inputValue('#fQ')) === 'correo' && (await rows()) === 1);
  await page.fill('#gSearch', ''); await settle(page, 200);
  await page.check('#mine'); await settle(page, 400);
  ck('"Solo asignados a mi" envia assignee=me', (m.last('GET /tickets').url || '').includes('assignee=me'), m.last('GET /tickets').url);
  await page.uncheck('#mine'); await settle(page, 400);
  // KPI Urgentes vs filtro: con un urgente CERRADO el contador y la lista deberian coincidir
  m.tickets[5].priority = 'URGENT'; await page.click('#rf'); await settle(page, 500);
  const ku = (await page.textContent('#kpis .kpi:nth-child(4) .n')); await page.click('#kpis .kpi:nth-child(4)');
  ck('KPI "Urgentes" coincide con las filas que muestra al hacer clic', String(await rows()) === ku, `KPI=${ku}, filas=${await rows()}`);
  m.tickets[5].priority = 'LOW'; await page.selectOption('#fP', ''); await page.click('#rf'); await settle(page, 500);
  // detalle + comentar
  await page.locator('#tb tr', { hasText: 'Impresora' }).click(); await page.waitForSelector('#dlgRoot .panel');
  await page.click('#dlgRoot .cform button'); await settle(page, 200);
  ck('comentario vacio: error y sin POST', (await page.textContent('#cBe')).includes('Escribe un comentario') && m.cnt(`POST /tickets/${ID(1)}/comments`) === 0);
  await page.fill('#cB', 'Comentario de prueba'); await page.click('#dlgRoot .cform button'); await settle(page, 700);
  ck('comentar: POST y el comentario aparece en la linea de tiempo', m.cnt(`POST /tickets/${ID(1)}/comments`) === 1 && (await page.textContent('#dlgRoot .timeline')).includes('Comentario de prueba'));
  ck('titulo "Actividad (1)"', (await page.textContent('#dlgRoot .panel')).includes('Actividad (1)'));
  await page.selectOption('#dS', 'IN_PROGRESS'); await page.selectOption('#dP', 'URGENT'); await page.selectOption('#dA', 'u-ag2');
  await page.click('text=Guardar cambios'); await settle(page, 900);
  const pb = m.last(`PATCH /tickets/${ID(1)}`)?.body;
  ck('agente cambia estado/prioridad/asignado: PATCH correcto', pb && pb.status === 'IN_PROGRESS' && pb.priority === 'URGENT' && pb.assignee_id === 'u-ag2', JSON.stringify(pb));
  const rowtxt = await page.locator('#tb tr', { hasText: 'Impresora' }).innerText();
  ck('la lista se refresca tras guardar (En progreso, Urgente, Agente Dos)', /En progreso/i.test(rowtxt) && /Urgente/i.test(rowtxt) && rowtxt.includes('Agente Dos'), rowtxt.replace(/\s+/g, ' '));
  await page.click('text=Asignarme'); await settle(page, 700);
  ck('"Asignarme" envia assign_to_me', m.last(`PATCH /tickets/${ID(1)}`)?.body?.assign_to_me === true);
  await page.click('#dClose'); await settle(page, 400);
  ck('cerrar con boton X vuelve a #/tickets', (await state(page)).hash === '#/tickets');
  // crear ticket
  await page.click('.side a[data-view=new]'); await page.waitForSelector('#v-new:not(.hide)');
  await shot(page, '07-nuevo-ticket');
  await page.click('#nBtn'); await settle(page, 200);
  ck('crear con titulo vacio: error y sin POST', (await page.textContent('#nTe')).includes('al menos 3') && m.cnt('POST /tickets') === 0 && (await page.getAttribute('#nT', 'aria-invalid')) === 'true');
  await page.fill('#nT', 'ab'); await page.click('#nBtn'); ck('titulo de 2 caracteres rechazado', m.cnt('POST /tickets') === 0);
  await page.fill('#nT', 'Ticket nuevo de prueba'); await page.fill('#nD', 'Detalle'); await page.selectOption('#nP', 'HIGH'); await page.click('#nBtn'); await settle(page, 800);
  const pt = m.last('POST /tickets')?.body;
  ck('crear ticket: POST correcto, toast y vuelta a la lista con el nuevo ticket', pt?.title === 'Ticket nuevo de prueba' && pt?.priority === 'HIGH' && (await state(page)).hash === '#/tickets' && (await page.textContent('#tb')).includes('Ticket nuevo de prueba'), JSON.stringify(pt));
  // error al crear
  await page.click('.side a[data-view=new]'); m.override['POST /tickets'] = { status: 422, body: { detail: [{ msg: 'titulo invalido' }] } };
  await page.fill('#nT', 'Otro ticket'); await page.click('#nBtn'); await settle(page, 600);
  ck('error 422 al crear: toast con role=alert, sigue en el formulario', (await page.locator('.toast[role=alert]').count()) >= 1 && (await state(page)).views[0] === 'new', await page.textContent('#toasts'));
  delete m.override['POST /tickets'];
  // perfil
  await page.click('.side a[data-view=profile]'); await settle(page, 400);
  const pf = await page.evaluate(() => ({ eRO: document.getElementById('pE').readOnly, rRO: document.getElementById('pR').readOnly, e: document.getElementById('pE').value, r: document.getElementById('pR').value, n: document.getElementById('pN').value }));
  ck('Mi perfil: correo y rol de solo lectura con valores', pf.eRO && pf.rRO && pf.e === 'ana@example.test' && pf.r === 'Agente', JSON.stringify(pf));
  await shot(page, '08-mi-perfil-escritorio');
  await page.fill('#pT', 'abc'); await page.click('#pBtn'); ck('telefono invalido rechazado sin PATCH', (await page.textContent('#pTe')).includes('Solo dígitos') && m.cnt('PATCH /users/me') === 0);
  await page.fill('#pN', ''); await page.fill('#pT', '+52 55 1234-5678'); await page.click('#pBtn'); ck('nombre vacio rechazado', (await page.textContent('#pNe')).includes('Escribe tu nombre') && m.cnt('PATCH /users/me') === 0);
  await page.fill('#pN', 'Ana Actualizada'); await page.fill('#pD', 'Soporte'); await page.click('#pBtn'); await settle(page, 600);
  ck('guardar perfil: PATCH {name,phone,department} y barra superior actualizada', JSON.stringify(m.last('PATCH /users/me')?.body) === JSON.stringify({ name: 'Ana Actualizada', phone: '+52 55 1234-5678', department: 'Soporte' }) && (await page.textContent('#uName')) === 'Ana Actualizada', JSON.stringify(m.last('PATCH /users/me')?.body));
  // banner de avisos por correo
  for (const [st, txt, btn] of [['PENDING', 'Falta verificar tu correo', 'Comprobar de nuevo'], ['NOT_FOUND', 'Aún no tienes avisos', 'Enviar verificación'], ['VERIFIED', null, null]]) {
    m.notif = { status: st }; await page.reload(); await appReady(page); await settle(page, 700);
    const b = await page.evaluate(() => ({ vis: !document.getElementById('nBan').classList.contains('hide'), t: document.getElementById('nBanT').textContent, b: document.getElementById('nBanB').textContent, p: document.getElementById('pNotV')?.textContent }));
    if (txt) ck(`banner ${st}: visible con texto y boton "${btn}"`, b.vis && b.t.includes(txt) && b.b === btn, JSON.stringify(b));
    else ck('banner VERIFIED: oculto y perfil indica "Activos"', !b.vis, JSON.stringify(b));
    if (st === 'PENDING') await shot(page, '09-banner-aviso-pendiente');
  }
  m.notif = { status: 'NOT_FOUND' }; await page.reload(); await appReady(page); await settle(page, 600);
  await page.click('#nBanB'); await settle(page, 700);
  ck('"Enviar verificacion": POST y pasa a PENDING', m.cnt('POST /users/me/notifications/verify') === 1 && (await page.textContent('#nBanT')).includes('Falta verificar'));
  m.notif = { status: 'VERIFIED' }; await page.click('#nBanB'); await settle(page, 700);
  ck('"Comprobar de nuevo" con VERIFIED oculta el banner y muestra toast ok', (await page.isHidden('#nBan')) && (await page.textContent('#toasts')).includes('verificado'));
  m.override['GET /users/me/notifications'] = { status: 500, body: { detail: 'x' } }; await page.reload(); await appReady(page); await settle(page, 700);
  ck('fallo de notificaciones: sin banner y la app sigue', (await page.isHidden('#nBan')) && (await state(page)).app);
  ck('sin excepciones JS', page.diag.errors.length === 0, page.diag.errors.join('|'));
  ckNoExternal(ctx);
  // requester no puede editar
  const r = await session(browser, 'requester', '#/tickets/' + ID(1)); await r.page.waitForSelector('#dlgRoot .panel');
  const rr = await r.page.evaluate(() => ({ dS: !!document.getElementById('dS'), save: document.body.innerText.includes('Guardar cambios'), asg: document.body.innerText.includes('Asignarme'), cb: !!document.getElementById('cB') }));
  ck('solicitante: detalle de solo lectura (sin estado/prioridad editables) pero puede comentar', !rr.dS && !rr.save && !rr.asg && rr.cb, JSON.stringify(rr));
  ck('solicitante: no consulta /users?role=agent', r.m.cnt('GET /users') === 0, r.m.cnt('GET /users'));
});

/* ============ 8. Seguridad del front ============ */
await sc('8', 'Seguridad del front (XSS, CSP, cabeceras)', async () => {
  const { page, m, ctx } = await session(browser, 'admin', '#/tickets'); await appReady(page); await rowsReady(page);
  m.user.name = XSS1; m.override['GET /tickets/' + ID(9)] = { status: 200, body: {} };
  const x = await page.evaluate(() => ({ xss: window.__xss, imgs: document.querySelectorAll('#tb img, #tb script').length, txt: document.getElementById('tb').innerText }));
  ck('lista: titulos con <img onerror> y <script> como TEXTO', x.xss === undefined && x.imgs === 0 && x.txt.includes('<img src=x onerror=window.__xss=1>') && x.txt.includes('<script>window.__xss=1</script>'));
  await page.locator('#tb tr', { hasText: 'onerror' }).first().click(); await page.waitForSelector('#dlgRoot .panel'); await settle(page, 400);
  const d = await page.evaluate(() => ({ xss: window.__xss, bad: document.querySelectorAll('#dlgRoot img, #dlgRoot script').length, t: document.getElementById('dlgRoot').innerText }));
  ck('detalle: titulo, descripcion, autor y comentarios como TEXTO', d.xss === undefined && d.bad === 0 && d.t.includes('<script>window.__xss=1</script>') && d.t.includes('<img src=x'), JSON.stringify({ xss: d.xss, bad: d.bad }));
  await page.keyboard.press('Escape'); await settle(page, 300);
  await page.click('.side a[data-view=users]'); await page.waitForSelector('#ub tr'); await settle(page, 300);
  ck('usuarios: nombre con HTML como texto', (await page.evaluate(() => window.__xss)) === undefined && (await page.evaluate(() => document.querySelectorAll('#ub img').length)) === 0 && (await page.textContent('#ub')).includes('<img src=x'));
  m.override['POST /tickets'] = { status: 400, body: { detail: XSS1 } };
  await page.click('.side a[data-view=new]'); await page.fill('#nT', 'Prueba toast'); await page.click('#nBtn'); await settle(page, 500);
  ck('toast con detalle de servidor HTML como texto', (await page.evaluate(() => window.__xss)) === undefined && (await page.locator('#toasts img').count()) === 0 && (await page.textContent('#toasts')).includes('<img'));
  await page.click('.side a[data-view=profile]'); await settle(page, 300);
  ck('barra superior con nombre HTML como texto', (await page.locator('header.top img').count()) === 0);
  ck('0 dialogos (alert/confirm) durante todo el escenario', page.diag.dialogs.length === 0, page.diag.dialogs.join('|'));
  // inyeccion desde consola
  const inj = await page.evaluate(() => {
    const o = {};
    try { const s = document.createElement('script'); s.textContent = 'window.__inj=1'; document.head.appendChild(s); } catch (e) { o.err = String(e); }
    o.inj = window.__inj;
    try { o.ev = eval('1+1'); } catch (e) { o.evErr = e.name; }
    try { o.fn = new Function('return 1')(); } catch (e) { o.fnErr = e.name; }
    const dv = document.createElement('div'); dv.setAttribute('onclick', 'window.__inj2=1'); document.body.append(dv); dv.click(); o.inj2 = window.__inj2;
    return o;
  });
  const csp = await page.evaluate(() => window.__csp);
  ck('CSP bloquea <script> inline inyectado (window.__inj indefinido)', inj.inj === undefined, JSON.stringify(inj));
  ck('CSP bloquea manejador onclick inline inyectado', inj.inj2 === undefined, JSON.stringify(inj));
  info('eval/new Function desde page.evaluate (CDP puede eximirlos; la CSP no incluye unsafe-eval)', JSON.stringify({ ev: inj.ev, evErr: inj.evErr, fn: inj.fn, fnErr: inj.fnErr }));
  ck('se emite securitypolicyviolation por script-src', csp.some(c => c.startsWith('script-src')), csp.join(' | '));
  // cabeceras
  const resp = await page.request.get(BASE + '/'); const hd = resp.headers(); const html = await resp.text();
  const inline = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const hash = "'sha256-" + crypto.createHash('sha256').update(inline).digest('base64') + "'";
  const cspH = hd['content-security-policy'] || '';
  ck('CSP con hash sha256 que coincide con el script inline actual', cspH.includes(hash), `hash=${hash} csp=${cspH.slice(0, 120)}`);
  ck('CSP: sin unsafe-inline/unsafe-eval en script-src, default-src none, frame-ancestors none, connect-src self', !/script-src[^;]*unsafe/.test(cspH) && /default-src 'none'/.test(cspH) && /frame-ancestors 'none'/.test(cspH) && /connect-src 'self'/.test(cspH), cspH);
  ck('X-Frame-Options', /deny|sameorigin/i.test(hd['x-frame-options'] || ''), hd['x-frame-options']);
  ck('Referrer-Policy', !!hd['referrer-policy'], hd['referrer-policy']);
  ck('Permissions-Policy', !!hd['permissions-policy'], hd['permissions-policy']);
  ck('Cache-Control: no-cache', /no-cache/.test(hd['cache-control'] || ''), hd['cache-control']);
  ck('X-Content-Type-Options: nosniff', /nosniff/.test(hd['x-content-type-options'] || ''), hd['x-content-type-options']);
  info('Cabeceras de "/"', JSON.stringify(hd));
  const r404 = await page.request.get(BASE + '/no-existe-xyz'); const h4 = r404.headers();
  info('GET /no-existe-xyz', `status=${r404.status()} csp=${!!h4['content-security-policy']} xfo=${h4['x-frame-options']} nosniff=${h4['x-content-type-options']}`);
  ck('respuestas 404 conservan cabeceras de seguridad (X-Frame-Options, nosniff)', !!h4['x-frame-options'] && !!h4['x-content-type-options'], JSON.stringify({ s: r404.status(), xfo: h4['x-frame-options'], nosniff: h4['x-content-type-options'] }));
  ck('0 fugas: el token no se envia a hosts externos', ctx.external.length === 0, ctx.external.join(','));
});

/* ============ 9. Responsive ============ */
await sc('9', 'Responsive', async () => {
  const overflow = page => page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  for (const [name, vp] of [['movil', { width: 390, height: 844 }], ['escritorio', { width: 1440, height: 900 }]]) {
    const ctx = await newCtx(browser, { role: 'admin', viewport: vp }); const page = await newPage(ctx);
    for (const [label, hash] of [['portada', '#/'], ['acceso', '#/acceso'], ['registro', '#/registro']]) {
      await page.goto(BASE + '/?v=' + label + hash); await settle(page, 400); const o = await overflow(page);
      ck(`${name}: sin desbordamiento horizontal en ${label}`, o.sw <= o.iw, `${o.sw}>${o.iw}`);
      if (name === 'movil' && label !== 'registro') await shot(page, `${{ portada: '01', acceso: '02' }[label]}-${label}-movil`);
    }
    await page.goto(BASE + '/'); await page.evaluate(t => localStorage.setItem('tok', t), jwt());
    await page.goto(BASE + '/?v=t#/tickets'); await appReady(page); await rowsReady(page); await settle(page, 300);
    let o = await overflow(page); ck(`${name}: sin desbordamiento horizontal en lista de tickets`, o.sw <= o.iw, `${o.sw}>${o.iw}`);
    if (name === 'movil') await shot(page, '06-tickets-movil');
    await page.goto(BASE + '/?v=s#/sistema'); await page.waitForSelector('#sysBody .kpis'); await settle(page, 300);
    o = await overflow(page); ck(`${name}: sin desbordamiento horizontal en panel Sistema`, o.sw <= o.iw, `${o.sw}>${o.iw}`);
    if (name === 'movil') await shot(page, '10-sistema-movil');
    await page.goto(BASE + '/?v=p#/perfil'); await appReady(page); await settle(page, 300);
    o = await overflow(page); ck(`${name}: sin desbordamiento horizontal en Mi perfil`, o.sw <= o.iw, `${o.sw}>${o.iw}`);
    await page.goto(BASE + '/?v=n#/nuevo'); await appReady(page); await settle(page, 300);
    o = await overflow(page); ck(`${name}: sin desbordamiento horizontal en Nuevo ticket`, o.sw <= o.iw, `${o.sw}>${o.iw}`);
    if (name === 'movil') {
      await page.goto(BASE + '/?v=m#/tickets'); await rowsReady(page); await settle(page, 300);
      const sideX = () => page.evaluate(() => { const r = document.getElementById('side').getBoundingClientRect(); return { l: r.left, r: r.right }; });
      let sx = await sideX(); ck('movil: menu lateral colapsado (fuera de pantalla)', sx.r <= 1, JSON.stringify(sx));
      ck('movil: boton de menu visible con aria-expanded=false', (await page.isVisible('#menuBtn')) && (await page.getAttribute('#menuBtn', 'aria-expanded')) === 'false');
      await page.click('#menuBtn'); await settle(page, 400); sx = await sideX();
      ck('movil: boton de menu abre la barra lateral (aria-expanded=true)', sx.l >= 0 && (await page.getAttribute('#menuBtn', 'aria-expanded')) === 'true', JSON.stringify(sx));
      await shot(page, '13-menu-abierto-movil');
      await page.mouse.click(370, 500); await settle(page, 400); sx = await sideX();
      ck('movil: tocar el fondo (scrim) cierra el menu', sx.r <= 1 && (await page.getAttribute('#menuBtn', 'aria-expanded')) === 'false', JSON.stringify(sx));
      await page.click('#menuBtn'); await page.click('.side a[data-view=profile]'); await settle(page, 500);
      ck('movil: elegir una opcion navega y cierra el menu', (await state(page)).hash === '#/perfil' && (await sideX()).r <= 1);
      // detalle en movil como agente
      const ag = await session(browser, 'agent', '#/tickets', { viewport: vp }); await rowsReady(ag.page);
      await ag.page.locator('#tb tr', { hasText: 'VPN' }).click(); await ag.page.waitForSelector('#dlgRoot .panel'); await settle(ag.page, 400);
      const dm = await ag.page.evaluate(() => {
        const p = document.querySelector('#dlgRoot .panel'); const r = p.getBoundingClientRect(); const c = document.getElementById('dClose').getBoundingClientRect();
        const btns = [...p.querySelectorAll('header .hacts button')].map(b => { const q = b.getBoundingClientRect(); return q.left >= 0 && q.right <= window.innerWidth + 1; });
        const cols = getComputedStyle(p.querySelector('.fgrid')).gridTemplateColumns.split(' ').length;
        return { w: r.width, iw: window.innerWidth, closeIn: c.left >= 0 && c.right <= window.innerWidth, btns, ovf: p.scrollWidth > p.clientWidth, cols, docOvf: document.documentElement.scrollWidth > window.innerWidth };
      });
      ck('movil detalle: panel a ancho completo, botones y cerrar dentro de pantalla, 1 columna, sin desbordamiento', dm.w <= dm.iw && dm.closeIn && dm.btns.every(Boolean) && !dm.ovf && dm.cols === 1 && !dm.docOvf, JSON.stringify(dm));
      await shot(ag.page, '05-detalle-ticket-movil');
      await ag.page.evaluate(() => { const p = document.querySelector('#dlgRoot .panel'); p.scrollTop = p.scrollHeight; }); await settle(ag.page, 200);
      const cv = await ag.page.evaluate(() => { const t = document.getElementById('cB').getBoundingClientRect(); const b = [...document.querySelectorAll('#dlgRoot .cform button')][0].getBoundingClientRect(); return t.top >= 0 && b.bottom <= window.innerHeight && t.width > 200; });
      ck('movil detalle: formulario de comentario alcanzable y usable', cv);
      await ag.page.fill('#cB', 'Comentario desde movil'); await ag.page.click('#dlgRoot .cform button'); await settle(ag.page, 600);
      ck('movil detalle: se puede comentar', ag.m.cnt(`POST /tickets/${ID(2)}/comments`) === 1);
      // detalle con titulo largo sin espacios
      await ag.page.keyboard.press('Escape'); await settle(ag.page, 300);
      await ag.page.locator('#tb tr', { hasText: 'Titulo muy largo' }).click(); await ag.page.waitForSelector('#dlgRoot .panel'); await settle(ag.page, 300);
      const lo = await ag.page.evaluate(() => ({ docOvf: document.documentElement.scrollWidth > window.innerWidth, ovf: document.querySelector('#dlgRoot .panel').scrollWidth > document.querySelector('#dlgRoot .panel').clientWidth }));
      ck('movil detalle: titulo de 300 caracteres sin espacios no desborda', !lo.docOvf && !lo.ovf, JSON.stringify(lo));
      await ag.page.keyboard.press('Escape'); await settle(ag.page, 300);
      const lt = await ag.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      ck('movil lista: fila con titulo largo no desborda la pagina', !lt);
    }
    ckNoExternal(ctx);
  }
});

/* ============ 10. Accesibilidad ============ */
await sc('10', 'Accesibilidad basica', async () => {
  const ctx = await newCtx(browser); const page = await newPage(ctx);
  // Orden de tabulacion: desde el primer campo (que la app enfoca al entrar) hacia atras y hacia delante.
  const desc = () => page.evaluate(() => { const e = document.activeElement; return e.id || (e.tagName + ':' + (e.textContent || '').trim().slice(0, 20)); });
  const tabSeq = async (first, n) => {
    await page.focus('#' + first); const before = [];
    for (let i = 0; i < 3; i++) { await page.keyboard.press('Shift+Tab'); before.unshift(await desc()); }
    await page.focus('#' + first); const seq = [first];
    for (let i = 0; i < n; i++) { await page.keyboard.press('Tab'); seq.push(await desc()); }
    return [...before, ...seq];
  };
  await page.goto(BASE + '/#/acceso'); await page.waitForSelector('#auth:not(.hide)');
  let seq = await tabSeq('lE', 4); info('Orden de tabulacion acceso', seq.join(' > '));
  ck('acceso: orden logico Correo -> Contrasena -> Entrar', seq.indexOf('lE') >= 0 && seq.indexOf('lE') < seq.indexOf('lP') && seq.indexOf('lP') < seq.findIndex(x => x.startsWith('BUTTON:Entrar')), seq.join(' > '));
  await page.click('#tSign'); await settle(page, 300); seq = await tabSeq('sN', 5); info('Orden de tabulacion registro', seq.join(' > '));
  ck('registro: orden Nombre -> Correo -> Contrasena -> Crear cuenta', seq.indexOf('sN') >= 0 && seq.indexOf('sN') < seq.indexOf('sE') && seq.indexOf('sE') < seq.indexOf('sP') && seq.indexOf('sP') < seq.findIndex((x, i) => i > seq.indexOf('sP') && x.startsWith('BUTTON:Crear')), seq.join(' > '));
  // foco visible
  const fv = await page.evaluate(() => {
    const cs = e => { const c = getComputedStyle(e); return { o: c.outlineStyle + ' ' + c.outlineWidth, b: c.boxShadow }; };
    return cs(document.activeElement);
  });
  await page.focus('#sE'); await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab');
  const fvi = await page.evaluate(() => { const e = document.activeElement; const c = getComputedStyle(e); return { id: e.id, outline: c.outlineStyle + ' ' + c.outlineWidth, shadow: c.boxShadow }; });
  ck('foco visible en campos (borde+anillo)', fvi.shadow !== 'none' || (fvi.outline.startsWith('solid') && !fvi.outline.endsWith(' 0px')), JSON.stringify(fvi));
  const fvb = await page.evaluate(async () => { const b = document.querySelector('#fSign button[type=submit]'); b.focus(); const c = getComputedStyle(b); return c.outlineStyle + ' ' + c.outlineWidth; });
  await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab');
  const fvb2 = await page.evaluate(() => { const b = document.activeElement; const c = getComputedStyle(b); return { id: b.tagName + b.id, o: c.outlineStyle + ' ' + c.outlineWidth }; });
  ck('foco visible por teclado en boton y enlaces', fvb2.o.startsWith('solid') && !fvb2.o.endsWith(' 0px'), JSON.stringify(fvb2));
  // labels
  const labelsFor = async () => page.evaluate(() => [...document.querySelectorAll('input,select,textarea')].filter(e => e.offsetParent !== null && e.type !== 'hidden').filter(e => !(e.labels && e.labels.length) && !e.getAttribute('aria-label')).map(e => e.id || e.type));
  for (const f of ['fLogin', 'fSign', 'fConf']) {
    await page.goto(BASE + '/?l=' + f + { fLogin: '#/acceso', fSign: '#/registro', fConf: '#/registro' }[f]); await settle(page, 300);
    if (f === 'fConf') { await page.fill('#sN', 'A'); await page.fill('#sE', 'a@example.test'); await page.fill('#sP', 'Abcdef12'); await page.click('#fSign button[type=submit]'); await page.waitForSelector('#fConf:not(.hide)'); }
    const miss = await labelsFor(); ck(`labels asociados en ${f}`, miss.length === 0, miss.join(','));
  }
  const ag = await session(browser, 'agent', '#/tickets'); await rowsReady(ag.page);
  let miss = await ag.page.evaluate(() => [...document.querySelectorAll('input,select,textarea')].filter(e => e.offsetParent !== null).filter(e => !(e.labels && e.labels.length) && !e.getAttribute('aria-label')).map(e => e.id || e.type));
  ck('labels asociados en lista de tickets (filtros, busqueda global)', miss.length === 0, miss.join(','));
  await ag.page.locator('#tb tr', { hasText: 'VPN' }).click(); await ag.page.waitForSelector('#dlgRoot .panel');
  miss = await ag.page.evaluate(() => [...document.querySelectorAll('#dlgRoot input,#dlgRoot select,#dlgRoot textarea')].filter(e => !(e.labels && e.labels.length) && !e.getAttribute('aria-label')).map(e => e.id));
  ck('labels asociados en el detalle (estado, prioridad, asignado, comentario)', miss.length === 0, miss.join(','));
  const dl = await ag.page.evaluate(() => { const p = document.querySelector('#dlgRoot .panel'); return { role: p.getAttribute('role'), modal: p.getAttribute('aria-modal'), lab: document.getElementById(p.getAttribute('aria-labelledby'))?.textContent, focus: document.activeElement.id }; });
  ck('detalle: role=dialog, aria-modal, aria-labelledby y foco inicial en el dialogo', dl.role === 'dialog' && dl.modal === 'true' && !!dl.lab && dl.focus === 'dClose', JSON.stringify(dl));
  // trampa de foco
  let outside = 0; for (let i = 0; i < 25; i++) { await ag.page.keyboard.press('Tab'); if (!(await ag.page.evaluate(() => !!document.activeElement.closest('#dlgRoot')))) outside++; }
  ck('foco atrapado dentro del dialogo (25 Tab)', outside === 0, `${outside} fuera`);
  let back = 0; for (let i = 0; i < 25; i++) { await ag.page.keyboard.press('Shift+Tab'); if (!(await ag.page.evaluate(() => !!document.activeElement.closest('#dlgRoot')))) back++; }
  ck('foco atrapado dentro del dialogo (25 Shift+Tab)', back === 0, `${back} fuera`);
  await ag.page.keyboard.press('Escape'); await settle(ag.page, 400);
  ck('al cerrar el detalle el foco vuelve a la fila', await ag.page.evaluate(() => document.activeElement.tagName === 'TR'));
  // aria de avisos
  const ar = await ag.page.evaluate(() => ({ reg: document.getElementById('toasts').getAttribute('aria-live'), regRole: document.getElementById('toasts').getAttribute('role'),
    ban: [document.getElementById('nBan').getAttribute('role'), document.getElementById('nBan').getAttribute('aria-live')], msg: [document.getElementById('aMsg').getAttribute('role'), document.getElementById('aMsg').getAttribute('aria-live')],
    cnt: document.getElementById('cnt').getAttribute('aria-live'), sysErr: document.getElementById('sysErr').getAttribute('role') }));
  ck('aria: region de toasts (aria-live), banner (status/polite), mensaje de acceso, contador', ar.reg === 'polite' && ar.ban.join() === 'status,polite' && ar.msg.join() === 'status,polite' && ar.cnt === 'polite' && ar.sysErr === 'alert', JSON.stringify(ar));
  ag.m.override['POST /tickets'] = { status: 400, body: { detail: 'Error de prueba' } };
  await ag.page.click('.side a[data-view=new]'); await ag.page.fill('#nT', 'Titulo valido'); await ag.page.click('#nBtn'); await settle(ag.page, 500);
  const tr = await ag.page.evaluate(() => document.querySelector('.toast')?.getAttribute('role'));
  ck('toast de error con role=alert', tr === 'alert', String(tr));
  await ag.page.fill('#nT', ''); await ag.page.click('#nBtn');
  const inv = await ag.page.evaluate(() => ({ inv: document.getElementById('nT').getAttribute('aria-invalid'), d: document.getElementById('nT').getAttribute('aria-describedby') }));
  ck('campo invalido: aria-invalid=true y aria-describedby al mensaje', inv.inv === 'true' && inv.d === 'nTe', JSON.stringify(inv));
  // sP: se pierde el hint
  await page.goto(BASE + '/?l=sp#/registro'); await settle(page, 300); await page.fill('#sN', 'A'); await page.fill('#sE', 'a@example.test'); await page.fill('#sP', 'abc'); await page.click('#fSign button[type=submit]');
  const sp = await page.evaluate(() => document.getElementById('sP').getAttribute('aria-describedby'));
  ck('registro: al invalidar la contrasena aria-describedby conserva la pista de requisitos (sPh)', (sp || '').includes('sPh'), `aria-describedby="${sp}"`);
  // tablist
  const tl = await page.evaluate(() => ({ sel: [...document.querySelectorAll('[role=tab]')].map(t => t.getAttribute('aria-selected')), ti: [...document.querySelectorAll('[role=tab]')].map(t => t.tabIndex) }));
  info('Tabs de acceso: aria-selected y tabindex (sin manejo de flechas, roving tabindex)', JSON.stringify(tl));
  // menu movil fuera de pantalla en orden de tab
  const mc = await newCtx(browser, { role: 'requester', viewport: { width: 390, height: 844 } }); const mp = await newPage(mc);
  await mp.goto(BASE + '/'); await mp.evaluate(t => localStorage.setItem('tok', t), jwt()); await mp.goto(BASE + '/?mm=1#/tickets'); await rowsReady(mp);
  await mp.focus('#menuBtn'); const ids = []; for (let i = 0; i < 4; i++) { await mp.keyboard.press('Tab'); ids.push(await mp.evaluate(() => { const e = document.activeElement; const r = e.getBoundingClientRect(); return `${e.id || e.textContent.trim().slice(0, 12)}@${Math.round(r.right)}`; })); }
  ck('movil: con el menu cerrado el foco por teclado NO cae en enlaces ocultos fuera de pantalla', !ids.some(x => /^(Tickets|Nuevo ticket|Mi perfil)@-?\d+$/.test(x) && parseInt(x.split('@')[1]) <= 0), ids.join(' > '));
  // contraste
  const contrast = () => {
    const parse = c => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p[3] === undefined ? 1 : p[3] }; };
    const lum = ({ r, g, b }) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const bgOf = el => { let e = el; while (e) { const c = parse(getComputedStyle(e).backgroundColor); if (c && c.a >= 0.95) return c; e = e.parentElement; } return { r: 255, g: 255, b: 255 }; };
    const out = {};
    document.querySelectorAll('body *').forEach(el => {
      if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') return;
      if (el.closest('.sr') || ![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) return;
      const cs = getComputedStyle(el); const fg = parse(cs.color); if (!fg) return; const bg = bgOf(el);
      const a = fg.a; const f2 = { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a) };
      const L1 = lum(f2), L2 = lum(bg); const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      const big = parseFloat(cs.fontSize) >= 24 || (parseFloat(cs.fontSize) >= 18.66 && +cs.fontWeight >= 700);
      if (ratio < (big ? 3 : 4.5)) out[el.tagName.toLowerCase() + '.' + (el.className || '')] = ratio.toFixed(2) + ' "' + el.textContent.trim().slice(0, 25) + '"';
    });
    return out;
  };
  for (const [nm, hash, sch] of [['portada claro', '#/', 'light'], ['tickets claro', '#/tickets', 'light'], ['tickets oscuro', '#/tickets', 'dark']]) {
    const cc = await newCtx(browser, { role: 'admin', colorScheme: sch }); const cp = await newPage(cc);
    await cp.goto(BASE + '/'); await cp.evaluate(t => localStorage.setItem('tok', t), jwt()); await cp.goto(BASE + '/?c=1' + (hash === '#/' ? '#/tickets' : hash)); await rowsReady(cp);
    if (hash === '#/') { await cp.click('#appBrand'); await settle(cp, 300); }
    if (nm === 'tickets oscuro') await shot(cp, '14-tickets-modo-oscuro');
    const bad = await cp.evaluate(contrast);
    ck(`contraste WCAG AA (4.5:1) en ${nm}`, Object.keys(bad).length === 0, JSON.stringify(bad));
  }
});

/* ============ 11. Teclado ============ */
await sc('11', 'Teclado', async () => {
  const { page, m, ctx } = await session(browser, 'requester', '#/tickets'); await appReady(page); await rowsReady(page); await settle(page, 300);
  const row = page.locator('#tb tr', { hasText: 'Impresora' }); await row.focus(); await page.keyboard.press('Enter'); await page.waitForSelector('#dlgRoot .panel');
  ck('Enter sobre la fila abre el detalle', (await state(page)).dlg);
  await page.keyboard.press('Escape'); await settle(page, 400);
  let s = await state(page); ck('Escape cierra el detalle', !s.dlg && s.hash === '#/tickets', JSON.stringify(s));
  ck('Escape devuelve el foco a la fila de origen', await page.evaluate(() => document.activeElement.tagName === 'TR' && document.activeElement.textContent.includes('Impresora')));
  await page.keyboard.press('Space'); await page.waitForSelector('#dlgRoot .panel'); ck('Espacio sobre la fila abre el detalle', true);
  await page.mouse.click(20, 400); await settle(page, 400); s = await state(page); ck('clic en el fondo (overlay) cierra el detalle', !s.dlg, JSON.stringify(s));
  await page.goto(BASE + '/?k=1#/tickets'); await rowsReady(page);
  // KPI con teclado
  await page.focus('#kpis .kpi:nth-child(3)'); await page.keyboard.press('Enter'); await settle(page, 200);
  ck('KPI operable con Enter (filtra)', (await page.inputValue('#fS')) === 'RESOLVED');
  // logo
  await page.focus('#appBrand'); await page.keyboard.press('Enter'); await settle(page, 500); s = await state(page);
  ck('logo operable con Enter -> portada', s.land && s.hash === '#/', JSON.stringify(s));
  await page.focus('#lgPortal'); await page.keyboard.press('Enter'); await settle(page, 500); s = await state(page); ck('"Ir al portal" operable con Enter', s.app && s.hash === '#/tickets');
  await page.focus('.side a[data-view=profile]'); await page.keyboard.press('Enter'); await settle(page, 400); ck('menu operable con Enter (Mi perfil)', (await state(page)).hash === '#/perfil');
  // Enter envia formularios
  await page.fill('#pN', 'Nombre Teclado'); await page.press('#pN', 'Enter'); await settle(page, 500); ck('Enter envia el formulario de perfil', m.cnt('PATCH /users/me') === 1);
  await page.focus('.side a[data-view=new]'); await page.keyboard.press('Enter'); await page.waitForSelector('#v-new:not(.hide)');
  await page.fill('#nT', 'Ticket por teclado'); await page.press('#nT', 'Enter'); await settle(page, 600); ck('Enter envia el formulario de nuevo ticket', m.cnt('POST /tickets') === 1);
  await page.click('#out'); await settle(page, 300);
  const c2 = await newCtx(browser); const p2 = await newPage(c2); await p2.goto(BASE + '/#/acceso'); await p2.waitForSelector('#auth:not(.hide)');
  await p2.fill('#lE', 'ana@example.test'); await p2.fill('#lP', 'Secreto123'); await p2.press('#lP', 'Enter'); await appReady(p2);
  ck('Enter envia el formulario de acceso', c2.mock.cnt('POST /auth/login') === 1);
  await p2.press('body', 'Escape'); await p2.click('#out'); await settle(p2, 300);
  await p2.goto(BASE + '/?k=2#/registro'); await settle(p2, 300);
  await p2.fill('#sN', 'A'); await p2.fill('#sE', 'a@example.test'); await p2.fill('#sP', 'Abcdef12'); await p2.press('#sP', 'Enter'); await p2.waitForSelector('#fConf:not(.hide)');
  ck('Enter envia el formulario de registro', c2.mock.cnt('POST /auth/signup') === 1);
  await p2.fill('#cC', '999999'); await p2.press('#cC', 'Enter'); await settle(p2, 500); ck('Enter envia el formulario de confirmacion', c2.mock.cnt('POST /auth/confirm') === 1);
  await p2.focus('#aBrand'); await p2.keyboard.press('Enter'); await settle(p2, 400); ck('logo de acceso operable con Enter', (await state(p2)).land);
  // menu movil con teclado
  const mc = await session(browser, 'requester', '#/tickets', { viewport: { width: 390, height: 844 } }); await rowsReady(mc.page);
  await mc.page.focus('#menuBtn'); await mc.page.keyboard.press('Enter'); await settle(mc.page, 300);
  ck('movil: boton de menu operable con Enter (aria-expanded=true)', (await mc.page.getAttribute('#menuBtn', 'aria-expanded')) === 'true');
  await mc.page.keyboard.press('Space'); await settle(mc.page, 300); ck('movil: boton de menu cierra con Espacio', (await mc.page.getAttribute('#menuBtn', 'aria-expanded')) === 'false');
  await mc.page.focus('#menuBtn'); await mc.page.keyboard.press('Enter'); await mc.page.keyboard.press('Escape'); await settle(mc.page, 300);
  info('movil: Escape con el menu abierto', `aria-expanded=${await mc.page.getAttribute('#menuBtn', 'aria-expanded')}`);
  ck('sin excepciones JS', page.diag.errors.length === 0 && p2.diag.errors.length === 0, page.diag.errors.concat(p2.diag.errors).join('|'));
  ckNoExternal(ctx);
});

await browser.close();
const pass = results.filter(r => r.ok && !r.info).length, fail = results.filter(r => !r.ok).length;
fs.writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 1));
console.log(`\nRESUMEN: ${pass} PASA, ${fail} FALLA, ${results.filter(r => r.info).length} INFO`);
process.exit(0);
