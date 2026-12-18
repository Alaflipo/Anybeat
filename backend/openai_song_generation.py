import json
import os
import base64

import httpx
from fastapi import HTTPException
from pydantic import ValidationError

from songs import (
    DEFAULT_BPM, DEFAULT_TIME_SIGNATURE, EDITED_SONG_SCHEMA, GENERATED_SONG_SCHEMA, SONG_EDIT_INSTRUCTIONS,
    STEPS_PER_BEAT, TIME_SIGNATURE_INSTRUCTIONS, TIME_SIGNATURE_SCHEMA,
    EditedSong, GeneratedSong, Song, TimeSignature, choose_generation_bpm, generation_instructions,
    meter_grid_instructions, requested_time_signature,
)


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


def request_song_output(
    api_key: str, model: str, instructions: str, prompt: str, schema_name: str, schema: dict,
    *, max_output_tokens: int = 6000, timeout: int = 90,
) -> str:
    response = httpx.post(
        "https://api.openai.com/v1/responses",
        headers={"Authorization": f"Bearer {api_key}"},
        json={
            "model": model,
            "instructions": instructions,
            "input": prompt,
            "max_output_tokens": max_output_tokens,
            "text": {"format": {"type": "json_schema", "name": schema_name, "strict": True, "schema": schema}},
        },
        timeout=timeout,
    )
    response.raise_for_status()
    result = response.json()
    if not isinstance(result, dict) or result.get("status") != "completed":
        raise ValueError("Response did not complete")
    return next(
        content["text"]
        for item in result["output"]
        if item["type"] == "message"
        for content in item["content"]
        if content["type"] == "output_text"
    )


def generate_song(prompt: str, bpm: float | None = None) -> Song:
    api_key = os.environ.get("OPENAI_API_KEY")
    if not api_key:
        raise HTTPException(status_code=503, detail="Song generation is not configured")
    model = os.environ.get("OPENAI_SONG_MODEL", "gpt-6.2-sol")
    bpm = choose_generation_bpm(prompt, bpm)
    try:
        time_signature = requested_time_signature(prompt)
        if time_signature is None:
            output = request_song_output(
                api_key, model, TIME_SIGNATURE_INSTRUCTIONS, prompt, "time_signature", TIME_SIGNATURE_SCHEMA,
                max_output_tokens=512, timeout=25,
            )
            time_signature = TimeSignature.model_validate_json(output)
        output = request_song_output(
            api_key, model, generation_instructions(bpm, time_signature), prompt, "song", GENERATED_SONG_SCHEMA,
        )
        return GeneratedSong.model_validate_json(output).to_song(bpm, time_signature)
    except (httpx.HTTPError, ValueError, ValidationError, KeyError, StopIteration, TypeError, IndexError):
        raise HTTPException(status_code=502, detail="Song generation failed") from None


def edit_song(prompt: str, existing_song: Song) -> Song:
    api_key = os.environ.get("OPENAI_API_KEY")
    if not api_key:
        raise HTTPException(status_code=503, detail="Song editing is not configured")
    model = os.environ.get("OPENAI_SONG_MODEL", "gpt-6.2-sol")
    bpm = existing_song.bpm or DEFAULT_BPM
    time_signature = existing_song.timeSignature or DEFAULT_TIME_SIGNATURE
    seconds_per_step = 60 / (bpm * STEPS_PER_BEAT)
    existing_data = {
        "name": existing_song.name,
        "bpm": bpm,
        "timeSignature": time_signature.model_dump(),
        "loopSteps": round(existing_song.loopSeconds / seconds_per_step, 9),
        "tracks": [
            {
                "id": track.id,
                "name": track.name,
                "instrument": track.instrument,
                "blocks": [
                    {
                        "id": block.id,
                        "timing": {
                            "startStep": round(block.start / seconds_per_step, 9),
                            "durationSteps": round(block.duration / seconds_per_step, 9),
                        },
                        "note": block.note,
                        "velocity": block.velocity,
                    }
                    for block in track.blocks
                ],
            }
            for track in existing_song.tracks
        ],
    }
    try:
        instructions = (
            f"{SONG_EDIT_INSTRUCTIONS} The existing tempo is {bpm:g} BPM. "
            f"{meter_grid_instructions(time_signature)}"
        )
        edit_prompt = f"Existing Song:\n{json.dumps(existing_data)}\n\nRequested changes:\n{prompt}"
        output = request_song_output(api_key, model, instructions, edit_prompt, "song_edit", EDITED_SONG_SCHEMA)
        return EditedSong.model_validate_json(output).to_song(existing_song, seconds_per_step)
    except (httpx.HTTPError, ValueError, ValidationError, KeyError, StopIteration, TypeError, IndexError, OverflowError):
        raise HTTPException(status_code=502, detail="Song editing failed") from None
