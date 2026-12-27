"""Stream committed message events from a local Social Harness database to its operator."""

import asyncio
import json
import os
import secrets
from collections.abc import AsyncIterator
from pathlib import Path

import psycopg
import uvicorn
from psycopg.rows import dict_row
from starlette.applications import Starlette
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.requests import Request
from starlette.responses import HTMLResponse, StreamingResponse
from starlette.routing import Route

MAX_POSITION = 2**63 - 1
PAGE = Path(__file__).with_suffix(".html").read_text()
HEADERS = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
        "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    ),
}


async def index(_request: Request) -> HTMLResponse:
    return HTMLResponse(PAGE, headers=HEADERS)


async def stream(after: int) -> AsyncIterator[str]:
    async with await psycopg.AsyncConnection.connect(
        os.environ["SHARNESS_DATABASE_URL"],
        options="-c default_transaction_read_only=on",
        connect_timeout=3,
        autocommit=True,
    ) as db:
        cursor = db.cursor(row_factory=dict_row)
        # A read-only connection sees each new commit without holding a transaction open.
        idle = 0
        while True:
            await cursor.execute(
                """
                SELECT position::text AS position, conversation_id AS conversation,
                       occurred_at_ms AS time, payload->>'type' AS kind,
                       coalesce(payload->>'msgId', payload #>> '{message,id}') AS id,
                       payload #>> '{message,sender}' = 'server' AS server,
                       payload #> '{message,fields}' AS fields,
                       payload->>'rule' AS rule, payload->'feedback' AS feedback
                  FROM events
                 WHERE position > %s
                   AND payload->>'type' IN (
                     'conversation.message-received', 'firewall.allowed', 'firewall.blocked',
                     'conversation.message-delivered', 'conversation.closed'
                   )
                 ORDER BY events.position LIMIT 250
                """,
                (after,),
            )
            rows = await cursor.fetchall()
            if rows:
                after = int(rows[-1]["position"])
                yield f"id: {after}\ndata: {json.dumps(rows)}\n\n"
                idle = 0
                continue
            if idle % 30 == 0:
                yield "data: []\n\n"
            idle += 1
            await asyncio.sleep(0.5)


async def events(request: Request) -> StreamingResponse:
    last = request.headers.get("last-event-id", "0")
    after = (
        int(last)
        if last.isascii() and last.isdigit() and len(last) <= len(str(MAX_POSITION))
        else 0
    )
    return StreamingResponse(
        stream(min(after, MAX_POSITION)), media_type="text/event-stream", headers=HEADERS
    )


def serve(path: str) -> None:
    app = Starlette(routes=[Route(path, index), Route(path + "events", events)])
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1"])
    print(f"Open http://127.0.0.1:4320{path}", flush=True)
    uvicorn.run(
        app,
        host="127.0.0.1",
        port=4320,
        access_log=False,
        proxy_headers=False,
        timeout_graceful_shutdown=2,
    )


if __name__ == "__main__":
    if not os.getenv("SHARNESS_DATABASE_URL"):
        raise SystemExit("Set SHARNESS_DATABASE_URL to the local demo database.")
    serve(f"/{secrets.token_urlsafe(24)}/")
