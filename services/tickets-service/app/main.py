import logging
import re
from typing import Optional

from fastapi import Depends, FastAPI, HTTPException, Query
from fastapi.security import HTTPAuthorizationCredentials
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, EmailStr, Field, field_validator

from . import auth, cognito, config, db, events, ses_identity, system

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("main")

app = FastAPI(
    title="Mesa de Ayuda - API de tickets",
    version="1.0.0",
    description="API REST de tickets y comentarios. Autenticacion: ID token de Amazon Cognito (Bearer).",
    docs_url="/api/docs",
    openapi_url="/api/openapi.json",
)
if config.CORS_ORIGINS:
    app.add_middleware(CORSMiddleware, allow_origins=config.CORS_ORIGINS, allow_methods=["*"], allow_headers=["*"])
system.install_middleware(app)


@app.on_event("startup")
def startup():
    db.init_schema()


# ---------- salud ----------
@app.get("/healthz", tags=["salud"])
def healthz():
    return {"status": "ok"}


@app.get("/readyz", tags=["salud"])
def readyz():
    db.fetch_one("SELECT 1 AS ok")
    return {"status": "ready"}


# ---------- observabilidad (solo admin) ----------
@app.get("/api/v1/admin/system", tags=["admin"])
def admin_system(user=Depends(auth.require_roles("admin"))):
    return system.snapshot()


# ---------- modelos ----------
class SignUp(BaseModel):
    email: EmailStr
    password: str = Field(min_length=8)
    name: str = Field(min_length=1, max_length=100)


class Confirm(BaseModel):
    email: EmailStr
    code: str


class Login(BaseModel):
    email: EmailStr
    password: str


class TicketIn(BaseModel):
    title: str = Field(min_length=3, max_length=200)
    description: str = Field(default="", max_length=5000)
    priority: str = "MEDIUM"
    category: Optional[str] = Field(default=None, max_length=60)


class TicketPatch(BaseModel):
    status: Optional[str] = None
    priority: Optional[str] = None
    assignee_id: Optional[str] = None  # id de usuario (agent/admin)
    assign_to_me: bool = False


class CommentIn(BaseModel):
    body: str = Field(min_length=1, max_length=5000)


class RoleIn(BaseModel):
    role: str


PHONE_RE = re.compile(r"^[0-9 +\-()]*$")


class ProfilePatch(BaseModel):
    """Solo campos editables; email y role se rechazan (422) por extra='forbid'."""

    model_config = ConfigDict(extra="forbid")
    name: Optional[str] = None
    phone: Optional[str] = None
    department: Optional[str] = None

    @field_validator("name")
    @classmethod
    def _name(cls, v):
        v = (v or "").strip()
        if not 1 <= len(v) <= 80:
            raise ValueError("El nombre debe tener entre 1 y 80 caracteres")
        return v

    @field_validator("phone")
    @classmethod
    def _phone(cls, v):
        if v is None:
            return None
        v = v.strip()
        if len(v) > 30:
            raise ValueError("El telefono admite hasta 30 caracteres")
        if not PHONE_RE.match(v):
            raise ValueError("El telefono solo admite digitos, espacios, +, - y parentesis")
        return v or None

    @field_validator("department")
    @classmethod
    def _dept(cls, v):
        if v is None:
            return None
        v = v.strip()
        if len(v) > 80:
            raise ValueError("El departamento admite hasta 80 caracteres")
        return v or None


# ---------- auth ----------
@app.post("/api/v1/auth/signup", tags=["auth"], status_code=201)
def signup(b: SignUp):
    cognito.signup(b.email, b.password, b.name)
    return {"message": "Revisa tu correo: te enviamos un codigo de verificacion"}


@app.post("/api/v1/auth/confirm", tags=["auth"])
def confirm(b: Confirm):
    cognito.confirm(b.email, b.code)
    # Solo tras confirmar (el usuario demostro controlar el correo). Best-effort: nunca altera la respuesta.
    try:
        ses_identity.request_verification(b.email)
    except Exception:
        log.exception("Fallo al solicitar verificacion SES")
    return {"message": "Cuenta confirmada"}


@app.post("/api/v1/auth/login", tags=["auth"])
def login(b: Login):
    return {"id_token": cognito.login(b.email, b.password)}


# ---------- usuarios ----------
@app.get("/api/v1/users/me", tags=["usuarios"])
def me(user=Depends(auth.current_user)):
    return user


