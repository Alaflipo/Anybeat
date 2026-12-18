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

DEFAULT_BPM = 120
BPM = Annotated[float, Field(ge=1, le=1000)]
STEPS_PER_BEAT = 4
STEPS_PER_WHOLE_NOTE = 4 * STEPS_PER_BEAT
MAX_GENERATED_BARS = 4
MAX_GENERATED_TRACKS = 10
MAX_TIME_SIGNATURE_NUMERATOR = 16
MAX_GENERATED_STEPS = MAX_GENERATED_BARS * MAX_TIME_SIGNATURE_NUMERATOR * STEPS_PER_WHOLE_NOTE


class SongData(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class TimeSignature(SongData):
    numerator: Annotated[int, Field(ge=1, le=MAX_TIME_SIGNATURE_NUMERATOR)]
    denominator: Literal[1, 2, 4, 8, 16]

    @property
    def steps_per_meter_beat(self) -> int:
        return STEPS_PER_WHOLE_NOTE // self.denominator

    @property
    def steps_per_bar(self) -> int:
        return self.numerator * self.steps_per_meter_beat


DEFAULT_TIME_SIGNATURE = TimeSignature(numerator=4, denominator=4)


class NoteData(SongData):
    id: Annotated[str, Field(min_length=1)]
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


class NoteBlock(NoteData):
    start: Annotated[float, Field(ge=0)]
    duration: Annotated[float, Field(gt=0)]


class TrackData(SongData):
    id: Annotated[str, Field(min_length=1)]
    name: str
    instrument: str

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


class Track(TrackData):
    blocks: list[NoteBlock]


class Song(SongData):
    name: str
    bpm: BPM | None = None
    timeSignature: TimeSignature | None = None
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


class TextGenerationRequest(GenerationRequest):
    bpm: BPM | None = None


class SongSummary(BaseModel):
    id: str
    name: str
    updatedAt: str


def choose_generation_bpm(prompt: str, bpm: float | None = None) -> float:
    if bpm is not None:
        return bpm
    explicit = re.search(r"(?<![\w.])([+-]?\d+(?:\.\d+)?)\s*bpm\b", prompt, re.IGNORECASE)
    if explicit and 1 <= (prompt_bpm := float(explicit[1])) <= 1000:
        return prompt_bpm
    pace = re.search(r"\b(slow|fast)\b", prompt, re.IGNORECASE)
    return {"slow": 80, "fast": 150}[pace[1].lower()] if pace else DEFAULT_BPM


def requested_time_signature(prompt: str) -> TimeSignature | None:
    # Let the model resolve prompts that mention more than one meter.
    matches = set(re.findall(r"(?<![\w/])([0-9]{1,2})\s*/\s*([0-9]{1,2})(?![\w/])", prompt))
    if len(matches) != 1:
        return None
    numerator, denominator = matches.pop()
    try:
        return TimeSignature(numerator=int(numerator), denominator=int(denominator))
    except ValidationError:
        return None


class GeneratedNoteBlock(NoteData):
    startStep: Annotated[int, Field(ge=0, lt=MAX_GENERATED_STEPS)]
    durationSteps: Annotated[int, Field(ge=1, le=MAX_GENERATED_STEPS)]


class GeneratedTrack(TrackData):
    blocks: list[GeneratedNoteBlock]


class GeneratedSong(SongData):
    name: str
    bars: Annotated[int, Field(ge=1, le=MAX_GENERATED_BARS)]
    tracks: Annotated[list[GeneratedTrack], Field(min_length=1, max_length=MAX_GENERATED_TRACKS)]

    def to_song(self, bpm: float, time_signature: TimeSignature) -> Song:
        if not any(track.blocks for track in self.tracks):
            raise ValueError("A generated Song must contain notes")

        seconds_per_step = 60 / (bpm * STEPS_PER_BEAT)
        tracks = [
            Track(
                id=track.id, name=track.name, instrument=track.instrument,
                blocks=[
                    NoteBlock(
                        id=block.id, note=block.note, velocity=block.velocity,
                        start=block.startStep * seconds_per_step,
                        duration=block.durationSteps * seconds_per_step,
                    )
                    for block in track.blocks
                ],
            )
            for track in self.tracks
        ]
        return Song(
            name=self.name, bpm=bpm, timeSignature=time_signature, tracks=tracks,
            loopSeconds=self.bars * time_signature.steps_per_bar * seconds_per_step,
        )


class NoteStepTiming(SongData):
    startStep: Annotated[int, Field(ge=0)]
    durationSteps: Annotated[int, Field(ge=1)]


class EditedNoteBlock(NoteData):
    timing: NoteStepTiming | None

    def to_note_block(self, original: NoteBlock | None, seconds_per_step: float) -> NoteBlock:
        if self.timing is None:
            if original is None:
                raise ValueError("New note blocks must specify their grid timing")
            start, duration = original.start, original.duration
        else:
            start = self.timing.startStep * seconds_per_step
            duration = self.timing.durationSteps * seconds_per_step
        return NoteBlock(id=self.id, note=self.note, velocity=self.velocity, start=start, duration=duration)


class EditedTrack(TrackData):
    blocks: list[EditedNoteBlock]


class EditedSong(SongData):
    name: str
    loopSteps: Annotated[int, Field(ge=1)] | None
    tracks: Annotated[list[EditedTrack], Field(min_length=1)]

    def to_song(self, original: Song, seconds_per_step: float) -> Song:
        original_blocks = {
            (track.id, block.id): block
            for track in original.tracks
            for block in track.blocks
        }
        tracks = [
            Track(
                id=track.id, name=track.name, instrument=track.instrument,
                blocks=[
                    block.to_note_block(original_blocks.get((track.id, block.id)), seconds_per_step)
                    for block in track.blocks
                ],
            )
            for track in self.tracks
        ]
        loop_seconds = original.loopSeconds if self.loopSteps is None else self.loopSteps * seconds_per_step
        return Song(
            name=self.name, bpm=original.bpm, timeSignature=original.timeSignature,
            loopSeconds=loop_seconds, tracks=tracks,
        )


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


def timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


MIDI_PITCH_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
MIDI_NOTE_NAMES = [f"{MIDI_PITCH_NAMES[number % 12]}{number // 12 - 1}" for number in range(128)]

# Strict structured output needs all properties required, including nullable velocity.
def strict_object(properties: dict) -> dict:
    return {
        "type": "object",
        "properties": properties,
        "required": list(properties),
        "additionalProperties": False,
    }


def song_schema(loop_size: dict, timing: dict) -> dict:
    block = strict_object({
        "id": {"type": "string"},
        **timing,
        "note": {"type": "string", "enum": MIDI_NOTE_NAMES},
        "velocity": {"type": ["integer", "null"], "minimum": 1, "maximum": 127},
    })
    track = strict_object({
        "id": {"type": "string"},
        "name": {"type": "string"},
        "instrument": {"type": "string"},
        "blocks": {"type": "array", "items": block},
    })
    return strict_object({
        "name": {"type": "string"},
        **loop_size,
        "tracks": {"type": "array", "items": track},
    })


SONG_SCHEMA = song_schema(
    {"loopSeconds": {"type": "number"}},
    {"start": {"type": "number"}, "duration": {"type": "number"}},
)

TIME_SIGNATURE_SCHEMA = TimeSignature.model_json_schema()

GENERATED_SONG_SCHEMA = song_schema(
    {"bars": {"type": "integer", "minimum": 1, "maximum": MAX_GENERATED_BARS}},
    {
        "startStep": {"type": "integer", "minimum": 0, "maximum": MAX_GENERATED_STEPS - 1},
        "durationSteps": {"type": "integer", "minimum": 1, "maximum": MAX_GENERATED_STEPS},
    },
)

EDITED_SONG_SCHEMA = song_schema(
    {"loopSteps": {"type": ["integer", "null"], "minimum": 1}},
    {
        "timing": {"anyOf": [
            strict_object(NoteStepTiming.model_json_schema()["properties"]),
            {"type": "null"},
        ]},
    },
)


SONG_INSTRUCTIONS = (
    "Compose a playable Anybeat Song matching the user's musical idea. "
    "Restrict to model from 4 to 8 seconds in length, with no more than 10 tracks, and at least one track containing note blocks. "
    "Use instruments drum-kit, program:0 through program:127, or drum:35 through drum:81. "
    "The note field is always a MIDI pitch name such as C4 or F#3, including for drum hits; "
    "drum:36 is an instrument identifier, never a note. Give tracks unique IDs and blocks unique IDs "
    "within each track. Starts and durations are seconds; every block must fit in the loop. "
    "Use null velocity when no velocity is needed."
)

TIME_SIGNATURE_INSTRUCTIONS = (
    "Choose one time signature for the Song before composition. "
    "Honor the requested meter when supported. Otherwise infer it from the genre, dance, and rhythmic description. "
    "A waltz normally uses 3/4 with a strong-weak-weak pulse. A four-on-the-floor groove normally uses 4/4. "
    "Use 4/4 when the prompt offers no meaningful guidance about meter. "
    "Return only the numerator and denominator."
)


def meter_grid_instructions(time_signature: TimeSignature) -> str:
    bar_steps = time_signature.steps_per_bar
    beat_starts = ", ".join(str(step) for step in range(0, bar_steps, time_signature.steps_per_meter_beat))
    return (
        f"The time signature is fixed at {time_signature.numerator}/{time_signature.denominator}. "
        "All tracks share the same grid. Each integer step is one sixteenth note. "
        f"A bar takes {bar_steps} steps. The first bar's beats start at steps {beat_starts}; bar 2 starts at {bar_steps}."
    )


def generation_instructions(bpm: float, time_signature: TimeSignature) -> str:
    return (
        f"Compose a playable Anybeat Song based on the user prompt at {bpm:g} quarter notes per minute ({bpm:g} BPM). "
        f"{meter_grid_instructions(time_signature)} "
        f"Use 1 to {MAX_GENERATED_BARS} complete bars and up to {MAX_GENERATED_TRACKS} tracks, with at least one note. "
        "Phrase the music and place rhythmic accents around that repeating bar grid. "
        "For a waltz in 3/4, use a strong first beat followed by two lighter beats. "
        "Set startStep to the note's grid position and durationSteps to its length. "
        "Use durationSteps 4 for a quarter note in any meter. "
        f"Every note must end by bars times {time_signature.steps_per_bar}. "
        "Align the tracks rhythmically while allowing syncopation. "
        "Use instruments drum-kit, program:0 through program:127, or drum:35 through drum:81. "
        "Use MIDI pitch names such as C4 in the note field, including for drum hits. "
        "Give tracks unique IDs and blocks unique IDs within each track. Use null for an unspecified velocity."
    )


SONG_EDIT_INSTRUCTIONS = (
    "Edit the existing Anybeat Song according to the user's requested changes. "
    "Return the complete updated Song. Preserve musical material the user did not ask to change. "
    "Keep the IDs of existing tracks and notes and assign unique IDs to added ones. "
    "Return null for loopSteps to keep the current loop length. "
    "Change loopSteps to a whole number of steps only if the user requests a different loop length. "
    "Return null for an existing note's timing whenever its timing stays the same, including pitch or velocity edits. "
    "For every new note or timing change, return a timing object with integer startStep and durationSteps. "
    "Fit every note within the loop. Use the existing meter's beat and bar positions for the new material. "
    "Use instruments drum-kit, program:0 through program:127, or drum:35 through drum:81. "
    "Use MIDI pitch names such as C4 or F#3 in the note field, including for drum hits. "
    "Use null velocity when no velocity is needed."
)


def save_song(song: Song, path: Path, generation_prompt: str | None = None) -> SavedSong:
    song_id = str(uuid4())
    now = timestamp()
    with connect(path) as connection:
        connection.execute(
            "INSERT INTO songs (id, name, payload, created_at, updated_at, generation_prompt) VALUES (?, ?, ?, ?, ?, ?)",
            (song_id, song.name, song.storage_payload(), now, now, generation_prompt),
        )
    return SavedSong(id=song_id, generationPrompt=generation_prompt, **song.model_dump())
