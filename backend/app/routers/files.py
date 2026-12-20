from __future__ import annotations

import mimetypes
import re
import shutil
from pathlib import Path
from urllib.parse import quote, unquote

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile, status
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from app.config import settings
from app.db import get_db
from app.security import (
    FILE_TOKEN_MAX_AGE_SECONDS,
    create_file_token,
    get_effective_session_secret,
    get_pin_hash,
    is_file_request_authorized,
    require_auth,
    require_worker_auth,
)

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


class SignFileRequest(BaseModel):
    url: str


async def _require_file_access(request: Request, rel_path: str) -> None:
    async with get_db() as db:
        authorized = await is_file_request_authorized(request, db, rel_path)
    if not authorized:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="인증이 필요합니다. PIN을 입력해 주세요.",
        )


@router.post("/sign", dependencies=[Depends(require_auth)])
async def sign_file_url(payload: SignFileRequest) -> dict:
    clean_url = payload.url.strip().split("#", 1)[0].split("?", 1)[0]
    rel_path: str | None = None
    for prefix in ("/api/files/artifact/", "/api/files/upload/"):
        if clean_url.startswith(prefix):
            rel_path = unquote(clean_url[len(prefix):]).lstrip("/")
            break

    if not rel_path:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="서명할 수 없는 파일 경로입니다.",
        )

    async with get_db() as db:
        pin_hash = await get_pin_hash(db)
        if not pin_hash:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="인증이 필요합니다. PIN을 입력해 주세요.",
            )
        secret = await get_effective_session_secret(db)

    token = create_file_token(secret, pin_hash, rel_path)
    return {
        "url": f"{clean_url}?ft={quote(token, safe='')}",
        "expires_in": FILE_TOKEN_MAX_AGE_SECONDS,
    }


_ACTIVE_XSS_EXTENSIONS = {".html", ".htm", ".xhtml", ".svg", ".xml", ".js", ".mjs", ".cjs", ".swf"}


def _safe_file_response(target: Path) -> FileResponse:
    """Serve files safely: force download + CSP sandbox on active/scriptable extensions to prevent Stored XSS."""
    headers: dict[str, str] = {"X-Content-Type-Options": "nosniff"}
    if target.suffix.lower() in _ACTIVE_XSS_EXTENSIONS:
        headers["Content-Security-Policy"] = "sandbox"
        return FileResponse(target, filename=target.name, headers=headers)
    return FileResponse(target, headers=headers)


@router.get("/artifact/{rel_path:path}")
async def serve_artifact(rel_path: str, request: Request) -> FileResponse:
    await _require_file_access(request, rel_path)
    base = Path(settings.workspace_work_dir)
    target = _safe_resolve(base, rel_path)
    return _safe_file_response(target)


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


@router.get("/upload/{rel_path:path}")
async def serve_upload(rel_path: str, request: Request) -> FileResponse:
    await _require_file_access(request, rel_path)
    target = _safe_resolve(Path(settings.workspace_work_dir), rel_path)
    return _safe_file_response(target)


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


# ---- Native Workspace File Browser (/api/files/ws/*) ----

MAX_EDIT_TEXT_BYTES = 1024 * 1024  # 1MB


def _workspace_root() -> Path:
    root = Path(settings.workspace_root_dir)
    if not root.exists():
        # Fall back to workspace_work_dir if /workspace is not mounted (e.g. local dev)
        root = Path(settings.workspace_work_dir)
    root.mkdir(parents=True, exist_ok=True)
    return root.resolve()


def _resolve_ws_path(rel_path: str, *, allow_root: bool = True, must_exist: bool = True) -> tuple[Path, Path]:
    base = _workspace_root()
    clean = (rel_path or "").strip().lstrip("/\\")
    target = (base / clean).resolve() if clean else base
    try:
        if not target.is_relative_to(base):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="허용되지 않은 경로입니다.")
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="허용되지 않은 경로입니다.") from exc
    if not allow_root and target == base:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="루트 디렉터리는 변경하거나 삭제할 수 없습니다.")
    if must_exist and not target.exists():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="파일 또는 폴더를 찾을 수 없습니다.")
    return base, target


class WsWriteRequest(BaseModel):
    path: str = Field(..., min_length=1, max_length=500)
    content: str = Field(default="", max_length=2_000_000)


class WsMkdirRequest(BaseModel):
    path: str = Field(..., min_length=1, max_length=500)


class WsRenameRequest(BaseModel):
    old_path: str = Field(..., min_length=1, max_length=500)
    new_path: str = Field(..., min_length=1, max_length=500)


@router.get("/ws/list", dependencies=[Depends(require_auth)])
async def ws_list_dir(path: str = Query(default="")) -> dict:
    base, target = _resolve_ws_path(path, allow_root=True, must_exist=True)
    if not target.is_dir():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="디렉터리가 아닙니다.")

    items: list[dict] = []
    try:
        entries = list(target.iterdir())
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"폴더를 읽지 못했습니다: {exc}") from exc

    for entry in entries:
        try:
            st = entry.stat()
            is_dir = entry.is_dir()
        except OSError:
            continue
        rel = entry.relative_to(base).as_posix()
        mime_type = "inode/directory" if is_dir else (mimetypes.guess_type(entry.name)[0] or "application/octet-stream")
        items.append(
            {
                "name": entry.name,
                "path": rel,
                "is_dir": is_dir,
                "size": 0 if is_dir else st.st_size,
                "mime_type": mime_type,
                "modified_epoch": int(st.st_mtime),
            }
        )

    items.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))
    rel_cur = "" if target == base else target.relative_to(base).as_posix()
    return {
        "root": str(base),
        "path": rel_cur,
        "items": items,
    }


