"""Serve a read-only view of one deployment. The OTLP writer has a separate key."""

import base64
import json
import os
from http import HTTPStatus
from http.client import HTTPConnection
from http.client import HTTPException as HTTPError
from pathlib import Path
from secrets import compare_digest

import psycopg
from psycopg.rows import DictRow, dict_row
from psycopg.sql import SQL
from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.responses import JSONResponse, Response
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

import activity
import evidence
import history
from receiver import Receiver


def secret(key):
    value = os.environ.get(key)
    if not value:
        raise RuntimeError(f"Set {key} before starting the dashboard.")
    return value


DATABASE = secret("OPERATOR_DATABASE_URL")
USERNAME = os.getenv("OPERATOR_USERNAME", "operator")
if not USERNAME.strip() or ":" in USERNAME:
    raise RuntimeError("Set OPERATOR_USERNAME to a nonblank name without a colon.")
credentials = f"{USERNAME}:{secret('OPERATOR_PASSWORD')}"
READER = "Basic " + base64.b64encode(credentials.encode()).decode()
WRITER = "Bearer " + secret("OPERATOR_OTLP_KEY")
NAME = os.getenv("OPERATOR_NAME", "Social Harness")
receiver = Receiver(os.getenv("OTEL_SERVICE_NAME", "sharness"))
PAGE = activity.PAGE
MODE = os.getenv("OPERATOR_MODE")
STATUS_PORT = int(os.environ.get("OPERATOR_STATUS_PORT", "0"))
STATUS_KEY = secret("OPERATOR_STATUS_KEY") if STATUS_PORT else None


def serving_status():
    if not STATUS_PORT:
        return {}
    listener = HTTPConnection("127.0.0.1", STATUS_PORT, timeout=2)
    try:
        listener.request("GET", "/status", headers={"Authorization": f"Bearer {STATUS_KEY}"})
        response = listener.getresponse()
        if response.status == HTTPStatus.OK:
            data = json.load(response)
            return {"serving": data["serving"], "reloadFailure": data.get("reloadFailure")}
    except (OSError, HTTPError, ValueError, KeyError):
        pass
    finally:
        listener.close()
    return {"status": "Serving status unavailable"}


def connect():
    db = psycopg.Connection[DictRow].connect(
        DATABASE,
        row_factory=dict_row,
        connect_timeout=5,
        options="-c default_transaction_read_only=on -c statement_timeout=5000",
    )
    db.isolation_level = psycopg.IsolationLevel.REPEATABLE_READ
    return db


def observed_types(db):
    return db.execute(
        activity.MESSAGES
        + SQL("""
        , types AS (
          SELECT DISTINCT t->>'norm' AS norm, t->>'type' AS kind, pos, id
          FROM messages CROSS JOIN LATERAL jsonb_array_elements(message_types) AS t
        )
        SELECT DISTINCT ON (norm,kind) norm,kind,id AS conversation_id,
               pos::text AS event, count(*) OVER (PARTITION BY norm,kind) AS count
        FROM types ORDER BY norm,kind,pos DESC
    """)
    ).fetchall()


def overview(request):
    with connect() as db:
        counts = db.execute("""
          SELECT count(DISTINCT conversation_id) AS conversations,
            count(DISTINCT payload->'client') AS clients,
            count(*) FILTER (WHERE payload->>'type'='conversation.message-received') AS received,
            count(*) FILTER (WHERE payload->>'type'='firewall.allowed') AS allowed,
            count(*) FILTER (WHERE payload->>'type'='firewall.blocked') AS blocked,
            count(*) FILTER (WHERE payload->>'type'='monitoring.alert') AS alerts,
            count(*) FILTER (WHERE payload->>'type'='monitoring.type-inference-run') AS inferred
          FROM events
        """).fetchone()
        config = history.configuration(db)
        if request.query_params.get("types"):
            config["observed"] = observed_types(db)
    config.update(serving_status())
    return JSONResponse(
        {
            "name": NAME,
            "mode": MODE,
            "counts": counts,
            "telemetry": receiver.snapshot(),
            "config": config,
        }
    )


def before(request):
    raw = request.query_params.get("before", "9223372036854775807")
    if not raw.isdecimal() or len(raw) > len(str(2**63 - 1)) or int(raw) > 2**63 - 1:
        raise HTTPException(400)
    return int(raw)


def paged(rows, key):
    cursor = str(rows[PAGE - 1][key]) if len(rows) > PAGE else None
    return JSONResponse({"items": rows[:PAGE], "next": cursor})


