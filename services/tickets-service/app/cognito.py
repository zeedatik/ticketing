"""Registro / login contra Cognito. Estas operaciones son publicas (no requieren credenciales AWS)."""
import boto3
from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import ClientError
from fastapi import HTTPException

from . import config

_idp = None
_admin = None


def idp():
    global _idp
    if _idp is None:
        _idp = boto3.client(
            "cognito-idp", region_name=config.AWS_REGION, config=Config(signature_version=UNSIGNED)
        )
    return _idp


def admin():
    """Cliente con credenciales (usuario IAM de la app) para asignar roles."""
    global _admin
    if _admin is None:
        _admin = boto3.client("cognito-idp", region_name=config.AWS_REGION)
    return _admin


def _err(e: ClientError):
    msg = e.response.get("Error", {}).get("Message", str(e))
    code = e.response.get("Error", {}).get("Code", "")
    status = 400 if code not in ("NotAuthorizedException", "UserNotConfirmedException") else 401
    return HTTPException(status, msg)


def signup(email, password, name):
    try:
        idp().sign_up(
            ClientId=config.COGNITO_APP_CLIENT_ID,
            Username=email,
            Password=password,
            UserAttributes=[{"Name": "email", "Value": email}, {"Name": "name", "Value": name}],
        )
    except ClientError as e:
        raise _err(e)


def confirm(email, code):
    try:
        idp().confirm_sign_up(ClientId=config.COGNITO_APP_CLIENT_ID, Username=email, ConfirmationCode=code)
    except ClientError as e:
        raise _err(e)


def login(email, password):
    try:
        r = idp().initiate_auth(
            ClientId=config.COGNITO_APP_CLIENT_ID,
            AuthFlow="USER_PASSWORD_AUTH",
            AuthParameters={"USERNAME": email, "PASSWORD": password},
        )
    except ClientError as e:
        raise _err(e)
    return r["AuthenticationResult"]["IdToken"]


def set_role(email, role):
    """Mueve al usuario al grupo del rol (y lo saca de los demas)."""
    try:
        groups = admin().admin_list_groups_for_user(UserPoolId=config.COGNITO_USER_POOL_ID, Username=email)["Groups"]
        for g in groups:
            if g["GroupName"] in config.ROLES and g["GroupName"] != role:
                admin().admin_remove_user_from_group(
                    UserPoolId=config.COGNITO_USER_POOL_ID, Username=email, GroupName=g["GroupName"]
                )
        admin().admin_add_user_to_group(UserPoolId=config.COGNITO_USER_POOL_ID, Username=email, GroupName=role)
    except ClientError as e:
        raise _err(e)
