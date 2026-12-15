"""Process entry point: `python -m modular_monolith.api.server`.

It imports only the settings and uvicorn. With several workers this process is their supervisor and never
serves a request, so it does not load the application: each worker imports `modular_monolith.api.main`
itself."""

from __future__ import annotations

import logging

from modular_monolith.common.config import AppSettings


def run() -> None:
    import uvicorn

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    cfg = AppSettings.from_env()
    if cfg.outbox_workers_per_module != cfg.outbox_workers:
        # Logged here and not by the application: with several workers this is the only process whose
        # INFO lines are shown, and every worker computes the same number.
        logging.getLogger("modular_monolith.outbox").info(
            "Outbox__Workers=%d is limited to %d per module: each of the %d process(es) has %d database connections.",
            cfg.outbox_workers,
            cfg.outbox_workers_per_module,
            cfg.workers,
            cfg.pool_size_per_worker,
        )
    # Forwarded headers are resolved by TrustedProxies (ForwardedHeaders__TrustedProxies), not by uvicorn.
    # uvicorn picks its event loop and HTTP parser by what is installed: uvloop and httptools (both in the
    # dependencies) replace the pure-Python asyncio selector loop and h11.
    if cfg.workers > 1:
        # One process per core, as Python services run in production: each worker builds its own app (pool,
        # event bus, outbox processors) from the environment. Outbox claims use FOR UPDATE SKIP LOCKED and
        # migrations take an advisory lock, so the workers share the database safely.
        uvicorn.run(
            "modular_monolith.api.main:create_app",
            factory=True,
            workers=cfg.workers,
            host="0.0.0.0",
            port=cfg.port,
            log_level="info",
            access_log=cfg.access_log,
            proxy_headers=False,
        )
        return

    from modular_monolith.api.main import create_app

    uvicorn.run(
        create_app(cfg),
        host="0.0.0.0",
        port=cfg.port,
        log_level="info",
        access_log=cfg.access_log,
        proxy_headers=False,
    )


if __name__ == "__main__":
    run()
