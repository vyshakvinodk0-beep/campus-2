#!/usr/bin/env python3
"""
CampusInsight AI - Standard-Library SMTP Email Dispatcher.
Zero third-party dependencies. Reads payload strictly from stdin JSON so
credentials and OTP codes never appear in process argv.
"""

import json
import os
import smtplib
import ssl
import sys
from email.message import EmailMessage


def _env(*keys: str, default: str = "") -> str:
    for k in keys:
        val = (os.environ.get(k) or "").strip()
        if val:
            return val
    return default


def send_email(payload: dict) -> dict:
    host = _env("EMAIL_HOST", "SMTP_HOST")
    port_raw = _env("EMAIL_PORT", "SMTP_PORT", default="587")
    username = _env("EMAIL_USERNAME", "SMTP_USER")
    password = _env("EMAIL_PASSWORD", "SMTP_PASS")
    mail_from = _env("EMAIL_FROM", "SMTP_FROM", default=username)

    if not host or not username or not password:
        return {
            "ok": False,
            "code": "SMTP_NOT_CONFIGURED",
            "error": (
                "SMTP credentials are missing in .env. Set EMAIL_HOST, EMAIL_PORT, "
                "EMAIL_USERNAME, EMAIL_PASSWORD (e.g. Gmail App Password), and EMAIL_FROM."
            ),
        }

    try:
        port = int(port_raw)
    except ValueError:
        port = 587

    to_addr = str(payload.get("to") or "").strip()
    subject = str(payload.get("subject") or "CampusInsight AI Notification").strip()
    text_body = str(payload.get("text") or "").strip()
    html_body = str(payload.get("html") or "").strip()

    if not to_addr:
        return {"ok": False, "code": "INVALID_RECIPIENT", "error": "Recipient email is missing."}

    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = mail_from
    msg["To"] = to_addr
    msg.set_content(text_body or "Please view this message in an HTML-capable email client.")
    if html_body:
        msg.add_alternative(html_body, subtype="html")

    context = ssl.create_default_context()
    try:
        if port == 465:
            with smtplib.SMTP_SSL(host, port, timeout=15, context=context) as server:
                server.login(username, password)
                server.send_message(msg)
        else:
            with smtplib.SMTP(host, port, timeout=15) as server:
                server.ehlo()
                server.starttls(context=context)
                server.ehlo()
                server.login(username, password)
                server.send_message(msg)
        return {"ok": True}
    except smtplib.SMTPAuthenticationError:
        return {
            "ok": False,
            "code": "SMTP_AUTH_FAILED",
            "error": "SMTP authentication failed. Verify EMAIL_USERNAME and EMAIL_PASSWORD (for Gmail, use a 16-character App Password).",
        }
    except Exception as exc:
        return {
            "ok": False,
            "code": "SMTP_SEND_FAILED",
            "error": f"Failed to send email via {host}:{port}: {type(exc).__name__}: {str(exc)[:180]}",
        }


def main():
    raw = sys.stdin.read() or "{}"
    try:
        payload = json.loads(raw)
    except Exception as exc:
        print(json.dumps({"ok": False, "code": "BAD_PAYLOAD", "error": str(exc)}))
        sys.exit(1)

    res = send_email(payload)
    print(json.dumps(res))
    if not res.get("ok"):
        sys.exit(0)


if __name__ == "__main__":
    main()
