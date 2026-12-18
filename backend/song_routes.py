import json

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from pydantic import BaseModel

from audio_routes import audio_directory, audio_duration
from audio_song_generation import generate_audio_song
from ollama_song_generation import generate_song_with_ollama
from mix_song_generation import MixGenerationRequest, generate_mix_song
from openai_song_generation import edit_song, generate_song, interpret_image
from songs import (
    GenerationRequest,
    SavedSong,
    Song,
    SongSummary,
    connect,
    save_song,
    timestamp,
    validate_audio_assets,
)

router = APIRouter(prefix="/api/songs", tags=["songs"])
MAX_IMAGE_BYTES = 10 * 1024 * 1024


class ImageSongResponse(BaseModel):
    description: str
    feeling: str
    musicPrompt: str
    song: SavedSong


class AudioSongRequest(BaseModel):
    assetId: str


def image_mime_type(image: bytes) -> str | None:
    if image.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if image.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if image.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(image) >= 12 and image[:4] == b"RIFF" and image[8:12] == b"WEBP":
        return "image/webp"
    return None


@router.post("/generate/from-image", status_code=201, response_model_exclude_none=True)
def generate_song_from_image(request: Request, image: UploadFile = File(...)) -> ImageSongResponse:
    image_bytes = image.file.read(MAX_IMAGE_BYTES + 1)
    if len(image_bytes) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Image must be 10 MB or smaller")
    mime_type = image_mime_type(image_bytes)
    if mime_type is None:
        raise HTTPException(status_code=415, detail="Upload a JPEG, PNG, GIF, or WebP image")

    interpretation = interpret_image(image_bytes, mime_type)
    prompt = (
        f"Image meaning: {interpretation['description']} "
    )
    prompt = prompt[:500]
    song = generate_song(prompt)
    saved = save_song(song, request.app.state.song_db_path, prompt)
    return ImageSongResponse(**interpretation, song=saved)


@router.post("/generate", status_code=201, response_model_exclude_none=True)
def generate_and_save_song(data: GenerationRequest, request: Request) -> SavedSong:
    song = generate_song(data.prompt)
    return save_song(song, request.app.state.song_db_path, data.prompt)


@router.post("/generate/ollama", status_code=201, response_model_exclude_none=True)
def generate_and_save_song_with_ollama(data: GenerationRequest, request: Request) -> SavedSong:
    song = generate_song_with_ollama(data.prompt)
    return save_song(song, request.app.state.song_db_path, data.prompt)


@router.post("/generate/from-mix", status_code=201, response_model_exclude_none=True)
def generate_and_save_from_mix(data: MixGenerationRequest, request: Request) -> SavedSong:
    song = generate_mix_song(data, request.app.state.song_db_path)
    return save_song(song, request.app.state.song_db_path)


@router.post("/generate/from-audio", status_code=201, response_model_exclude_none=True)
def generate_and_save_from_audio(data: AudioSongRequest, request: Request) -> SavedSong:
    db_path = request.app.state.song_db_path
    with connect(db_path) as connection:
        asset = connection.execute(
            "SELECT content_type, duration FROM audio_assets WHERE id = ?", (data.assetId,)
        ).fetchone()
    if asset is None:
        raise HTTPException(status_code=404, detail="Audio asset not found")
    source = audio_directory(request) / data.assetId
    try:
        audio = source.read_bytes()
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Audio asset not found") from None
    content_type = asset["content_type"]
    duration = asset["duration"] or audio_duration(audio, content_type)
    if duration is None:
        raise HTTPException(status_code=422, detail="Could not read the Audio asset duration")
    song = generate_audio_song(source, audio, content_type, duration)
    return save_song(song, db_path)


@router.post("/{song_id}/edit", response_model_exclude_none=True)
def edit_and_save_song(song_id: str, data: GenerationRequest, request: Request) -> SavedSong:
    existing_song = load_song(song_id, request)
    edited_song = edit_song(data.prompt, existing_song)
    return update_song(song_id, edited_song, request)


@router.post("", status_code=201, response_model_exclude_none=True)
def create_song(song: Song, request: Request) -> SavedSong:
    return save_song(song, request.app.state.song_db_path)


@router.get("")
def list_songs(request: Request) -> list[SongSummary]:
    with connect(request.app.state.song_db_path) as connection:
        rows = connection.execute(
            "SELECT id, name, updated_at FROM songs ORDER BY updated_at DESC, rowid DESC"
        ).fetchall()
    return [SongSummary(id=row["id"], name=row["name"], updatedAt=row["updated_at"]) for row in rows]


@router.get("/{song_id}", response_model_exclude_none=True)
def load_song(song_id: str, request: Request) -> SavedSong:
    with connect(request.app.state.song_db_path) as connection:
        row = connection.execute(
            "SELECT name, payload, generation_prompt FROM songs WHERE id = ?", (song_id,)
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Song not found")
    return SavedSong(id=song_id, name=row["name"], generationPrompt=row["generation_prompt"], **json.loads(row["payload"]))


@router.put("/{song_id}", response_model_exclude_none=True)
def update_song(song_id: str, song: Song, request: Request) -> SavedSong:
    payload = song.storage_payload()
    with connect(request.app.state.song_db_path) as connection:
        validate_audio_assets(song, connection)
        result = connection.execute(
            "UPDATE songs SET name = ?, payload = ?, updated_at = ? WHERE id = ?",
            (song.name, payload, timestamp(), song_id),
        )
        if result.rowcount == 0:
            raise HTTPException(status_code=404, detail="Song not found")
        row = connection.execute("SELECT generation_prompt FROM songs WHERE id = ?", (song_id,)).fetchone()
    return SavedSong(id=song_id, generationPrompt=row["generation_prompt"], **song.model_dump())
