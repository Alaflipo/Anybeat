import os

import httpx
import ollama
from fastapi import HTTPException
from pydantic import ValidationError

from songs import (
    GENERATED_SONG_SCHEMA, TIME_SIGNATURE_INSTRUCTIONS, TIME_SIGNATURE_SCHEMA,
    GeneratedSong, Song, TimeSignature, choose_generation_bpm, generation_instructions, requested_time_signature,
)


def generate_song_with_ollama(prompt: str, bpm: float | None = None) -> Song:
    bpm = choose_generation_bpm(prompt, bpm)
    model = os.environ.get("OLLAMA_MODEL", "qwen3.5:2b")
    base_url = os.environ.get("OLLAMA_BASE_URL", "http://localhost:11434")
    client = ollama.Client(host=base_url, timeout=120.0)
    def request_output(instructions: str, schema: dict) -> str:
        response = client.chat(
            model=model,
            messages=[
                {"role": "system", "content": instructions},
                {"role": "user", "content": prompt},
            ],
            format=schema,
            options={"temperature": 0},
            stream=False,
            think=False,
        )
        return response.message.content

    try:
        time_signature = requested_time_signature(prompt)
        if time_signature is None:
            output = request_output(TIME_SIGNATURE_INSTRUCTIONS, TIME_SIGNATURE_SCHEMA)
            time_signature = TimeSignature.model_validate_json(output)
        output = request_output(generation_instructions(bpm, time_signature), GENERATED_SONG_SCHEMA)
        return GeneratedSong.model_validate_json(output).to_song(bpm, time_signature)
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
            detail="Ollama timed out while generating the Song. Try again.",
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
