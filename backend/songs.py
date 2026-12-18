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

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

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


class NoteTrack(SongData):
    id: Annotated[str, Field(min_length=1)]
    name: str
    instrument: str
    blocks: list[NoteBlock]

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


class AudioClip(SongData):
    id: Annotated[str, Field(min_length=1)]
    assetId: Annotated[str, Field(min_length=1)]
    start: Annotated[float, Field(ge=0)]
    duration: Annotated[float, Field(gt=0)]


class AudioTrack(SongData):
    kind: Literal["audio"]
    id: Annotated[str, Field(min_length=1)]
    name: str
    clips: list[AudioClip]


Track = NoteTrack | AudioTrack


class Song(SongData):
    name: str
    loopSeconds: Annotated[float, Field(gt=0)]
    tracks: Annotated[list[Track], Field(min_length=1)]

    @model_validator(mode="after")
    def validate_timeline(self) -> Self:
        if len({track.id for track in self.tracks}) != len(self.tracks):
            raise ValueError("Track IDs must be unique within a Song")
        for track in self.tracks:
            if isinstance(track, AudioTrack):
                if len({clip.id for clip in track.clips}) != len(track.clips):
                    raise ValueError("Audio clip IDs must be unique within a track")
                if any(clip.start >= self.loopSeconds for clip in track.clips):
                    raise ValueError("Audio clips must start within the Song loop")
                continue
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
        return self.model_dump_json(exclude={"name", "id"}, exclude_none=True)


class SavedSong(Song):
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
                generation_prompt TEXT
            )
            """
        )
        columns = {row["name"] for row in connection.execute("PRAGMA table_info(songs)")}
        if "generation_prompt" not in columns:
            connection.execute("ALTER TABLE songs ADD COLUMN generation_prompt TEXT")
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS audio_assets (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                content_type TEXT NOT NULL,
                duration REAL,
                created_at TEXT NOT NULL
            )
            """
        )
        asset_columns = {row["name"] for row in connection.execute("PRAGMA table_info(audio_assets)")}
        if "duration" not in asset_columns:
            connection.execute("ALTER TABLE audio_assets ADD COLUMN duration REAL")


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
    "Restrict to model from 4 to 8 seconds in length, with no more than 10 tracks, and at least one track containing note blocks. "
    "Use instruments drum-kit, program:0 through program:127, or drum:35 through drum:81. "
    "The note field is always a MIDI pitch name such as C4 or F#3, including for drum hits; "
    "drum:36 is an instrument identifier, never a note. Give tracks unique IDs and blocks unique IDs "
    "within each track. Starts and durations are seconds; every block must fit in the loop. "
    "Use null velocity when no velocity is needed."
)

SONG_EDIT_INSTRUCTIONS = (
    "Edit the existing Anybeat Song according to the user's requested changes. "
    "Preserve musical material the user did not ask to change when possible. "
    "Return the complete updated Song, not a description of the changes. "
    "Restrict the Song to 4 to 16 seconds in length, with no more than 10 tracks, "
    "and at least one track containing note blocks. "
    "Use instruments drum-kit, program:0 through program:127, or drum:35 through drum:81. "
    "The note field is always a MIDI pitch name such as C4 or F#3, including for drum hits; "
    "drum:36 is an instrument identifier, never a note. Starts and durations are seconds; "
    "Give tracks unique IDs and blocks unique IDs within each track. Starts and durations are seconds; "
    "every block must fit in the loop. Use null velocity when no velocity is needed."
)


def save_song(song: Song, path: Path, generation_prompt: str | None = None) -> SavedSong:
    song_id = str(uuid4())
    now = timestamp()
    with connect(path) as connection:
        validate_audio_assets(song, connection)
        connection.execute(
            "INSERT INTO songs (id, name, payload, created_at, updated_at, generation_prompt) VALUES (?, ?, ?, ?, ?, ?)",
            (song_id, song.name, song.storage_payload(), now, now, generation_prompt),
        )
    return SavedSong(id=song_id, generationPrompt=generation_prompt, **song.model_dump())


def validate_audio_assets(song: Song, connection: sqlite3.Connection) -> None:
    asset_ids = {clip.assetId for track in song.tracks if isinstance(track, AudioTrack) for clip in track.clips}
    for asset_id in asset_ids:
        row = connection.execute("SELECT 1 FROM audio_assets WHERE id = ?", (asset_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=422, detail=f"Audio asset {asset_id} does not exist")
