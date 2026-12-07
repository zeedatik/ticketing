"""Observabilidad del sistema para el panel de administracion: proceso, cluster Kubernetes y datos de negocio."""
import json
import logging
import os
import socket
import ssl
import threading
import time
import urllib.request
from datetime import datetime, timezone

from . import config, db

log = logging.getLogger("system")

SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount"
K8S_TIMEOUT = 3
CACHE_TTL = 3.0
IGNORED_PATHS = ("/healthz", "/readyz")

_started = time.monotonic()
_lock = threading.Lock()
_requests = 0
_errors_5xx = 0
_latency_sum = 0.0

_cache_lock = threading.Lock()
_cache = {"at": 0.0, "value": None}


# ---------- contadores por proceso ----------
def record_request(status_code: int, seconds: float):
    global _requests, _errors_5xx, _latency_sum
    with _lock:
        _requests += 1
        _latency_sum += seconds
        if status_code >= 500:
            _errors_5xx += 1


def install_middleware(app):
    @app.middleware("http")
    async def _metrics(request, call_next):
        if request.url.path in IGNORED_PATHS:
            return await call_next(request)
        t0 = time.perf_counter()
        try:
            response = await call_next(request)
        except Exception:
            record_request(500, time.perf_counter() - t0)
            raise
        record_request(response.status_code, time.perf_counter() - t0)
        return response


def service_stats() -> dict:
    with _lock:
        n, e, s = _requests, _errors_5xx, _latency_sum
    return {
        "pod": socket.gethostname(),
        "uptime_seconds": int(time.monotonic() - _started),
        "requests_total": n,
        "errors_5xx": e,
        "avg_latency_ms": round(s / n * 1000, 2) if n else None,
    }


# ---------- cantidades de Kubernetes ----------
def parse_cpu_millicores(q):
    """'123456n' / '500u' / '12m' / '1' / '0.5' -> millicores (int)."""
    if q is None:
        return None
    q = str(q).strip()
    try:
        if q.endswith("n"):
            return int(float(q[:-1]) / 1_000_000)
        if q.endswith("u"):
            return int(float(q[:-1]) / 1_000)
        if q.endswith("m"):
            return int(float(q[:-1]))
        return int(float(q) * 1000)
    except ValueError:
        return None


_MEM_UNITS = {
    "Ki": 1024, "Mi": 1024**2, "Gi": 1024**3, "Ti": 1024**4,
    "k": 1000, "K": 1000, "M": 1000**2, "G": 1000**3, "T": 1000**4,
}


def parse_memory_mib(q):
    """'12345Ki' / '12Mi' / '1Gi' / bytes -> MiB (int)."""
    if q is None:
        return None
    q = str(q).strip()
    try:
        for suffix, mult in _MEM_UNITS.items():
            if q.endswith(suffix):
                return int(float(q[: -len(suffix)]) * mult / 1024**2)
        return int(float(q) / 1024**2)
    except ValueError:
        return None


# ---------- cliente de la API de Kubernetes (solo libreria estandar) ----------
def namespace() -> str:
    return os.environ.get("NAMESPACE", "mesa-ayuda")


