"""Turn an overview Mix arrangement into a new saved Song."""

import json
import os
from pathlib import Path
from typing import Annotated, Literal
from uuid import uuid4

import httpx
from fastapi import HTTPException
from pydantic import Field, ValidationError, model_validator

from songs import AudioClip, AudioTrack, SONG_SCHEMA, Song, SongData, connect


class MixPlacement(SongData):
    kind: Literal["song", "audio"]
    sourceId: Annotated[str, Field(min_length=1)]
    start: Annotated[float, Field(ge=0, le=60)]


class MixGenerationRequest(SongData):
    placements: Annotated[list[MixPlacement], Field(min_length=2, max_length=8)]

    @model_validator(mode="after")
    def needs_multiple_songs(self):
        if sum(placement.kind == "song" for placement in self.placements) < 2:
            raise ValueError("Place at least two saved Songs on the Mix to combine them")
        return self


def load_sources(data: MixGenerationRequest, path: Path):
    sources = []
    with connect(path) as connection:
        for placement in data.placements:
            if placement.kind == "song":
                row = connection.execute(
                    "SELECT name, payload FROM songs WHERE id = ?", (placement.sourceId,)
                ).fetchone()
                if row is None:
                    raise HTTPException(status_code=404, detail="A source Song no longer exists")
                song = Song.model_validate({"name": row["name"], **json.loads(row["payload"])})
                sources.append((placement, song))
            else:
                row = connection.execute(
                    "SELECT name, duration FROM audio_assets WHERE id = ?", (placement.sourceId,)
                ).fetchone()
                if row is None or row["duration"] is None:
                    raise HTTPException(status_code=404, detail="An Audio asset no longer exists")
                sources.append((placement, {"name": row["name"], "duration": row["duration"]}))
    duration = max(
        placement.start + (source.loopSeconds if isinstance(source, Song) else source["duration"])
        for placement, source in sources
    )
    if duration > 60:
        raise HTTPException(status_code=422, detail="The Mix must be 60 seconds or shorter to generate a Song")
    note_count = sum(
        len(track.blocks)
        for _, source in sources if isinstance(source, Song)
        for track in source.tracks if not isinstance(track, AudioTrack)
    )
    if note_count > 320:
        raise HTTPException(status_code=422, detail="The Mix has too many note blocks to generate a Song")
    return sources, duration


def source_description(sources):
    result = []
    for index, (placement, source) in enumerate(sources):
        if isinstance(source, Song):
            result.append({
                "kind": "song", "sourceLabel": f"source-{index}", "name": source.name, "start": placement.start,
                "duration": source.loopSeconds,
                "noteTracks": [{
                    "name": track.name, "instrument": track.instrument,
                    "blocks": [{"start": block.start, "duration": block.duration,
                                "note": block.note, "velocity": block.velocity} for block in track.blocks],
                } for track in source.tracks if not isinstance(track, AudioTrack)],
                "audioTracks": [{"name": track.name, "clips": [
                    {"start": clip.start, "duration": clip.duration} for clip in track.clips
                ]}
                                for track in source.tracks if isinstance(track, AudioTrack)],
            })
        else:
            result.append({"kind": "audio", "sourceLabel": f"source-{index}",
                           "name": source["name"], "start": placement.start,
                           "duration": source["duration"]})
    return result


def entrances_match_sources(composed: Song, sources) -> bool:
    for index, (placement, source) in enumerate(sources):
        if not isinstance(source, Song):
            continue
        source_notes = [block for track in source.tracks if not isinstance(track, AudioTrack)
                        for block in track.blocks]
        if not source_notes:
            continue
        prefix = f"source-{index}-"
        tracks = [track for track in composed.tracks if not isinstance(track, AudioTrack)
                  and track.id.startswith(prefix)]
        notes = [block for track in tracks for block in track.blocks]
        if not notes or any(block.start < placement.start - 0.01 for block in notes):
            return False
        expected_first = placement.start + min(block.start for block in source_notes)
        if min(block.start for block in notes) > expected_first + 1:
            return False
    return True


