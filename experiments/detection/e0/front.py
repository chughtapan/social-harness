"""One local origin for a salon and its Social Harness daemon: the daemon's Poppy paths go to
the daemon, everything else to the salon. Usage: front.py <port> <salon-port> <daemon-port>."""

import sys

import httpx
import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import Route

PORT, SALON, DAEMON = (int(a) for a in sys.argv[1:4])
DAEMON_PATHS = ("/poppy/", "/.well-known/oauth-protected-resource/poppy/")
HOP = {"connection", "transfer-encoding", "content-length", "content-encoding", "keep-alive"}
client = httpx.AsyncClient(timeout=75, follow_redirects=False)


async def forward(request: Request) -> Response:
    path = request.url.path
    port = DAEMON if path.startswith(DAEMON_PATHS) else SALON
    url = f"http://127.0.0.1:{port}{path}"
    if request.url.query:
        url += f"?{request.url.query}"
    headers = [(k, v) for k, v in request.headers.items() if k.lower() not in HOP]
    answer = await client.request(request.method, url, headers=headers, content=await request.body())
    kept = {k: v for k, v in answer.headers.items() if k.lower() not in HOP}
    return Response(answer.content, answer.status_code, kept)


app = Starlette(routes=[Route("/{path:path}", forward, methods=["GET", "POST", "PUT", "DELETE", "PATCH"])])
if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")
