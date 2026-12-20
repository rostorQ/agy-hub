from __future__ import annotations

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
from app.peer_direct import start_peer_sync, stop_peer_sync
from app.routers import agy, api_keys, auth, bridges, delegate, files, messages, office, ops, push, rules, system, topics
from app.webpush import ensure_vapid_keys

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    await init_db()
    async with get_db() as db:
        await ensure_vapid_keys(db)
    start_peer_sync()
    try:
        yield
    finally:
        await stop_peer_sync()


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
app.include_router(bridges.router)
app.include_router(delegate.router)
app.include_router(ops.router)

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
