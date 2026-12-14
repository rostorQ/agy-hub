from __future__ import annotations

import mimetypes
import re
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status
from fastapi.responses import FileResponse

from app.config import settings
from app.security import require_auth, require_worker_auth

router = APIRouter(prefix="/api/files", tags=["files"])

MAX_UPLOAD_BYTES = 25 * 1024 * 1024
SAFE_NAME_RE = re.compile(r"[^a-zA-Z0-9가-힣._-]+")
SAFE_EXT_RE = re.compile(r"[^a-z0-9.]")


def _sanitize_filename(raw_name: str, fallback_stem: str = "file") -> str:
    original = Path(raw_name or f"{fallback_stem}.bin").name
    p = Path(original)
    stem = SAFE_NAME_RE.sub("_", p.stem).strip("._") or fallback_stem
    ext = SAFE_EXT_RE.sub("", p.suffix.lower())
    if ext and not ext.startswith("."):
        ext = f".{ext}"
    if len(ext) > 12:
        ext = ""
    return f"{stem[:80]}{ext}"


def _safe_resolve(base_dir: Path, rel_path: str) -> Path:
    base_resolved = base_dir.resolve()
    target = (base_resolved / rel_path).resolve()
    try:
        if not target.is_relative_to(base_resolved):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="허용되지 않은 경로입니다.")
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="허용되지 않은 경로입니다.") from exc
    if not target.is_file():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="파일을 찾을 수 없습니다.")
    return target


@router.post("/upload", status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_auth)])
async def upload_file(file: UploadFile = File(...)) -> dict:
    work_dir = Path(settings.workspace_work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)

    clean_name = _sanitize_filename(file.filename or "upload.bin", "upload")
    stamp = settings.now().strftime("%Y%m%d_%H%M%S")
    final_name = f"{stamp}_{clean_name}"
    dest = work_dir / final_name

    total = 0
    chunks: list[bytes] = []
    while True:
        chunk = await file.read(1024 * 256)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_UPLOAD_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="파일 크기는 최대 25MB까지 업로드할 수 있습니다.",
            )
        chunks.append(chunk)

    dest.write_bytes(b"".join(chunks))
    mime_type = file.content_type or mimetypes.guess_type(final_name)[0] or "application/octet-stream"

    return {
        "name": final_name,
        "saved_path": str(dest),
        "size": total,
        "mime_type": mime_type,
        "url": f"/api/files/upload/{quote(final_name, safe='')}",
    }


@router.get("/artifacts", dependencies=[Depends(require_auth)])
async def list_artifacts(limit: int = 100) -> dict:
    work_dir = Path(settings.workspace_work_dir)
    if not work_dir.is_dir():
        return {"items": []}

    base = work_dir.resolve()
    entries: list[tuple[float, dict]] = []
    for path in base.rglob("*"):
        if not path.is_file():
            continue
        if any(part.startswith(".") for part in path.relative_to(base).parts):
            continue
        try:
            st = path.stat()
        except OSError:
            continue
        rel = path.relative_to(base).as_posix()
        mime_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        entries.append(
            (
                st.st_mtime,
                {
                    "name": path.name,
                    "rel_path": rel,
                    "source": "work",
                    "size": st.st_size,
                    "mime_type": mime_type,
                    "url": f"/api/files/artifact/{quote(rel, safe='/')}",
                    "modified_epoch": int(st.st_mtime),
                },
            )
        )

    entries.sort(key=lambda item: item[0], reverse=True)
    safe_limit = max(1, min(limit, 200))
    return {"items": [item for _, item in entries[:safe_limit]]}


@router.get("/artifact/{rel_path:path}", dependencies=[Depends(require_auth)])
async def serve_artifact(rel_path: str) -> FileResponse:
    base = Path(settings.workspace_work_dir)
    try:
        target = _safe_resolve(base, rel_path)
    except HTTPException as exc:
        if exc.status_code == status.HTTP_404_NOT_FOUND and "/" in rel_path:
            fallback_name = Path(rel_path).name
            if fallback_name:
                target = _safe_resolve(base, fallback_name)
            else:
                raise
        else:
            raise
    return FileResponse(target)


@router.delete("/artifact/{rel_path:path}", dependencies=[Depends(require_auth)])
async def delete_artifact(rel_path: str) -> dict:
    base = Path(settings.workspace_work_dir)
    target = _safe_resolve(base, rel_path)
    try:
        target.unlink()
    except OSError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="파일을 삭제하지 못했습니다.",
        ) from exc
    # Remove now-empty parent folders (but never the work root itself)
    base_resolved = base.resolve()
    parent = target.parent
    while parent != base_resolved and parent.is_relative_to(base_resolved):
        try:
            parent.rmdir()
        except OSError:
            break
        parent = parent.parent
    return {"deleted": True, "rel_path": rel_path}


@router.get("/upload/{rel_path:path}", dependencies=[Depends(require_auth)])
async def serve_upload(rel_path: str) -> FileResponse:
    target = _safe_resolve(Path(settings.workspace_work_dir), rel_path)
    return FileResponse(target)


@router.delete("/upload/{rel_path:path}", dependencies=[Depends(require_auth)])
async def delete_upload(rel_path: str) -> dict:
    return await delete_artifact(rel_path)


# ---- Remote Agy Worker File Sync Endpoints ----

@router.get("/worker/upload/{rel_path:path}", dependencies=[Depends(require_worker_auth)])
async def worker_download_upload(rel_path: str) -> FileResponse:
    target = _safe_resolve(Path(settings.workspace_work_dir), rel_path)
    return FileResponse(target)


@router.post("/worker/artifact", status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_worker_auth)])
async def worker_upload_artifact(
    file: UploadFile = File(...),
    worker_id: str = Form(default="remote"),
) -> dict:
    clean_worker = SAFE_NAME_RE.sub("_", worker_id.strip()).strip("._") or "remote"
    target_dir = Path(settings.workspace_work_dir) / "remote" / clean_worker
    target_dir.mkdir(parents=True, exist_ok=True)

    original = Path(file.filename or "artifact.bin").name
    clean_name = _sanitize_filename(original, "artifact")
    stamp = settings.now().strftime("%Y%m%d_%H%M%S")
    final_name = f"{stamp}_{clean_name}"
    dest = target_dir / final_name

    total = 0
    chunks: list[bytes] = []
    while True:
        chunk = await file.read(1024 * 256)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_UPLOAD_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="아티팩트 크기는 최대 25MB까지 업로드할 수 있습니다.",
            )
        chunks.append(chunk)

    dest.write_bytes(b"".join(chunks))
    rel_path = f"remote/{clean_worker}/{final_name}"
    mime_type = file.content_type or mimetypes.guess_type(final_name)[0] or "application/octet-stream"

    return {
        "name": original,
        "rel_path": rel_path,
        "size": total,
        "mime_type": mime_type,
        "url": f"/api/files/artifact/{quote(rel_path, safe='/')}",
    }