def preserved_audio_tracks(sources):
    tracks = []
    for placement, source in sources:
        if isinstance(source, Song):
            for track in source.tracks:
                if not isinstance(track, AudioTrack):
                    continue
                clips = [AudioClip(id=str(uuid4()), assetId=clip.assetId,
                                   start=placement.start + clip.start,
                                   duration=min(clip.duration, source.loopSeconds - clip.start))
                         for clip in track.clips]
                if clips:
                    tracks.append(AudioTrack(kind="audio", id=str(uuid4()),
                                             name=f"{source.name} · {track.name}", clips=clips))
        else:
            tracks.append(AudioTrack(kind="audio", id=str(uuid4()), name=source["name"], clips=[
                AudioClip(id=str(uuid4()), assetId=placement.sourceId,
                          start=placement.start, duration=source["duration"])
            ]))
    return tracks


def generate_mix_song(data: MixGenerationRequest, path: Path) -> Song:
    sources, duration = load_sources(data, path)
    api_key = os.environ.get("OPENAI_API_KEY")
    if not api_key:
        raise HTTPException(status_code=503, detail="Song generation is not configured")
    instructions = (
        "Create one coherent Anybeat Song from the provided timeline arrangement. "
        "The start of each source is its intended entrance in the new Song. Keep recognizable melodies, "
        "rhythms, instruments and motifs from the source Songs wherever possible; infer their BPM "
        "and harmonic centers from the note timing and pitches, then adjust timing, key, accompaniment, "
        "and density only where needed for a musical result. "
        "Every source Song containing notes must have at least one output note track with an ID starting "
        "with its sourceLabel followed by a hyphen, such as source-0-piano. These source tracks must "
        "begin at or after their given entrance, close to the source Song's first note. "
        "Treat audio tracks and standalone Audio assets as fixed recordings already placed at their "
        "given times; they will be copied into the result by the server, so output note tracks only. "
        f"The exact loopSeconds must be {duration}. Use no more than 8 note tracks and 320 note blocks. "
        "Use instruments drum-kit, program:0 through program:127, or drum:35 through drum:81. "
        "Use MIDI pitch names such as C4 in note fields, including drum hits. Give every track and "
        "block a unique ID. Starts and durations are seconds, and all blocks must fit within loopSeconds. "
        "Use null velocity when no velocity is needed. Return the complete Song JSON."
    )
    try:
        response = httpx.post(
            "https://api.openai.com/v1/responses",
            headers={"Authorization": f"Bearer {api_key}"},
            json={
                "model": os.environ.get("OPENAI_SONG_MODEL", "gpt-6.2-sol"),
                "instructions": instructions,
                "input": json.dumps({"mixSeconds": duration, "placements": source_description(sources)}),
                "max_output_tokens": 12000,
                "text": {"format": {"type": "json_schema", "name": "combined_song",
                                    "strict": True, "schema": SONG_SCHEMA}},
            },
            timeout=120,
        )
        response.raise_for_status()
        result = response.json()
        if not isinstance(result, dict) or result.get("status") != "completed":
            raise ValueError("OpenAI did not complete the arrangement")
        content = next(
            part["text"] for item in result["output"] if item["type"] == "message"
            for part in item["content"] if part["type"] == "output_text"
        )
        composed = Song.model_validate_json(content)
        if abs(composed.loopSeconds - duration) > 0.1 or len(composed.tracks) > 8 or sum(
            len(track.blocks) for track in composed.tracks if not isinstance(track, AudioTrack)
        ) > 320 or not entrances_match_sources(composed, sources) or not any(
            track.blocks for track in composed.tracks if not isinstance(track, AudioTrack)
        ) or any(isinstance(track, AudioTrack) for track in composed.tracks):
            raise ValueError("OpenAI returned an unusable arrangement")
        return Song(name=composed.name, loopSeconds=duration,
                    tracks=[*composed.tracks, *preserved_audio_tracks(sources)])
    except (httpx.HTTPError, ValueError, ValidationError, KeyError, StopIteration, TypeError, IndexError):
        raise HTTPException(status_code=502, detail="Could not combine the Mix into a Song") from None
