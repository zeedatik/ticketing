"""Publicacion de eventos a SNS (ticket-events). SNS -> SQS -> notifications-service."""
import json
import logging
import uuid
from datetime import datetime, timezone

import boto3

from . import config

log = logging.getLogger("events")
_sns = None


def _client():
    global _sns
    if _sns is None:
        _sns = boto3.client("sns", region_name=config.AWS_REGION)
    return _sns


def publish(event_type: str, ticket: dict, actor: dict, recipients: list, extra: dict | None = None):
    # No se notifica al que hizo la accion y se eliminan duplicados
    emails = sorted({r for r in recipients if r and r != actor.get("email")})
    event = {
        "event_id": str(uuid.uuid4()),
        "event_type": event_type,
        "ticket_id": str(ticket["id"]),
        "title": ticket["title"],
        "status": ticket["status"],
        "priority": ticket["priority"],
        "actor": actor.get("name") or actor.get("email"),
        "recipient_emails": emails,
        "extra": extra or {},
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    if not emails:
        return event
    if not config.PUBLISH_EVENTS or not config.SNS_TOPIC_ARN:
        log.info("EVENTO (sin publicar): %s", json.dumps(event))
        return event
    try:
        _client().publish(TopicArn=config.SNS_TOPIC_ARN, Message=json.dumps(event))
    except Exception:
        # Un fallo de la cola NO debe tumbar la creacion del ticket
        log.exception("No se pudo publicar el evento %s", event["event_id"])
    return event
