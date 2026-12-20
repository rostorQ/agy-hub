from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from typing import AsyncIterator

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app import __version__
from app.config import settings
from app.db import get_db, init_db
from app.guardrails import guardrails
from app.peer_direct import start_peer_sync, stop_peer_sync
from app.queue_db import queue_db
from app.queue_sync import handle_pg_queue_notify
from app.routers import agy, api_keys, auth, automations, delegate, files, messages, office, push, rules, system, topics, work_orders
from app.webpush import ensure_vapid_keys

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)


async def _background_sweeper_loop() -> None:
    """Periodic 30s sweeper for expired queue leases, Email Bridge Drafts, and scheduled Automations."""
    from app.email_bridge import is_email_bridge_configured, sync_email_bridge
    from app.routers.automations import tick_due_automations
    from app.routers.work_orders import reclaim_expired_leases

    while True:
        try:
            await asyncio.sleep(30.0)
            await reclaim_expired_leases()
            await tick_due_automations()
            if is_email_bridge_configured():
                await sync_email_bridge()
        except asyncio.CancelledError:
            break
        except Exception as exc:
            logging.getLogger(__name__).debug("Background sweeper tick error: %s", exc)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    await init_db()
    await guardrails.load_from_db()
    from app.email_bridge import load_email_bridge_config

    await load_email_bridge_config()
    queue_db.set_on_pg_notify(handle_pg_queue_notify)
    await queue_db.init()
    async with get_db() as db:
        await ensure_vapid_keys(db)
    start_peer_sync()
    sweeper_task = asyncio.create_task(_background_sweeper_loop(), name="queue-handoff-sweeper")
    try:
        yield
    finally:
        sweeper_task.cancel()
        try:
            await sweeper_task
        except asyncio.CancelledError:
            pass
        await stop_peer_sync()
        await queue_db.close()


app = FastAPI(
    title=settings.app_name,
    version=__version__,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    lifespan=lifespan,
)

_cors_origins = [o.strip() for o in settings.cors_origins.split(",") if o.strip()]
if _cors_origins:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )


@app.middleware("http")
async def security_headers_middleware(request: Request, call_next) -> Response:
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    if request.url.path.startswith(("/api/files/artifact/", "/api/files/upload/")):
        response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    else:
        response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    if request.url.path.startswith("/api/") and request.url.path != "/api/events":
        response.headers.setdefault("Cache-Control", "no-store")
    return response


app.include_router(system.router)
app.include_router(auth.router)
app.include_router(topics.router)
app.include_router(api_keys.router)
app.include_router(messages.router)
app.include_router(rules.router)
app.include_router(push.router)
app.include_router(files.router)
app.include_router(agy.router)
app.include_router(office.router)
app.include_router(delegate.router)
app.include_router(work_orders.router)
app.include_router(automations.router)

static_dir = settings.static_dir
assets_dir = static_dir / "assets"
if assets_dir.is_dir():
    app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")


@app.get("/{full_path:path}", include_in_schema=False)
async def serve_spa(full_path: str) -> Response:
    if full_path == "api" or full_path.startswith("api/"):
        raise HTTPException(status_code=404, detail="API endpoint not found")

    if not static_dir.is_dir():
        return Response(
            content="Frontend bundle is not built yet. Run Vite build or Docker build.",
            media_type="text/plain; charset=utf-8",
            status_code=503,
        )

    if full_path:
        candidate = (static_dir / full_path).resolve()
        try:
            if candidate.is_relative_to(static_dir.resolve()) and candidate.is_file():
                if full_path == "manifest.webmanifest":
                    return FileResponse(
                        candidate,
                        media_type="application/manifest+json",
                        headers={"Cache-Control": "no-cache"},
                    )
                if full_path == "sw.js":
                    return FileResponse(
                        candidate,
                        media_type="application/javascript",
                        headers={
                            "Cache-Control": "no-cache, no-store, must-revalidate",
                            "Service-Worker-Allowed": "/",
                        },
                    )
                return FileResponse(candidate)
        except ValueError:
            pass

    index_file = static_dir / "index.html"
    if index_file.is_file():
        return FileResponse(
            index_file,
            headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
        )

    raise HTTPException(status_code=404, detail="Not found")
