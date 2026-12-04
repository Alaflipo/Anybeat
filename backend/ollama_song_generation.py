import os

import httpx
import ollama
from fastapi import HTTPException
from pydantic import ValidationError

from songs import SONG_INSTRUCTIONS, SONG_SCHEMA, Song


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