def _email_verified_claim(creds: HTTPAuthorizationCredentials = Depends(auth.bearer)) -> bool:
    if creds is None:
        raise HTTPException(401, "Falta el token Bearer")
    return auth.decode_token(creds.credentials).get("email_verified") is True


@app.get("/api/v1/users/me/notifications", tags=["usuarios"])
def my_notifications(user=Depends(auth.current_user)):
    return {"email": user["email"], "status": ses_identity.status(user["email"])}


@app.post("/api/v1/users/me/notifications/verify", tags=["usuarios"])
def verify_my_notifications(user=Depends(auth.current_user), email_verified: bool = Depends(_email_verified_claim)):
    if not email_verified:
        raise HTTPException(403, "Tu correo no esta verificado en tu cuenta")
    st = ses_identity.status(user["email"])
    if st == "NOT_FOUND":
        ses_identity.request_verification(user["email"])
        st = ses_identity.status(user["email"])
    return {"email": user["email"], "status": st}


@app.patch("/api/v1/users/me", tags=["usuarios"])
def update_me(b: ProfilePatch, user=Depends(auth.current_user)):
    sent = b.model_fields_set
    if "name" in sent and b.name is None:  # name null explicito
        raise HTTPException(422, "El nombre no puede ser nulo")
    sets, params = [], []
    for f in ("name", "phone", "department"):
        if f in sent:
            sets.append(f"{f}=%s")  # nombres de columna fijos (no vienen del cliente)
            params.append(getattr(b, f))
    if not sets:
        return user
    return db.fetch_one(
        f"UPDATE users SET {', '.join(sets)} WHERE id=%s::uuid "
        "RETURNING id::text, cognito_sub, email, name, role, phone, department",
        params + [user["id"]],
    )


@app.get("/api/v1/users", tags=["usuarios"])
def list_users(role: Optional[str] = None, user=Depends(auth.require_roles("agent", "admin"))):
    if role:
        return db.fetch_all("SELECT id::text, email, name, role FROM users WHERE role=%s ORDER BY name", (role,))
    return db.fetch_all("SELECT id::text, email, name, role FROM users ORDER BY name")


@app.put("/api/v1/users/{user_id}/role", tags=["usuarios"])
def change_role(user_id: str, b: RoleIn, user=Depends(auth.require_roles("admin"))):
    if b.role not in config.ROLES:
        raise HTTPException(422, "Rol invalido")
    target = db.fetch_one("SELECT id::text, email FROM users WHERE id=%s::uuid", (user_id,))
    if not target:
        raise HTTPException(404, "Usuario no encontrado")
    cognito.set_role(target["email"], b.role)
    db.execute("UPDATE users SET role=%s WHERE id=%s::uuid", (b.role, user_id))
    return {"id": user_id, "role": b.role}


# ---------- helpers ----------
TICKET_SELECT = """
SELECT t.id::text, t.title, t.description, t.status, t.priority, t.category,
       t.requester_id::text, r.email AS requester_email, r.name AS requester_name,
       t.assignee_id::text, a.email AS assignee_email, a.name AS assignee_name,
       t.created_at, t.updated_at, t.resolved_at
FROM tickets t
JOIN users r ON r.id = t.requester_id
LEFT JOIN users a ON a.id = t.assignee_id
"""


def get_ticket_or_404(ticket_id: str, user: dict):
    try:
        t = db.fetch_one(TICKET_SELECT + " WHERE t.id=%s::uuid", (ticket_id,))
    except Exception:
        raise HTTPException(404, "Ticket no encontrado")
    if not t:
        raise HTTPException(404, "Ticket no encontrado")
    if user["role"] == "requester" and t["requester_id"] != user["id"]:
        raise HTTPException(404, "Ticket no encontrado")  # no revelar existencia
    return t


def staff_emails():
    return [r["email"] for r in db.fetch_all("SELECT email FROM users WHERE role IN ('agent','admin')")]


# ---------- tickets ----------
@app.post("/api/v1/tickets", tags=["tickets"], status_code=201)
def create_ticket(b: TicketIn, user=Depends(auth.current_user)):
    if b.priority not in config.VALID_PRIORITY:
        raise HTTPException(422, f"priority debe ser uno de {config.VALID_PRIORITY}")
    row = db.fetch_one(
        """INSERT INTO tickets (title, description, priority, category, requester_id)
           VALUES (%s,%s,%s,%s,%s::uuid) RETURNING id::text""",
        (b.title, b.description, b.priority, b.category, user["id"]),
    )
    t = get_ticket_or_404(row["id"], user)
    events.publish("ticket.created", t, user, [t["requester_email"]] + staff_emails())
    return t


