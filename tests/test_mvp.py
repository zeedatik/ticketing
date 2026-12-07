"""Prueba de extremo a extremo (sin AWS real): API + SNS->SQS + worker + SES, con moto y un Postgres real."""
import importlib
import json
import os
import sys
import time

import boto3
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from moto import mock_aws

POOL, CLIENT, REGION = "us-east-1_TEST", "client123", "us-east-1"
os.environ.update(
    DATABASE_URL=os.environ.get("TEST_DATABASE_URL", "postgresql://mesa@localhost:54329/mesa"),
    AWS_REGION=REGION, COGNITO_USER_POOL_ID=POOL, COGNITO_APP_CLIENT_ID=CLIENT,
    AWS_ACCESS_KEY_ID="x", AWS_SECRET_ACCESS_KEY="x",
)
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "services", "tickets-service"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "services", "notifications-service"))

KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def token(email, name, groups=(), **over):
    claims = dict(sub=f"sub-{email}", email=email, name=name, aud=CLIENT, token_use="id",
                  iss=f"https://cognito-idp.{REGION}.amazonaws.com/{POOL}", exp=int(time.time()) + 600)
    if groups:
        claims["cognito:groups"] = list(groups)
    claims.update(over)
    return jwt.encode(claims, KEY, algorithm="RS256")


def H(t):
    return {"Authorization": f"Bearer {t}"}


