"""Worker: lee eventos de SQS, envia correo por SES y registra el resultado.

Garantias:
- At-least-once de SQS + idempotencia: UNIQUE(event_id, recipient) en notifications_log evita correos duplicados.
- Si falla el envio NO se borra el mensaje: SQS lo reintenta y tras 3 intentos pasa a la DLQ (redrive_policy).
"""
import json
import logging
import os
import signal
import time

import boto3
import psycopg

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("notifications")

REGION = os.environ.get("AWS_REGION", "us-east-1")
QUEUE_URL = os.environ["SQS_QUEUE_URL"]
DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://mesa:mesa@db:5432/mesa")
FROM_EMAIL = os.environ.get("SES_FROM_EMAIL", "")
# "false" => solo registra en log/BD (para probar sin SES)
SEND_EMAILS = os.environ.get("SEND_EMAILS", "true").lower() == "true"
APP_URL = os.environ.get("APP_URL", "")

SUBJECTS = {
    "ticket.created": "Nuevo ticket: {title}",
    "ticket.assigned": "Ticket asignado: {title}",
    "ticket.status_changed": "Ticket {title}: ahora esta {status}",
    "ticket.commented": "Nuevo comentario en: {title}",
}
BODIES = {
    "ticket.created": "{actor} creo el ticket \"{title}\" (prioridad {priority}).",
    "ticket.assigned": "{actor} asigno el ticket \"{title}\". Estado: {status}.",
    "ticket.status_changed": "{actor} cambio el estado de \"{title}\" de {from} a {to}.",
    "ticket.commented": "{actor} comento en \"{title}\":\n\n{comment}",
}

_running = True
signal.signal(signal.SIGTERM, lambda *_: globals().update(_running=False))
signal.signal(signal.SIGINT, lambda *_: globals().update(_running=False))


def render(ev):
    data = {**ev, **ev.get("extra", {})}
    data.setdefault("from", "")
    data.setdefault("to", ev.get("status", ""))
    data.setdefault("comment", "")
    subject = SUBJECTS.get(ev["event_type"], "Actualizacion de ticket: {title}").format_map(data)
    body = BODIES.get(ev["event_type"], "Hubo una actualizacion en \"{title}\".").format_map(data)
    if APP_URL:
        body += f"\n\nAbrir mesa de ayuda: {APP_URL}"
    return subject, body


def already_sent(conn, event_id, recipient):
    r = conn.execute(
        "SELECT 1 FROM notifications_log WHERE event_id=%s AND recipient=%s AND status='SENT'",
        (event_id, recipient),
    ).fetchone()
    return r is not None


def log_result(conn, ev, recipient, status, error=None):
    conn.execute(
        """INSERT INTO notifications_log (event_id, event_type, ticket_id, recipient, status, error)
           VALUES (%s,%s,%s,%s,%s,%s)
           ON CONFLICT (event_id, recipient) DO UPDATE SET status=EXCLUDED.status, error=EXCLUDED.error, sent_at=now()""",
        (ev["event_id"], ev["event_type"], ev["ticket_id"], recipient, status, error),
    )


def send_email(ses, to, subject, body):
    ses.send_email(
        Source=FROM_EMAIL,
        Destination={"ToAddresses": [to]},
        Message={"Subject": {"Data": subject, "Charset": "UTF-8"}, "Body": {"Text": {"Data": body, "Charset": "UTF-8"}}},
    )


def handle(conn, ses, ev):
    subject, body = render(ev)
    failures = []
    for rcpt in ev.get("recipient_emails", []):
        if already_sent(conn, ev["event_id"], rcpt):
            continue
        try:
            if SEND_EMAILS:
                send_email(ses, rcpt, subject, body)
            else:
                log.info("[SIMULADO] a=%s asunto=%s", rcpt, subject)
            log_result(conn, ev, rcpt, "SENT")
        except Exception as e:  # p. ej. SES sandbox: destinatario no verificado
            log.warning("Fallo envio a %s: %s", rcpt, e)
            log_result(conn, ev, rcpt, "FAILED", str(e)[:500])
            failures.append(rcpt)
    if failures:
        raise RuntimeError(f"Fallo el envio a: {failures}")


def main():
    sqs = boto3.client("sqs", region_name=REGION)
    ses = boto3.client("ses", region_name=REGION)
    log.info("Worker listo. cola=%s envio_real=%s", QUEUE_URL, SEND_EMAILS)
    with psycopg.connect(DATABASE_URL, autocommit=True) as conn:
        while _running:
            try:
                resp = sqs.receive_message(QueueUrl=QUEUE_URL, MaxNumberOfMessages=5, WaitTimeSeconds=10)
            except Exception:
                log.exception("Error leyendo SQS; reintento en 5s")
                time.sleep(5)
                continue
            for m in resp.get("Messages", []):
                try:
                    handle(conn, ses, json.loads(m["Body"]))
                    sqs.delete_message(QueueUrl=QUEUE_URL, ReceiptHandle=m["ReceiptHandle"])
                except Exception:
                    # No se borra: SQS reintenta (max 3) y despues va a la DLQ
                    log.exception("Mensaje %s no procesado; volvera a la cola", m.get("MessageId"))


if __name__ == "__main__":
    main()
