from io import BytesIO
from math import isfinite
from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from mutagen import File as read_audio
from mutagen import MutagenError
from mutagen.mp3 import MP3
from mutagen.oggopus import OggOpus
from mutagen.oggvorbis import OggVorbis
from mutagen.wave import WAVE
from pydantic import BaseModel

from songs import connect, timestamp

router = APIRouter(prefix="/api/audio", tags=["audio"])
MAX_AUDIO_BYTES = 25 * 1024 * 1024
FORMATS = {".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg"}


class AudioAsset(BaseModel):
    id: str
    name: str
    contentType: str
    duration: float | None = None


def audio_directory(request: Request) -> Path:
    return request.app.state.song_db_path.parent / "audio"


def audio_duration(data: bytes, content_type: str) -> float | None:
    formats = {"audio/mpeg": (MP3,), "audio/wav": (WAVE,), "audio/ogg": (OggVorbis, OggOpus)}
    try:
        audio = read_audio(BytesIO(data))
        if not isinstance(audio, formats[content_type]):
            return None
        duration = float(audio.info.length)
        return duration if isfinite(duration) and duration > 0 else None
    except (MutagenError, ValueError, TypeError, OSError, AttributeError):
        return None


@router.post("", status_code=201)
def upload_audio(request: Request, file: UploadFile = File(...)) -> AudioAsset:
    data = file.file.read(MAX_AUDIO_BYTES + 1)
    if len(data) > MAX_AUDIO_BYTES:
        raise HTTPException(status_code=413, detail="Audio must be 25 MB or smaller")
    name = (file.filename or "").replace("\\", "/").split("/")[-1]
    content_type = FORMATS.get(Path(name).suffix.lower())
    if not name or content_type is None:
        raise HTTPException(status_code=415, detail="Upload a valid MP3, WAV, or Ogg audio file")
    duration = audio_duration(data, content_type)
    if duration is None:
        raise HTTPException(status_code=415, detail="Upload a valid MP3, WAV, or Ogg audio file")

    asset = AudioAsset(id=str(uuid4()), name=name[:255], contentType=content_type, duration=duration)
    directory = audio_directory(request)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / asset.id
    path.write_bytes(data)
    try:
        with connect(request.app.state.song_db_path) as connection:
            connection.execute(
                "INSERT INTO audio_assets (id, name, content_type, duration, created_at) VALUES (?, ?, ?, ?, ?)",
                (asset.id, asset.name, asset.contentType, asset.duration, timestamp()),
            )
    except Exception:
        path.unlink(missing_ok=True)
        raise
    return asset


@router.get("")
def list_audio(request: Request) -> list[AudioAsset]:
    with connect(request.app.state.song_db_path) as connection:
        rows = connection.execute(
            "SELECT id, name, content_type, duration FROM audio_assets ORDER BY created_at DESC, rowid DESC"
        ).fetchall()
    return [AudioAsset(id=row["id"], name=row["name"], contentType=row["content_type"], duration=row["duration"]) for row in rows]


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
