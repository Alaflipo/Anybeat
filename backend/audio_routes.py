from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from songs import connect, timestamp

router = APIRouter(prefix="/api/audio", tags=["audio"])
MAX_AUDIO_BYTES = 25 * 1024 * 1024
FORMATS = {".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg"}


class AudioAsset(BaseModel):
    id: str
    name: str
    contentType: str


def audio_directory(request: Request) -> Path:
    return request.app.state.song_db_path.parent / "audio"


def detected_content_type(data: bytes) -> str | None:
    if data.startswith(b"RIFF") and data[8:12] == b"WAVE":
        return "audio/wav"
    if data.startswith(b"OggS"):
        return "audio/ogg"
    if data.startswith(b"ID3") or (len(data) > 1 and data[0] == 0xFF and data[1] & 0xE0 == 0xE0):
        return "audio/mpeg"
    return None


@router.post("", status_code=201)
def upload_audio(request: Request, file: UploadFile = File(...)) -> AudioAsset:
    data = file.file.read(MAX_AUDIO_BYTES + 1)
    if len(data) > MAX_AUDIO_BYTES:
        raise HTTPException(status_code=413, detail="Audio must be 25 MB or smaller")
    name = (file.filename or "").replace("\\", "/").split("/")[-1]
    content_type = FORMATS.get(Path(name).suffix.lower())
    if not name or content_type is None or detected_content_type(data) != content_type:
        raise HTTPException(status_code=415, detail="Upload a valid MP3, WAV, or Ogg audio file")

    asset = AudioAsset(id=str(uuid4()), name=name[:255], contentType=content_type)
    directory = audio_directory(request)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / asset.id
    path.write_bytes(data)
    try:
        with connect(request.app.state.song_db_path) as connection:
            connection.execute(
                "INSERT INTO audio_assets (id, name, content_type, created_at) VALUES (?, ?, ?, ?)",
                (asset.id, asset.name, asset.contentType, timestamp()),
            )
    except Exception:
        path.unlink(missing_ok=True)
        raise
    return asset


@router.get("")
def list_audio(request: Request) -> list[AudioAsset]:
    with connect(request.app.state.song_db_path) as connection:
        rows = connection.execute(
            "SELECT id, name, content_type FROM audio_assets ORDER BY created_at DESC, rowid DESC"
        ).fetchall()
    return [AudioAsset(id=row["id"], name=row["name"], contentType=row["content_type"]) for row in rows]


@router.get("/{asset_id}")
def get_audio(asset_id: str, request: Request) -> FileResponse:
    with connect(request.app.state.song_db_path) as connection:
        row = connection.execute(
            "SELECT content_type FROM audio_assets WHERE id = ?", (asset_id,)
        ).fetchone()
    path = audio_directory(request) / asset_id
    if row is None or not path.is_file():
        raise HTTPException(status_code=404, detail="Audio asset not found")
    return FileResponse(path, media_type=row["content_type"])
