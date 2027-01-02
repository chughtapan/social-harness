"""Run a disposable, guarded Salon on loopback until the parent closes its pipe."""

import asyncio
import os
import socket
import sys
import tempfile
from importlib import import_module

import uvicorn


async def serve(provider: str):
    # Salon is installed in the checkout's virtual environment.
    cfg = import_module("salon.config")
    cfg.load_env()
    if provider == "anthropic" and (problem := cfg.api_key_problem()):
        raise SystemExit(problem)

    create_app = import_module("salon.server.app").create_app
    app = create_app(public=True, default_mode="guarded", default_provider=provider)
    config = uvicorn.Config(
        app,
        access_log=False,
        log_level="error",
        proxy_headers=False,
        timeout_graceful_shutdown=2,
    )
    server = uvicorn.Server(config)
    loop = asyncio.get_running_loop()

    def stop():
        loop.remove_reader(sys.stdin)
        server.should_exit = True

    loop.add_reader(sys.stdin, stop)
    with socket.create_server(("127.0.0.1", 0)) as listener:
        print(listener.getsockname()[1], flush=True)
        await server.serve(sockets=[listener])


if __name__ == "__main__":
    # Pending receptionist tasks finish cleanup before their world is removed.
    with tempfile.TemporaryDirectory(prefix="salon-") as directory:
        os.environ["SALON_RUNS_DIR"] = directory
        asyncio.run(serve(sys.argv[1]))
