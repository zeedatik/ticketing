"""Verificacion de correos en Amazon SES (sesv2). SES en sandbox solo envia a identidades verificadas.

Todo es best-effort: un fallo de SES nunca debe romper el registro ni las consultas.
"""
import logging
import threading
import time

import boto3
from botocore.exceptions import ClientError

from . import config

log = logging.getLogger("ses_identity")
_client_inst = None
_cache: dict = {}  # email -> (expira_monotonic, status)
_lock = threading.Lock()
_TTL = {"VERIFIED": 600, "PENDING": 30, "NOT_FOUND": 15}


def _client():
    global _client_inst
    if _client_inst is None:
        _client_inst = boto3.client("sesv2", region_name=config.AWS_REGION)
    return _client_inst


def _key(email: str) -> str:
    return (email or "").strip().lower()


def _invalidate(email: str):
    with _lock:
        _cache.pop(_key(email), None)


def request_verification(email: str) -> None:
    """Pide a SES verificar el correo. Idempotente y sin propagar errores."""
    if not config.AUTO_VERIFY_SES or not email:
        return
    try:
        _client().create_email_identity(EmailIdentity=email)
        log.info("Verificacion SES solicitada")
    except ClientError as e:
        if e.response.get("Error", {}).get("Code") == "AlreadyExistsException":
            log.info("Identidad SES ya existente")
        else:
            log.warning("No se pudo solicitar la verificacion SES: %s", e.response.get("Error", {}).get("Code"))
    except Exception:
        log.exception("Fallo inesperado al solicitar la verificacion SES")
    finally:
        _invalidate(email)


def status(email: str) -> str:
    """VERIFIED | PENDING | NOT_FOUND | UNKNOWN (con cache corta en memoria)."""
    k = _key(email)
    if not k:
        return "UNKNOWN"
    now = time.monotonic()
    with _lock:
        hit = _cache.get(k)
        if hit and hit[0] > now:
            return hit[1]
    try:
        r = _client().get_email_identity(EmailIdentity=email)
        st = "VERIFIED" if r.get("VerifiedForSendingStatus") else "PENDING"
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code")
        if code == "NotFoundException":
            st = "NOT_FOUND"
        else:
            log.warning("Error consultando SES: %s", code)
            st = "UNKNOWN"
    except Exception:
        log.exception("Fallo inesperado consultando SES")
        st = "UNKNOWN"
    ttl = _TTL.get(st)
    if ttl:
        with _lock:
            _cache[k] = (now + ttl, st)
    return st
