FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim
WORKDIR /opt/operator
COPY deploy/operator/pyproject.toml deploy/operator/uv.lock ./
RUN uv sync --locked --no-dev --no-install-project
COPY --chmod=644 deploy/operator/*.py ./
COPY --chmod=755 deploy/operator/public/ ./public/
USER 65534:65534
EXPOSE 7438
CMD [".venv/bin/uvicorn", "dashboard:app", "--host", "0.0.0.0", "--port", "7438", "--no-access-log"]
