import json
import os
import re
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from math import isclose
from pathlib import Path
from typing import Annotated, Iterator, Literal, Self
from uuid import uuid4

import httpx
import ollama
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

router = APIRouter(prefix="/api/songs", tags=["songs"])


class SongData(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class NoteBlock(SongData):
    id: Annotated[str, Field(min_length=1)]
    start: Annotated[float, Field(ge=0)]
    duration: Annotated[float, Field(gt=0)]
    note: str
    velocity: Annotated[int, Field(ge=1, le=127)] | None = None

    @field_validator("note")
    @classmethod
    def valid_note(cls, value: str) -> str:
        match = re.fullmatch(r"([A-G])([#b]?)(-?[0-9]{1,2})", value)
        if match:
            pitch, accidental, octave = match.groups()
            key = 12 * (int(octave) + 1) + {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}[pitch]
            key += {"#": 1, "b": -1, "": 0}[accidental]
            if 0 <= key <= 127:
                return value
        raise ValueError("Expected a note name in the MIDI pitch range")


class Track(SongData):
    id: Annotated[str, Field(min_length=1)]
    name: str
    instrument: str
    blocks: list[NoteBlock]
    volume: Annotated[int, Field(ge=0, le=100)] | None = None

    @field_validator("instrument")
    @classmethod
    def valid_instrument(cls, value: str) -> str:
        if value == "drum-kit":
            return value
        match = re.fullmatch(r"(program|drum):(0|[1-9][0-9]{0,2})", value)
        if match:
            kind, number = match.groups()
            if (kind == "program" and 0 <= int(number) <= 127) or (kind == "drum" and 35 <= int(number) <= 81):
                return value
        raise ValueError("Expected a supported General MIDI instrument")


class Song(SongData):
    name: str
    loopSeconds: Annotated[float, Field(gt=0)]
    tracks: Annotated[list[Track], Field(min_length=1)]

    @model_validator(mode="after")
    def validate_timeline(self) -> Self:
        if len({track.id for track in self.tracks}) != len(self.tracks):
            raise ValueError("Track IDs must be unique within a Song")
        for track in self.tracks:
            if len({block.id for block in track.blocks}) != len(track.blocks):
                raise ValueError("Note block IDs must be unique within a track")
            for block in track.blocks:
                end = block.start + block.duration
                # MIDI imports and timeline edits use floating-point seconds.
                if block.start >= self.loopSeconds or (
                    end > self.loopSeconds and not isclose(end, self.loopSeconds, rel_tol=0, abs_tol=1e-9)
                ):
                    raise ValueError("Note blocks must fit within the Song loop")
        return self

    def storage_payload(self) -> str:
        return self.model_dump_json(exclude={"name", "id", "chat"}, exclude_none=True)


class ChatTurn(SongData):
    description: Annotated[str, Field(min_length=1, max_length=500)]
    reply: str | None = None


class SongChat(SongData):
    memoryName: Annotated[str, Field(min_length=1, max_length=80)]
    provider: Literal["ollama", "openai"]
    turns: list[ChatTurn]


class SongSave(Song):
    chat: SongChat | None = None


class SavedSong(SongSave):
    id: str
    generationPrompt: str | None = None


class GenerationRequest(SongData):
    prompt: Annotated[str, Field(min_length=1, max_length=500)]

    @field_validator("prompt")
    @classmethod
    def nonblank_prompt(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Generation prompt cannot be blank")
        return value


class RevisionRequest(GenerationRequest):
    sourceSong: Song


class SongSummary(BaseModel):
    id: str
    name: str
    updatedAt: str


@contextmanager
def connect(path: Path) -> Iterator[sqlite3.Connection]:
    with closing(sqlite3.connect(path)) as connection, connection:
        connection.row_factory = sqlite3.Row
        yield connection


def database_path() -> Path:
    return Path(os.environ.get("ANYBEAT_DB_PATH", Path(__file__).parent / "data" / "songs.sqlite3"))


def initialize_library(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with connect(path) as connection:
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS songs (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                payload TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                generation_prompt TEXT,
                chat TEXT
            )
            """
        )
        columns = {row["name"] for row in connection.execute("PRAGMA table_info(songs)")}
        if "generation_prompt" not in columns:
            connection.execute("ALTER TABLE songs ADD COLUMN generation_prompt TEXT")
        if "chat" not in columns:
            connection.execute("ALTER TABLE songs ADD COLUMN chat TEXT")


def timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


MIDI_PITCH_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
MIDI_NOTE_NAMES = [f"{MIDI_PITCH_NAMES[number % 12]}{number // 12 - 1}" for number in range(128)]

# OpenAI's strict JSON Schema subset needs a required nullable velocity; Song remains the validation authority.
NOTE_BLOCK_SCHEMA = {
    "type": "object",
    "properties": {
        "id": {"type": "string"},
        "start": {"type": "number"},
        "duration": {"type": "number"},
        "note": {"type": "string", "enum": MIDI_NOTE_NAMES},
        "velocity": {"type": ["integer", "null"], "minimum": 1, "maximum": 127},
    },
    "required": ["id", "start", "duration", "note", "velocity"],
    "additionalProperties": False,
}

SONG_SCHEMA = {
    "type": "object",
    "properties": {
        "name": {"type": "string"},
        "loopSeconds": {"type": "number"},
        "tracks": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "name": {"type": "string"},
                    "instrument": {"type": "string"},
                    "blocks": {"type": "array", "items": NOTE_BLOCK_SCHEMA},
                },
                "required": ["id", "name", "instrument", "blocks"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["name", "loopSeconds", "tracks"],
    "additionalProperties": False,
}

SONG_INSTRUCTIONS = (
    "Compose a playable Anybeat Song matching the user's musical idea. "
    "Restrict to model from 4 to 16 seconds in length, with no more than 10 tracks, and at least one track containing note blocks. "
    "Use instruments drum-kit, program:0 through program:127, or drum:35 through drum:81. "
    "The note field is always a MIDI pitch name such as C4 or F#3, including for drum hits; "
    "drum:36 is an instrument identifier, never a note. Give tracks unique IDs and blocks unique IDs "
    "within each track. Starts and durations are seconds; every block must fit in the loop. "
    "Use null velocity when no velocity is needed."
)


def revision_input(data: RevisionRequest) -> str:
    return (
        "Revise the current Anybeat Song according to the requested change. Return the complete Song. "
        "Preserve the title, track and note IDs, and musical details wherever the change does not require edits.\n\n"
        f"Current Song (JSON):\n{data.sourceSong.model_dump_json(exclude_none=True)}\n\n"
        f"Requested change:\n{data.prompt}"
    )


def preserve_track_volumes(song: Song, source: Song) -> Song:
    volumes = {track.id: track.volume for track in source.tracks}
    for track in song.tracks:
        track.volume = volumes.get(track.id)
    return song


def generate_song(prompt: str) -> Song:
    api_key = os.environ.get("OPENAI_API_KEY")
    if not api_key:
        raise HTTPException(status_code=503, detail="Song generation is not configured")
    model = os.environ.get("OPENAI_SONG_MODEL", "gpt-6.2-sol")
    try:
        response = httpx.post(
            "https://api.openai.com/v1/responses",
            headers={"Authorization": f"Bearer {api_key}"},
            json={
                "model": model,
                "instructions": SONG_INSTRUCTIONS,
                "input": prompt,
                "max_output_tokens": 6000,
                "text": {"format": {"type": "json_schema", "name": "song", "strict": True, "schema": SONG_SCHEMA}},
            },
            timeout=90,
        )
        response.raise_for_status()
        result = response.json()
        if not isinstance(result, dict):
            raise ValueError("Unexpected OpenAI response")
        if result.get("status") != "completed":
            raise ValueError("Response did not complete")
        text = next(
            content["text"]
            for item in result["output"]
            if item["type"] == "message"
            for content in item["content"]
            if content["type"] == "output_text"
        )
        song = Song.model_validate_json(text)
        # if not 4 <= song.loopSeconds <= 16 or len(song.tracks) > 4 or not any(track.blocks for track in song.tracks):
        #     raise ValueError("Generated song exceeds arrangement limits")
        return song
    except (httpx.HTTPError, ValueError, ValidationError, KeyError, StopIteration, TypeError, IndexError):
        raise HTTPException(status_code=502, detail="Song generation failed") from None


def generate_song_with_ollama(prompt: str) -> Song:
    model = os.environ.get("OLLAMA_MODEL", "qwen3.5:2b")
    base_url = os.environ.get("OLLAMA_BASE_URL", "http://localhost:11434")
    client = ollama.Client(host=base_url, timeout=120.0)
    try:
        response = client.chat(
            model=model,
            messages=[
                {"role": "system", "content": SONG_INSTRUCTIONS},
                {"role": "user", "content": prompt},
            ],
            format=SONG_SCHEMA,
            options={"temperature": 0},
            stream=False,
            think=False,
        )
        return Song.model_validate_json(response.message.content)
    except ConnectionError:
        raise HTTPException(
            status_code=503,
            detail="Ollama is unavailable. Check that it is running and reachable from the backend.",
        ) from None
    except ollama.ResponseError as error:
        if error.status_code == 404:
            detail = f"Ollama model '{model}' is unavailable. Pull it with `ollama pull {model}`."
            status_code = 503
        else:
            detail = "Ollama could not generate a Song."
            status_code = 502
        raise HTTPException(status_code=status_code, detail=detail) from None
    except httpx.TimeoutException:
        raise HTTPException(
            status_code=504,
            detail="Ollama generation timed out after 120 seconds. Try again.",
        ) from None
    except (ValidationError, ValueError, TypeError, AttributeError):
        raise HTTPException(
            status_code=502,
            detail="Ollama returned invalid Song data. Try generating again.",
        ) from None
    except httpx.HTTPError:
        raise HTTPException(
            status_code=503,
            detail="Ollama is unavailable. Check that it is running and reachable from the backend.",
        ) from None
    finally:
        client.close()


@router.post("/generate", status_code=201, response_model_exclude_none=True)
def generate_and_save_song(data: GenerationRequest, request: Request) -> SavedSong:
    song = generate_song(data.prompt)
    return save_song(song, request.app.state.song_db_path, data.prompt)


@router.post("/generate/ollama", status_code=201, response_model_exclude_none=True)
def generate_and_save_song_with_ollama(data: GenerationRequest, request: Request) -> SavedSong:
    song = generate_song_with_ollama(data.prompt)
    return save_song(song, request.app.state.song_db_path, data.prompt)


@router.post("/revise", response_model_exclude_none=True)
def revise_song(data: RevisionRequest) -> Song:
    return preserve_track_volumes(generate_song(revision_input(data)), data.sourceSong)


@router.post("/revise/ollama", response_model_exclude_none=True)
def revise_song_with_ollama(data: RevisionRequest) -> Song:
    return preserve_track_volumes(generate_song_with_ollama(revision_input(data)), data.sourceSong)


def save_song(
    song: Song,
    path: Path,
    generation_prompt: str | None = None,
    chat: SongChat | None = None,
) -> SavedSong:
    song_id = str(uuid4())
    now = timestamp()
    with connect(path) as connection:
        connection.execute(
            "INSERT INTO songs (id, name, payload, created_at, updated_at, generation_prompt, chat) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (song_id, song.name, song.storage_payload(), now, now, generation_prompt, chat.model_dump_json() if chat else None),
        )
    return SavedSong(id=song_id, generationPrompt=generation_prompt, chat=chat, **song.model_dump(exclude={"chat"}))


@router.post("", status_code=201, response_model_exclude_none=True)
def create_song(song: SongSave, request: Request) -> SavedSong:
    return save_song(song, request.app.state.song_db_path, chat=song.chat)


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
            "SELECT name, payload, generation_prompt, chat FROM songs WHERE id = ?", (song_id,)
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Song not found")
    chat = SongChat.model_validate_json(row["chat"]) if row["chat"] is not None else None
    return SavedSong(id=song_id, name=row["name"], generationPrompt=row["generation_prompt"], chat=chat, **json.loads(row["payload"]))


@router.delete("/{song_id}", status_code=204)
def delete_song(song_id: str, request: Request) -> None:
    with connect(request.app.state.song_db_path) as connection:
        connection.execute("DELETE FROM songs WHERE id = ?", (song_id,))


@router.put("/{song_id}", response_model_exclude_none=True)
def update_song(song_id: str, song: SongSave, request: Request) -> SavedSong:
    payload = song.storage_payload()
    with connect(request.app.state.song_db_path) as connection:
        row = connection.execute(
            """
            UPDATE songs SET name = ?, payload = ?, updated_at = ?, chat = COALESCE(?, chat)
            WHERE id = ? RETURNING generation_prompt, chat
            """,
            (song.name, payload, timestamp(), song.chat.model_dump_json() if song.chat else None, song_id),
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Song not found")
    chat = SongChat.model_validate_json(row["chat"]) if row["chat"] is not None else None
    return SavedSong(id=song_id, generationPrompt=row["generation_prompt"], chat=chat, **song.model_dump(exclude={"chat"}))