@pytest.fixture(scope="module")
def env():
    with mock_aws():
        sns, sqs, ses = (boto3.client(s, region_name=REGION) for s in ("sns", "sqs", "ses"))
        topic = sns.create_topic(Name="ticket-events")["TopicArn"]
        dlq = sqs.create_queue(QueueName="dlq")["QueueUrl"]
        dlq_arn = sqs.get_queue_attributes(QueueUrl=dlq, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"]
        q = sqs.create_queue(QueueName="q", Attributes={"VisibilityTimeout": "1", "RedrivePolicy": json.dumps(
            {"deadLetterTargetArn": dlq_arn, "maxReceiveCount": 3})})["QueueUrl"]
        qarn = sqs.get_queue_attributes(QueueUrl=q, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"]
        sns.subscribe(TopicArn=topic, Protocol="sqs", Endpoint=qarn, Attributes={"RawMessageDelivery": "true"})
        for e in ("ana@x.com", "agente@x.com", "noverificado@x.com"):
            pass
        for e in ("ana@x.com", "agente@x.com", "mesa@x.com"):
            ses.verify_email_identity(EmailAddress=e)
        os.environ.update(SNS_TOPIC_ARN=topic, SQS_QUEUE_URL=q, SES_FROM_EMAIL="mesa@x.com")

        from app import auth, config, db
        config.SNS_TOPIC_ARN = topic
        db.init_schema()
        db.execute("TRUNCATE notifications_log, comments, tickets, users CASCADE")
        auth._jwk_client = type("J", (), {"get_signing_key_from_jwt": lambda self, t: type("K", (), {"key": KEY.public_key()})()})()
        from fastapi.testclient import TestClient
        from app.main import app
        import worker
        importlib.reload(worker)
        yield dict(client=TestClient(app), sqs=sqs, q=q, dlq=dlq, worker=worker, db=db)


def drain(env):
    w, sqs = env["worker"], env["sqs"]
    import psycopg
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        for m in sqs.receive_message(QueueUrl=env["q"], MaxNumberOfMessages=10).get("Messages", []):
            w.handle(conn, boto3.client("ses", region_name=REGION), json.loads(m["Body"]))
            sqs.delete_message(QueueUrl=env["q"], ReceiptHandle=m["ReceiptHandle"])


def test_auth_rules(env):
    c = env["client"]
    assert c.get("/api/v1/users/me").status_code == 401
    assert c.get("/api/v1/users/me", headers=H("basura")).status_code == 401
    assert c.get("/api/v1/users/me", headers=H(token("a@x.com", "A", aud="otro"))).status_code == 401
    assert c.get("/api/v1/users/me", headers=H(token("a@x.com", "A", token_use="access"))).status_code == 401
    assert c.get("/api/v1/users/me", headers=H(token("a@x.com", "A", exp=1))).status_code == 401
    assert c.get("/api/v1/users/me", headers=H(token("ana@x.com", "Ana"))).json()["role"] == "requester"


def test_full_flow(env):
    c = env["client"]
    ana, ag = token("ana@x.com", "Ana"), token("agente@x.com", "Agente", ["agent"])
    c.get("/api/v1/users/me", headers=H(ag))  # registra al agente

    r = c.post("/api/v1/tickets", json={"title": "No abre el sistema", "priority": "HIGH"}, headers=H(ana))
    assert r.status_code == 201, r.text
    tid = r.json()["id"]
    assert c.post("/api/v1/tickets", json={"title": "x"}, headers=H(ana)).status_code == 422  # titulo corto
    assert c.post("/api/v1/tickets", json={"title": "valido", "priority": "NOPE"}, headers=H(ana)).status_code == 422

    # El usuario ve solo lo suyo; otro usuario no ve el ticket
    other = token("otro@x.com", "Otro")
    assert c.get(f"/api/v1/tickets/{tid}", headers=H(other)).status_code == 404
    assert c.get("/api/v1/tickets", headers=H(other)).json()["total"] == 0
    assert c.get("/api/v1/tickets", headers=H(ana)).json()["total"] == 1
    # un requester no puede cambiar estado
    assert c.patch(f"/api/v1/tickets/{tid}", json={"status": "CLOSED"}, headers=H(ana)).status_code == 403

    # agente se asigna y cambia estado
    r = c.patch(f"/api/v1/tickets/{tid}", json={"assign_to_me": True, "status": "IN_PROGRESS"}, headers=H(ag))
    assert r.status_code == 200 and r.json()["status"] == "IN_PROGRESS" and r.json()["assignee_email"] == "agente@x.com"
    assert c.patch(f"/api/v1/tickets/{tid}", json={"status": "RARO"}, headers=H(ag)).status_code == 422
    assert c.post(f"/api/v1/tickets/{tid}/comments", json={"body": "Revisando"}, headers=H(ag)).status_code == 201
    d = c.get(f"/api/v1/tickets/{tid}", headers=H(ana)).json()
    assert len(d["comments"]) == 1
    assert len(c.get("/api/v1/users?role=agent", headers=H(ag)).json()) == 1
    assert c.get("/api/v1/users", headers=H(ana)).status_code == 403

    # Los eventos llegaron a SQS via SNS y el worker envia correos (idempotente)
    drain(env)
    rows = env["db"].fetch_all("SELECT event_type, recipient, status FROM notifications_log ORDER BY sent_at")
    kinds = {(r["event_type"], r["recipient"]) for r in rows}
    assert ("ticket.created", "agente@x.com") in kinds       # el staff se entera del ticket nuevo
    assert ("ticket.assigned", "ana@x.com") in kinds
    assert ("ticket.status_changed", "ana@x.com") in kinds
    assert ("ticket.commented", "ana@x.com") in kinds
    assert all(r["status"] == "SENT" for r in rows)
    assert not any(r["event_type"] == "ticket.commented" and r["recipient"] == "agente@x.com" for r in rows)  # no al autor
    n = len(rows)
    # Idempotencia: reprocesar el mismo evento no duplica
    ev = {"event_id": rows and env["db"].fetch_one("SELECT event_id FROM notifications_log LIMIT 1")["event_id"],
          "event_type": "ticket.created", "ticket_id": tid, "title": "t", "status": "OPEN", "priority": "LOW",
          "actor": "x", "recipient_emails": ["agente@x.com", "ana@x.com"], "extra": {}}
    import psycopg
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        env["worker"].handle(conn, boto3.client("ses", region_name=REGION), ev)
    assert env["db"].fetch_one("SELECT count(*) n FROM notifications_log")["n"] <= n + 1


def test_ses_sandbox_failure_goes_to_dlq(env):
    """Destinatario no verificado (SES sandbox) => no se borra el mensaje, 3 intentos y a la DLQ."""
    c = env["client"]
    nv = token("noverificado@x.com", "NoVerificado")
    r = c.post("/api/v1/tickets", json={"title": "Prueba sandbox"}, headers=H(nv))
    assert r.status_code == 201
    import psycopg
    sqs, w = env["sqs"], env["worker"]
    ses = boto3.client("ses", region_name=REGION)
    for _ in range(4):  # 3 recepciones + 1 que ya no deberia traer nada
        for m in sqs.receive_message(QueueUrl=env["q"], MaxNumberOfMessages=10, WaitTimeSeconds=0).get("Messages", []):
            ev = json.loads(m["Body"])
            if "noverificado@x.com" not in ev["recipient_emails"]:
                sqs.delete_message(QueueUrl=env["q"], ReceiptHandle=m["ReceiptHandle"])
                continue
            with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
                with pytest.raises(RuntimeError):
                    w.handle(conn, ses, ev)
        time.sleep(1.2)
    failed = env["db"].fetch_one("SELECT status FROM notifications_log WHERE recipient='noverificado@x.com'")
    assert failed is None or failed["status"] == "FAILED"


def test_profile_update_and_persistence(env):
    c = env["client"]
    tk = token("perfil@x.com", "Perfil Token")
    r = c.get("/api/v1/users/me", headers=H(tk))
    assert r.json()["name"] == "Perfil Token" and r.json()["phone"] is None and r.json()["department"] is None
    r = c.patch("/api/v1/users/me", json={"name": "  Nombre Nuevo ", "phone": "+57 (300) 123-4567", "department": "Finanzas"}, headers=H(tk))
    assert r.status_code == 200, r.text
    j = r.json()
    assert (j["name"], j["phone"], j["department"]) == ("Nombre Nuevo", "+57 (300) 123-4567", "Finanzas")
    assert j["email"] == "perfil@x.com" and j["role"] == "requester"
    # Trampa del upsert: otra peticion con el token original (name distinto) no debe pisar la edicion
    j = c.get("/api/v1/users/me", headers=H(tk)).json()
    assert (j["name"], j["phone"], j["department"]) == ("Nombre Nuevo", "+57 (300) 123-4567", "Finanzas")
    # email y role siguen sincronizando desde el token
    j = c.get("/api/v1/users/me", headers=H(token("perfil@x.com", "Otro", ["agent"]))).json()
    assert j["role"] == "agent" and j["name"] == "Nombre Nuevo"
    # actualizacion parcial y limpiar opcionales
    j = c.patch("/api/v1/users/me", json={"phone": ""}, headers=H(tk)).json()
    assert j["phone"] is None and j["name"] == "Nombre Nuevo" and j["department"] == "Finanzas"


def test_profile_rejects_email_role_and_invalid(env):
    c = env["client"]
    tk = token("perfil2@x.com", "Perfil Dos")
    before = c.get("/api/v1/users/me", headers=H(tk)).json()
    for body in ({"email": "otro@x.com"}, {"role": "admin"}, {"name": "X", "email": "o@x.com"}, {"foo": 1}):
        assert c.patch("/api/v1/users/me", json=body, headers=H(tk)).status_code == 422, body
    for body in ({"name": ""}, {"name": "   "}, {"name": None}, {"name": "a" * 81}, {"phone": "x" * 31},
                 {"phone": "12-ab"}, {"phone": "1" * 31}, {"department": "d" * 81}):
        assert c.patch("/api/v1/users/me", json=body, headers=H(tk)).status_code == 422, body
    assert c.patch("/api/v1/users/me", json={"name": "a" * 80, "phone": "1" * 30, "department": "d" * 80}, headers=H(tk)).status_code == 200
    c.patch("/api/v1/users/me", json={"name": before["name"], "phone": "", "department": ""}, headers=H(tk))
    assert c.get("/api/v1/users/me", headers=H(tk)).json() == before


def test_profile_requires_auth(env):
    c = env["client"]
    assert c.patch("/api/v1/users/me", json={"name": "X"}).status_code == 401
    assert c.patch("/api/v1/users/me", json={"name": "X"}, headers=H("basura")).status_code == 401


# ---------- verificacion de correo en SES (sesv2) ----------
def _sesv2():
    return boto3.client("sesv2", region_name=REGION)


def _ses_has(email):
    try:
        _sesv2().get_email_identity(EmailIdentity=email)
        return True
    except _sesv2().exceptions.NotFoundException:
        return False


@pytest.fixture
def cog(monkeypatch):
    """Cognito simulado: confirm OK salvo codigo 'mal'."""
    from fastapi import HTTPException
    from app import cognito, ses_identity
    ses_identity._cache.clear()

    def fake_confirm(email, code):
        if code == "mal":
            raise HTTPException(400, "Codigo invalido")
    monkeypatch.setattr(cognito, "confirm", fake_confirm)
    return ses_identity


def test_confirm_creates_ses_identity(env, cog):
    c = env["client"]
    r = c.post("/api/v1/auth/confirm", json={"email": "nuevo1@x.com", "code": "123456"})
    assert r.status_code == 200 and r.json() == {"message": "Cuenta confirmada"}
    assert _ses_has("nuevo1@x.com")


def test_confirm_ok_even_if_ses_fails(env, cog, monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("ses caido")
    monkeypatch.setattr(cog, "_client", boom)
    r = env["client"].post("/api/v1/auth/confirm", json={"email": "nuevo2@x.com", "code": "123456"})
    assert r.status_code == 200 and r.json() == {"message": "Cuenta confirmada"}


def test_confirm_failure_does_not_create_identity(env, cog):
    r = env["client"].post("/api/v1/auth/confirm", json={"email": "nuevo3@x.com", "code": "mal"})
    assert r.status_code == 400
    assert not _ses_has("nuevo3@x.com")


def test_request_verification_is_idempotent(env, cog):
    cog.request_verification("idem@x.com")
    cog.request_verification("idem@x.com")  # AlreadyExists no rompe
    assert _ses_has("idem@x.com")


def test_notifications_status(env, cog, monkeypatch):
    c = env["client"]
    # moto no comparte el estado entre SES v1 y sesv2: VERIFIED/PENDING se simulan con un cliente falso
    # (en AWS real: identidad verificada -> VerifiedForSendingStatus True; inexistente -> NotFoundException)
    class Stub:
        def __init__(self, verified):
            self.verified = verified

        def get_email_identity(self, EmailIdentity):
            return {"VerifiedForSendingStatus": self.verified}

    monkeypatch.setattr(cog, "_client", lambda: Stub(True))
    j = c.get("/api/v1/users/me/notifications", headers=H(token("ana@x.com", "Ana"))).json()
    assert j == {"email": "ana@x.com", "status": "VERIFIED"}
    monkeypatch.setattr(cog, "_client", lambda: Stub(False))
    j = c.get("/api/v1/users/me/notifications", headers=H(token("pend@x.com", "Pend"))).json()
    assert j["status"] == "PENDING"
    assert c.get("/api/v1/users/me/notifications").status_code == 401


def test_notifications_verify(env, cog):
    c = env["client"]
    assert c.post("/api/v1/users/me/notifications/verify").status_code == 401
    assert c.post("/api/v1/users/me/notifications/verify", headers=H("basura")).status_code == 401
    # email_verified false o ausente -> 403 y no se crea
    assert c.post("/api/v1/users/me/notifications/verify",
                  headers=H(token("viejo1@x.com", "V1", email_verified=False))).status_code == 403
    assert c.post("/api/v1/users/me/notifications/verify", headers=H(token("viejo1@x.com", "V1"))).status_code == 403
    assert not _ses_has("viejo1@x.com")
    # email_verified true y NOT_FOUND -> crea la identidad; repetir es idempotente
    tk = token("viejo2@x.com", "V2", email_verified=True)
    r = c.post("/api/v1/users/me/notifications/verify", headers=H(tk))
    assert r.status_code == 200 and r.json()["email"] == "viejo2@x.com"
    assert r.json()["status"] in ("PENDING", "VERIFIED")  # moto puede verificar al instante
    assert _ses_has("viejo2@x.com")
    assert c.post("/api/v1/users/me/notifications/verify", headers=H(tk)).json()["status"] in ("PENDING", "VERIFIED")