@router.get("/ws/read", dependencies=[Depends(require_auth)])
async def ws_read_file(path: str = Query(..., min_length=1)) -> dict:
    base, target = _resolve_ws_path(path, allow_root=False, must_exist=True)
    if not target.is_file():
        raise HTTPException(status_code=400, detail="파일이 아닙니다.")
    size = target.stat().st_size
    if size > MAX_EDIT_TEXT_BYTES:
        raise HTTPException(status_code=413, detail="1MB 이하 텍스트 파일만 편집기로 열 수 있습니다.")
    raw = target.read_bytes()
    if b"\x00" in raw[:4096]:
        raise HTTPException(status_code=415, detail="바이너리 파일은 텍스트 편집기로 열 수 없습니다.")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        text = raw.decode("utf-8", errors="replace")
    return {
        "path": target.relative_to(base).as_posix(),
        "name": target.name,
        "size": size,
        "content": text,
    }


@router.put("/ws/write", dependencies=[Depends(require_auth)])
async def ws_write_file(payload: WsWriteRequest) -> dict:
    base, target = _resolve_ws_path(payload.path, allow_root=False, must_exist=False)
    if target.exists() and target.is_dir():
        raise HTTPException(status_code=400, detail="디렉터리에는 쓸 수 없습니다.")
    encoded = payload.content.encode("utf-8")
    if len(encoded) > MAX_EDIT_TEXT_BYTES:
        raise HTTPException(status_code=413, detail="최대 1MB까지 저장할 수 있습니다.")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(encoded)
    return {
        "ok": True,
        "path": target.relative_to(base).as_posix(),
        "size": len(encoded),
    }


@router.post("/ws/mkdir", status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_auth)])
async def ws_mkdir(payload: WsMkdirRequest) -> dict:
    base, target = _resolve_ws_path(payload.path, allow_root=False, must_exist=False)
    if target.exists():
        raise HTTPException(status_code=409, detail="이미 같은 이름의 파일 또는 폴더가 존재합니다.")
    target.mkdir(parents=True, exist_ok=False)
    return {"ok": True, "path": target.relative_to(base).as_posix()}


@router.post("/ws/rename", dependencies=[Depends(require_auth)])
async def ws_rename(payload: WsRenameRequest) -> dict:
    base, src = _resolve_ws_path(payload.old_path, allow_root=False, must_exist=True)
    _, dst = _resolve_ws_path(payload.new_path, allow_root=False, must_exist=False)
    if dst.exists():
        raise HTTPException(status_code=409, detail="대상 이름이 이미 존재합니다.")
    dst.parent.mkdir(parents=True, exist_ok=True)
    src.rename(dst)
    return {"ok": True, "old_path": src.relative_to(base).as_posix(), "new_path": dst.relative_to(base).as_posix()}


@router.post("/ws/upload", status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_auth)])
async def ws_upload_file(
    file: UploadFile = File(...),
    dir: str = Form(default=""),
) -> dict:
    base, target_dir = _resolve_ws_path(dir, allow_root=True, must_exist=True)
    if not target_dir.is_dir():
        raise HTTPException(status_code=400, detail="업로드 대상이 폴더가 아닙니다.")
    clean_name = Path(file.filename or "upload.bin").name.strip() or "upload.bin"
    dest = (target_dir / clean_name).resolve()
    if not dest.is_relative_to(base):
        raise HTTPException(status_code=403, detail="허용되지 않은 파일명입니다.")

    total = 0
    chunks: list[bytes] = []
    while True:
        chunk = await file.read(1024 * 256)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="파일 크기는 최대 25MB까지 업로드할 수 있습니다.")
        chunks.append(chunk)
    dest.write_bytes(b"".join(chunks))
    return {"ok": True, "name": clean_name, "path": dest.relative_to(base).as_posix(), "size": total}


@router.delete("/ws/item", dependencies=[Depends(require_auth)])
async def ws_delete_item(path: str = Query(..., min_length=1)) -> dict:
    base, target = _resolve_ws_path(path, allow_root=False, must_exist=True)
    try:
        if target.is_dir():
            shutil.rmtree(target)
        else:
            target.unlink()
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"삭제 실패: {exc}") from exc
    return {"deleted": True, "path": target.relative_to(base).as_posix()}


@router.get("/ws/download", dependencies=[Depends(require_auth)])
async def ws_download_file(path: str = Query(..., min_length=1)) -> FileResponse:
    _, target = _resolve_ws_path(path, allow_root=False, must_exist=True)
    if not target.is_file():
        raise HTTPException(status_code=400, detail="파일이 아닙니다.")
    return FileResponse(target, filename=target.name)
