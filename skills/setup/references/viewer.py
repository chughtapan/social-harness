"""Show the owner the message history of a dedicated local demo database."""

import os
import secrets
from pathlib import Path

import psycopg
import uvicorn
from psycopg.rows import dict_row
from starlette.applications import Starlette
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.requests import Request
from starlette.responses import HTMLResponse, JSONResponse
from starlette.routing import Route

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


async def events(request: Request) -> JSONResponse:
    after = request.path_params["after"]
    if after >= 2**63:
        return JSONResponse([], status_code=400)
    async with await psycopg.AsyncConnection.connect(
        os.environ["SHARNESS_DATABASE_URL"],
        options="-c default_transaction_read_only=on",
        connect_timeout=3,
    ) as db:
        cursor = db.cursor(row_factory=dict_row)
        await cursor.execute(
            """
            SELECT position::text AS position, conversation_id AS conversation,
                   occurred_at_ms AS time, payload->>'type' AS kind,
                   coalesce(payload->>'msgId', payload #>> '{message,id}') AS id,
                   payload #>> '{message,sender}' = 'server' AS server,
                   payload #> '{message,fields}' AS fields, payload->'feedback' AS feedback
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
        return JSONResponse(await cursor.fetchall(), headers=HEADERS)


if __name__ == "__main__":
    if not os.getenv("SHARNESS_DATABASE_URL"):
        raise SystemExit("Set SHARNESS_DATABASE_URL to the local demo database.")
    path = f"/{secrets.token_urlsafe(24)}/"
    app = Starlette(routes=[Route(path, index), Route(path + "events/{after:int}", events)])
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1"])
    print(f"Open http://127.0.0.1:4320{path}", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=4320, access_log=False, proxy_headers=False)