@app.get("/api/v1/tickets", tags=["tickets"])
def list_tickets(
    status: Optional[str] = None,
    priority: Optional[str] = None,
    assignee: Optional[str] = Query(default=None, description="id de usuario o 'me'"),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    user=Depends(auth.current_user),
):
    where, params = [], []
    if user["role"] == "requester":
        where.append("t.requester_id = %s::uuid")
        params.append(user["id"])
    if status:
        where.append("t.status = %s")
        params.append(status)
    if priority:
        where.append("t.priority = %s")
        params.append(priority)
    if assignee:
        where.append("t.assignee_id = %s::uuid")
        params.append(user["id"] if assignee == "me" else assignee)
    clause = (" WHERE " + " AND ".join(where)) if where else ""
    total = db.fetch_one(f"SELECT count(*) AS n FROM tickets t{clause}", params)["n"]
    items = db.fetch_all(
        TICKET_SELECT + clause + " ORDER BY t.created_at DESC LIMIT %s OFFSET %s",
        params + [page_size, (page - 1) * page_size],
    )
    return {"total": total, "page": page, "page_size": page_size, "items": items}


@app.get("/api/v1/tickets/{ticket_id}", tags=["tickets"])
def get_ticket(ticket_id: str, user=Depends(auth.current_user)):
    t = get_ticket_or_404(ticket_id, user)
    t["comments"] = db.fetch_all(
        """SELECT c.id::text, c.body, c.created_at, u.name AS author_name, u.email AS author_email
           FROM comments c JOIN users u ON u.id=c.author_id WHERE c.ticket_id=%s::uuid ORDER BY c.created_at""",
        (ticket_id,),
    )
    return t


@app.patch("/api/v1/tickets/{ticket_id}", tags=["tickets"])
def patch_ticket(ticket_id: str, b: TicketPatch, user=Depends(auth.require_roles("agent", "admin"))):
    t = get_ticket_or_404(ticket_id, user)
    sets, params, evs = [], [], []
    if b.status and b.status != t["status"]:
        if b.status not in config.VALID_STATUS:
            raise HTTPException(422, f"status debe ser uno de {config.VALID_STATUS}")
        sets.append("status=%s")
        params.append(b.status)
        if b.status in ("RESOLVED", "CLOSED"):
            sets.append("resolved_at=now()")
        evs.append(("ticket.status_changed", {"from": t["status"], "to": b.status}))
    if b.priority and b.priority != t["priority"]:
        if b.priority not in config.VALID_PRIORITY:
            raise HTTPException(422, f"priority debe ser uno de {config.VALID_PRIORITY}")
        sets.append("priority=%s")
        params.append(b.priority)
    new_assignee = user["id"] if b.assign_to_me else b.assignee_id
    if new_assignee and new_assignee != t["assignee_id"]:
        a = db.fetch_one("SELECT id::text, role FROM users WHERE id=%s::uuid", (new_assignee,))
        if not a or a["role"] not in ("agent", "admin"):
            raise HTTPException(422, "El asignado debe ser agent o admin")
        sets.append("assignee_id=%s::uuid")
        params.append(new_assignee)
        evs.append(("ticket.assigned", {}))
    if not sets:
        return t
    sets.append("updated_at=now()")
    db.execute(f"UPDATE tickets SET {', '.join(sets)} WHERE id=%s::uuid", params + [ticket_id])
    t = get_ticket_or_404(ticket_id, user)
    recipients = [t["requester_email"], t["assignee_email"]]
    for etype, extra in evs:
        events.publish(etype, t, user, recipients, extra)
    return t


@app.post("/api/v1/tickets/{ticket_id}/comments", tags=["tickets"], status_code=201)
def add_comment(ticket_id: str, b: CommentIn, user=Depends(auth.current_user)):
    t = get_ticket_or_404(ticket_id, user)
    row = db.fetch_one(
        "INSERT INTO comments (ticket_id, author_id, body) VALUES (%s::uuid,%s::uuid,%s) RETURNING id::text, body, created_at",
        (ticket_id, user["id"], b.body),
    )
    db.execute("UPDATE tickets SET updated_at=now() WHERE id=%s::uuid", (ticket_id,))
    events.publish("ticket.commented", t, user, [t["requester_email"], t["assignee_email"]], {"comment": b.body[:300]})
    return row
