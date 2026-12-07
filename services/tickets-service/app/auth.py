"""Validacion de JWT de Cognito (ID token): firma JWKS, iss, aud, exp, token_use y grupos."""
import logging

import jwt
from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from . import config, db

log = logging.getLogger("auth")
bearer = HTTPBearer(auto_error=False)
_jwk_client = None


def jwk_client():
    global _jwk_client
    if _jwk_client is None:
        _jwk_client = jwt.PyJWKClient(config.JWKS_URL, cache_keys=True)
    return _jwk_client


def decode_token(token: str) -> dict:
    try:
        key = jwk_client().get_signing_key_from_jwt(token).key
        claims = jwt.decode(
            token,
            key,
            algorithms=["RS256"],
            audience=config.COGNITO_APP_CLIENT_ID,
            issuer=config.ISSUER,
        )
    except Exception as e:
        # El detalle va al log; al cliente solo un mensaje generico (no filtrar internals)
        log.warning("Token rechazado: %s", e)
        raise HTTPException(401, "Token invalido o expirado")
    if claims.get("token_use") != "id":
        raise HTTPException(401, "Se requiere el ID token")
    return claims


def role_from_claims(claims: dict) -> str:
    groups = claims.get("cognito:groups", []) or []
    for r in ("admin", "agent", "requester"):
        if r in groups:
            return r
    return "requester"


def current_user(creds: HTTPAuthorizationCredentials = Depends(bearer)) -> dict:
    if creds is None:
        raise HTTPException(401, "Falta el token Bearer")
    claims = decode_token(creds.credentials)
    role = role_from_claims(claims)
    row = db.fetch_one(
        # Decision: el name del token solo se usa en el INSERT inicial (o si la BD aun no tiene nombre).
        # Si se sobrescribiera aqui, la edicion de "Mi perfil" se perderia en el siguiente request.
        # email y role siguen sincronizandose desde Cognito (fuente de verdad).
        """INSERT INTO users (cognito_sub, email, name, role) VALUES (%s,%s,%s,%s)
           ON CONFLICT (cognito_sub) DO UPDATE SET email=EXCLUDED.email,
             name=COALESCE(users.name, EXCLUDED.name), role=EXCLUDED.role
           RETURNING id::text, cognito_sub, email, name, role, phone, department""",
        (claims["sub"], claims.get("email", ""), claims.get("name"), role),
    )
    return row


def require_roles(*roles):
    def dep(user: dict = Depends(current_user)):
        if user["role"] not in roles:
            raise HTTPException(403, "No tienes permiso para esta accion")
        return user

    return dep
