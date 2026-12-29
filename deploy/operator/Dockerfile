FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim
WORKDIR /opt/operator
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-install-project
COPY dashboard.py activity.py evidence.py history.py receiver.py ./
COPY public/ ./public/
USER 65534:65534
EXPOSE 7438
CMD [".venv/bin/uvicorn", "dashboard:app", "--host", "0.0.0.0", "--port", "7438", "--no-access-log"]