def k8s_get(path: str) -> dict:
    """GET a la API de Kubernetes con el token y CA del service account. Lanza excepcion si no es posible."""
    with open(os.path.join(SA_DIR, "token"), encoding="utf-8") as f:
        tok = f.read().strip()
    ctx = ssl.create_default_context(cafile=os.path.join(SA_DIR, "ca.crt"))
    host = os.environ.get("KUBERNETES_SERVICE_HOST", "kubernetes.default.svc")
    port = os.environ.get("KUBERNETES_SERVICE_PORT", "443")
    if ":" in host:  # IPv6
        host = f"[{host}]"
    req = urllib.request.Request(
        f"https://{host}:{port}{path}", headers={"Authorization": f"Bearer {tok}", "Accept": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=K8S_TIMEOUT, context=ctx) as r:
        return json.loads(r.read())


def _age_seconds(ts):
    try:
        dt = datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        return max(0, int((datetime.now(timezone.utc) - dt).total_seconds()))
    except (TypeError, ValueError):
        return 0


def _pod_view(p: dict, usage: dict) -> dict:
    meta, st = p.get("metadata", {}), p.get("status", {})
    ready = any(c.get("type") == "Ready" and c.get("status") == "True" for c in st.get("conditions", []) or [])
    restarts = sum(int(c.get("restartCount", 0)) for c in st.get("containerStatuses", []) or [])
    cpu, mem = usage.get(meta.get("name"), (None, None))
    return {
        "name": meta.get("name", ""),
        "app": (meta.get("labels") or {}).get("app", ""),
        "phase": st.get("phase", "Unknown"),
        "ready": ready,
        "restarts": restarts,
        "age_seconds": _age_seconds(meta.get("creationTimestamp")),
        "cpu_millicores": cpu,
        "memory_mib": mem,
    }


def _usage_by_pod(metrics: dict) -> dict:
    out = {}
    for item in metrics.get("items", []) or []:
        cpu = mem = None
        for c in item.get("containers", []) or []:
            u = c.get("usage", {})
            c_cpu, c_mem = parse_cpu_millicores(u.get("cpu")), parse_memory_mib(u.get("memory"))
            if c_cpu is not None:
                cpu = (cpu or 0) + c_cpu
            if c_mem is not None:
                mem = (mem or 0) + c_mem
        out[item.get("metadata", {}).get("name")] = (cpu, mem)
    return out


def _hpa_view(h: dict) -> dict:
    spec, st = h.get("spec", {}), h.get("status", {})
    ref = spec.get("scaleTargetRef", {})
    target_pct = cur_pct = None
    for m in spec.get("metrics", []) or []:
        r = m.get("resource") or {}
        if m.get("type") == "Resource" and r.get("name") == "cpu":
            target_pct = (r.get("target") or {}).get("averageUtilization")
    for m in st.get("currentMetrics", []) or []:
        r = m.get("resource") or {}
        if m.get("type") == "Resource" and r.get("name") == "cpu":
            cur_pct = (r.get("current") or {}).get("averageUtilization")
    return {
        "name": h.get("metadata", {}).get("name", ""),
        "target": f"{ref.get('kind', '')}/{ref.get('name', '')}",
        "min": int(spec.get("minReplicas", 1)),
        "max": int(spec.get("maxReplicas", 0)),
        "current_replicas": int(st.get("currentReplicas", 0)),
        "desired_replicas": int(st.get("desiredReplicas", 0)),
        "cpu_current_pct": cur_pct,
        "cpu_target_pct": target_pct,
    }


def _deployment_view(d: dict) -> dict:
    spec, st = d.get("spec", {}), d.get("status", {})
    return {
        "name": d.get("metadata", {}).get("name", ""),
        "desired": int(spec.get("replicas", 0)),
        "ready": int(st.get("readyReplicas", 0)),
        "available": int(st.get("availableReplicas", 0)),
    }


def cluster_info() -> dict:
    ns = namespace()
    empty = {"available": False, "namespace": ns, "deployments": [], "hpa": [], "pods": []}
    try:
        pods = k8s_get(f"/api/v1/namespaces/{ns}/pods")
        deps = k8s_get(f"/apis/apps/v1/namespaces/{ns}/deployments")
        hpas = k8s_get(f"/apis/autoscaling/v2/namespaces/{ns}/horizontalpodautoscalers")
        try:
            usage = _usage_by_pod(k8s_get(f"/apis/metrics.k8s.io/v1beta1/namespaces/{ns}/pods"))
        except Exception as e:  # metrics-server opcional: sin el, cpu/memoria quedan en null
            log.warning("Metricas de pods no disponibles: %s", type(e).__name__)
            usage = {}
        return {
            "available": True,
            "namespace": ns,
            "deployments": [_deployment_view(d) for d in deps.get("items", []) or []],
            "hpa": [_hpa_view(h) for h in hpas.get("items", []) or []],
            "pods": [_pod_view(p, usage) for p in pods.get("items", []) or []],
        }
    except Exception as e:
        log.warning("API de Kubernetes no disponible: %s", type(e).__name__)
        return empty


# ---------- datos de negocio ----------
def tickets_info() -> dict:
    by_status = {s: 0 for s in config.VALID_STATUS}
    by_priority = {p: 0 for p in config.VALID_PRIORITY}
    for r in db.fetch_all("SELECT status, count(*) AS n FROM tickets GROUP BY status"):
        by_status[r["status"]] = int(r["n"])
    for r in db.fetch_all("SELECT priority, count(*) AS n FROM tickets GROUP BY priority"):
        by_priority[r["priority"]] = int(r["n"])
    agg = db.fetch_one(
        """SELECT count(*) AS total,
                  count(*) FILTER (WHERE priority='URGENT' AND status NOT IN ('RESOLVED','CLOSED')) AS open_urgent,
                  count(*) FILTER (WHERE created_at >= now() - interval '24 hours') AS last_24h,
                  avg(EXTRACT(EPOCH FROM (resolved_at - created_at)) / 3600.0)
                    FILTER (WHERE resolved_at IS NOT NULL) AS avg_hours
           FROM tickets"""
    )
    avg = agg["avg_hours"]
    return {
        "total": int(agg["total"]),
        "by_status": by_status,
        "by_priority": by_priority,
        "open_urgent": int(agg["open_urgent"]),
        "created_last_24h": int(agg["last_24h"]),
        "avg_resolution_hours": round(float(avg), 2) if avg is not None else None,
    }


def notifications_info() -> dict:
    r = db.fetch_one(
        """SELECT count(*) AS total,
                  count(*) FILTER (WHERE status='SENT') AS sent,
                  count(*) FILTER (WHERE status='FAILED') AS failed,
                  max(sent_at) FILTER (WHERE status='SENT') AS last_sent
           FROM notifications_log"""
    )
    last = r["last_sent"]
    return {
        "total": int(r["total"]),
        "sent": int(r["sent"]),
        "failed": int(r["failed"]),
        "last_sent_at": last.isoformat() if last else None,
    }


def users_info() -> dict:
    by_role = {r: 0 for r in config.ROLES}
    for r in db.fetch_all("SELECT role, count(*) AS n FROM users GROUP BY role"):
        by_role[r["role"]] = int(r["n"])
    return {"total": sum(by_role.values()), "by_role": by_role}


# ---------- composicion con cache ----------
def reset_cache():
    with _cache_lock:
        _cache.update(at=0.0, value=None)


def snapshot() -> dict:
    with _cache_lock:
        if _cache["value"] is not None and time.monotonic() - _cache["at"] < CACHE_TTL:
            return _cache["value"]
        value = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "service": service_stats(),
            "cluster": cluster_info(),
            "tickets": tickets_info(),
            "notifications": notifications_info(),
            "users": users_info(),
        }
        _cache.update(at=time.monotonic(), value=value)
        return value