def conversations(request):
    kind = request.query_params.get("event", "")
    query = request.query_params.get("q", "").strip()
    with connect() as db:
        rows = db.execute(
            """
          WITH grouped AS (
            SELECT conversation_id AS id, max(position) AS cursor, min(occurred_at_ms) AS first,
                   max(occurred_at_ms) AS last,
           count(*) FILTER (WHERE payload->>'type'='conversation.message-received') AS count,
           count(*) FILTER (WHERE payload->>'type'='monitoring.type-inference-run') AS inferred,
           count(*) FILTER (WHERE payload->>'type'='firewall.blocked') AS blocked,
           count(*) FILTER (WHERE payload->>'type'='monitoring.alert') AS alerts
            FROM events GROUP BY conversation_id
            HAVING max(position)<%s AND (%s='' OR strpos(lower(conversation_id),lower(%s))>0
               OR bool_or(strpos(lower(payload::text),lower(%s))>0))
              AND (%s='' OR bool_or(payload->>'type'=%s))
            ORDER BY cursor DESC LIMIT %s
          )
          SELECT g.*, c.client, c.preview FROM grouped g LEFT JOIN LATERAL (
            SELECT concat_ws(' · ',payload#>>'{client,clientId}',payload#>>'{client,userId}',
                             payload#>>'{client,agentId}') AS client,
              left(CASE WHEN payload#>>'{message,fields,norm}'='message'
                         AND payload#>>'{message,fields,type}'='say'
                        THEN payload#>>'{message,fields,text}'
                        ELSE payload#>>'{message,fields}' END,200) AS preview
            FROM events WHERE conversation_id=g.id
             AND payload->>'type'='conversation.message-received'
            ORDER BY position LIMIT 1
          ) c ON true ORDER BY g.cursor DESC
        """,
            (before(request), query, query, query, kind, kind, PAGE + 1),
        ).fetchall()
    return paged(rows, "cursor")


def event(row):
    return dict(
        row["payload"],
        position=str(row["position"]),
        timestamp=row["occurred_at_ms"],
        conversationId=row["conversation_id"],
    )


def conversation(request):
    key = request.query_params.get("id")
    with connect() as db:
        rows = db.execute(
            "SELECT * FROM events WHERE conversation_id=%s ORDER BY position", (key,)
        ).fetchall()
        publications = history.at_receipts(db, key)
    if not rows:
        raise HTTPException(404, "Conversation not found.")
    return JSONResponse(
        {"id": key, "events": [event(r) for r in rows], "publications": publications}
    )


def alerts(request):
    with connect() as db:
        rows = db.execute(
            """
           SELECT * FROM events WHERE payload->>'type'='monitoring.alert' AND position<%s
           ORDER BY position DESC LIMIT %s
        """,
            (before(request), PAGE + 1),
        ).fetchall()
    return paged([event(r) for r in rows], "position")


def read_view(request):
    params = request.query_params
    name = request.path_params["view"]
    views = {
        "explore": activity.explore,
        "alerts": evidence.alert_list,
        "alert": evidence.evidence,
        "summary": activity.summary,
        "configuration": history.configuration,
    }
    if name not in views:
        raise HTTPException(404)
    with connect() as db:
        data = views[name](db, params)
        if name == "summary" and params.get("home") and not params.get("prior"):
            data["recent"] = activity.explore(db, params, limit=5)["items"]
            data["raised"] = evidence.alert_list(db, params, limit=3)["items"]
    return JSONResponse(data)


def deployment(_request):
    with connect() as db:
        revision = None
        if history.available(db):
            revision = db.execute(
                "SELECT max(revision)::text AS revision FROM sharness_revisions"
            ).fetchone()["revision"]
    return JSONResponse({"name": NAME, "mode": MODE, "revision": revision, **serving_status()})


def telemetry(_request):
    return JSONResponse(receiver.snapshot())


async def store_unavailable(_request, _error):
    return Response("The event store could not complete this request.", status_code=503)


app = Starlette(
    exception_handlers={psycopg.OperationalError: store_unavailable},
    routes=[
        Route("/api/overview", overview),
        Route("/api/conversations", conversations),
        Route("/api/conversation", conversation),
        Route("/api/alerts", alerts),
        Route("/api/deployment", deployment),
        Route("/api/telemetry", telemetry),
        Route("/api/view/{view}", read_view),
        Route("/v1/traces", receiver.ingest, methods=["POST"]),
        Route("/v1/metrics", receiver.ingest, methods=["POST"]),
        Mount("/", app=StaticFiles(directory=Path(__file__).with_name("public"), html=True)),
    ],
)
app.add_middleware(
    TrustedHostMiddleware,
    allowed_hosts=os.getenv("OPERATOR_HOSTS", "127.0.0.1,localhost").split(","),
)


async def authorize(request, call_next):
    ingesting = request.url.path in {"/v1/traces", "/v1/metrics"}
    expected = WRITER if ingesting else READER
    if not compare_digest(request.headers.get("authorization", "").encode(), expected.encode()):
        return Response(
            status_code=401,
            headers={
                "WWW-Authenticate": "Bearer"
                if ingesting
                else 'Basic realm="Social Harness", charset="UTF-8"'
            },
        )
    response = await call_next(request)
    response.headers.update(
        {
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": (
                "default-src 'self'; frame-ancestors 'none'; "
                "style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
                "object-src 'none'; base-uri 'none'"
            ),
        }
    )
    return response


app.add_middleware(BaseHTTPMiddleware, dispatch=authorize)
