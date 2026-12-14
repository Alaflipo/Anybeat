import json
import os
import base64

import httpx
from fastapi import HTTPException
from pydantic import ValidationError

from songs import SONG_EDIT_INSTRUCTIONS, SONG_INSTRUCTIONS, SONG_SCHEMA, AudioTrack, Song


IMAGE_INTERPRETATION_SCHEMA = {
    "type": "object",
    "properties": {
        "description": {"type": "string"},
        "feeling": {"type": "string"},
        "musicPrompt": {"type": "string"},
    },
    "required": ["description", "feeling", "musicPrompt"],
    "additionalProperties": False,
}


def interpret_image(image: bytes, mime_type: str) -> dict[str, str]:
    api_key = os.environ.get("OPENAI_API_KEY")
    if not api_key:
        raise HTTPException(status_code=503, detail="Image interpretation is not configured")
    model = os.environ.get("OPENAI_VISION_MODEL")
    image_data = base64.b64encode(image).decode("ascii")
    try:
        response = httpx.post(
            "https://api.openai.com/v1/responses",
            headers={"Authorization": f"Bearer {api_key}"},
            json={
                "model": model,
                "instructions": (
                    "Interpret the uploaded image for a music composition. Describe only visible details and reasonable visual meaning. "
                    "Describe the emotional impression the image conveys. "
                    "Write musicPrompt as a concise, vivid instruction for composing a short song that reflects the image's scene and feeling."
                ),
                "input": [{
                    "role": "user",
                    "content": [
                        {"type": "input_text", "text": "Describe what this image communicates and how it feels."},
                        {"type": "input_image", "image_url": f"data:{mime_type};base64,{image_data}", "detail": "auto"},
                    ],
                }],
                "max_output_tokens": 1200,
                "text": {
                    "format": {
                        "type": "json_schema",
                        "name": "image_interpretation",
                        "strict": True,
                        "schema": IMAGE_INTERPRETATION_SCHEMA,
                    }
                },
            },
            timeout=60,
        )
        response.raise_for_status()
        result = response.json()
        if not isinstance(result, dict) or result.get("status") != "completed":
            raise ValueError("Image interpretation did not complete")
        text = next(
            content["text"]
            for item in result["output"]
            if item["type"] == "message"
            for content in item["content"]
            if content["type"] == "output_text"
        )
        parsed = json.loads(text)
        if not isinstance(parsed, dict) or any(not isinstance(parsed.get(key), str) for key in IMAGE_INTERPRETATION_SCHEMA["required"]):
            raise ValueError("Unexpected image interpretation")
        return parsed
    except (httpx.HTTPError, ValueError, ValidationError, KeyError, StopIteration, TypeError, IndexError):
        raise HTTPException(status_code=502, detail="Image interpretation failed") from None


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
        if not 4 <= song.loopSeconds <= 16 or len(song.tracks) > 4 or not any(
            track.blocks for track in song.tracks if not isinstance(track, AudioTrack)
        ):
            raise ValueError("Generated song exceeds arrangement limits")
        return song
    except (httpx.HTTPError, ValueError, ValidationError, KeyError, StopIteration, TypeError, IndexError):
        raise HTTPException(status_code=502, detail="Song generation failed") from None


def edit_song(prompt: str, existing_song: Song) -> Song:
    api_key = os.environ.get("OPENAI_API_KEY")
    if not api_key:
        raise HTTPException(status_code=503, detail="Song editing is not configured")
    model = os.environ.get("OPENAI_SONG_MODEL", "gpt-6.2-sol")
    existing_data = {
        "name": existing_song.name,
        "loopSeconds": existing_song.loopSeconds,
        "tracks": [
            {
                "name": track.name,
                "instrument": track.instrument,
                "blocks": [
                    {
                        "start": block.start,
                        "duration": block.duration,
                        "note": block.note,
                        "velocity": block.velocity,
                    }
                    for block in track.blocks
                ],
            }
            for track in existing_song.tracks if not isinstance(track, AudioTrack)
        ],
    }
    try:
        response = httpx.post(
            "https://api.openai.com/v1/responses",
            headers={"Authorization": f"Bearer {api_key}"},
            json={
                "model": model,
                "instructions": SONG_EDIT_INSTRUCTIONS,
                "input": f"Existing Song:\n{json.dumps(existing_data)}\n\nRequested changes:\n{prompt}",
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
        edited = Song.model_validate_json(text)
        audio_tracks = [track for track in existing_song.tracks if isinstance(track, AudioTrack)]
        if not audio_tracks:
            return edited
        occupied = {track.id for track in audio_tracks}
        proposed_ids = {track.id for track in edited.tracks}
        note_tracks = []
        for track in edited.tracks:
            if track.id in occupied:
                original_id = track.id
                suffix = 1
                while f"{original_id}-{suffix}" in occupied or f"{original_id}-{suffix}" in proposed_ids:
                    suffix += 1
                track = track.model_copy(update={"id": f"{original_id}-{suffix}"})
            occupied.add(track.id)
            note_tracks.append(track)
        min_loop = max((clip.start for track in audio_tracks for clip in track.clips), default=0)
        remaining_notes = iter(note_tracks)
        ordered_tracks = []
        for original in existing_song.tracks:
            if isinstance(original, AudioTrack):
                ordered_tracks.append(original)
            else:
                next_note = next(remaining_notes, None)
                if next_note is not None:
                    ordered_tracks.append(next_note)
        ordered_tracks.extend(remaining_notes)
        return Song(name=edited.name, loopSeconds=max(edited.loopSeconds, min_loop + 0.001), tracks=ordered_tracks)
    except (httpx.HTTPError, ValueError, ValidationError, KeyError, StopIteration, TypeError, IndexError):
        raise HTTPException(status_code=502, detail="Song editing failed") from None
