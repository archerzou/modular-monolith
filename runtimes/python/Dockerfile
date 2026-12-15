# syntax=docker/dockerfile:1
FROM python:3.15-slim AS verify

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /build

COPY runtimes/python/pyproject.toml ./pyproject.toml
COPY runtimes/python/modular_monolith ./modular_monolith
COPY runtimes/python/tests ./tests

RUN pip install "ruff>=0.8.0,<1.0.0" . \
    && ruff check modular_monolith tests \
    && python -m compileall -q modular_monolith tests \
    && python -B -m unittest discover -s tests -v


FROM python:3.15-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PORT=8080

WORKDIR /app

COPY runtimes/python/pyproject.toml ./pyproject.toml
RUN python -c "import pathlib, subprocess, sys, tomllib; d = tomllib.loads(pathlib.Path('pyproject.toml').read_text()); subprocess.check_call([sys.executable, '-m', 'pip', 'install', 'setuptools>=68.0', *d['project']['dependencies']])" \
    && useradd --create-home --uid 10001 modular_monolith

COPY runtimes/python/modular_monolith ./modular_monolith
# The application is imported from /app, and PYTHONDONTWRITEBYTECODE stops the container from caching
# bytecode at run time, so it is compiled here: otherwise every worker process compiles every module again
# on each start. The last line fails the build if a C accelerator is missing, because uvicorn and psycopg
# would otherwise fall back to their pure-Python event loop, HTTP parser and libpq wrapper without a word.
RUN pip install --no-deps --no-build-isolation . \
    && python -m compileall -q modular_monolith \
    && python -c "import httptools, uvloop, psycopg; assert psycopg.pq.__impl__ != 'python', psycopg.pq.__impl__" \
    && chown -R modular_monolith:modular_monolith /app

USER modular_monolith

EXPOSE 8080

CMD ["python", "-m", "modular_monolith.api.server"]
