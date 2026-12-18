# Anybeat architecture

![Anybeat system architecture](architecture.png)

```mermaid
flowchart LR
    person[User]

    subgraph browser[Browser]
        app[React application\nApp and SoundTimeline]
        midi[MIDI import\nparse Standard MIDI]
        audio[Timeline audio\nSpessaSynth AudioWorklet]
        soundfont[General MIDI SoundFont]
        person --> app
        app --> midi
        app --> audio
        audio --> soundfont
    end

    subgraph compose[Docker Compose]
        vite[Vite frontend\nlocalhost:5173]
        api[FastAPI backend\nlocalhost:8000]
        validation[Pydantic Song validation]
        db[(SQLite song library\n/data/songs.sqlite3)]
        files[(Audio assets\n/data/audio)]
        volume[(song-data volume)]

        vite -->|serves React app| app
        app -->|/api requests| vite
        vite -->|proxy to backend:8000| api
        api --> validation
        api <--> db
        api <--> files
        db --- volume
        files --- volume
    end

    subgraph providers[Generation providers]
        openai[OpenAI Responses API\ngenerate and edit]
        ollama[Ollama chat API\ngenerate]
    end

    api -->|POST /api/songs/generate\nor POST /api/songs/{id}/edit| openai
    api -->|POST /api/songs/generate/ollama| ollama
    openai -->|Song JSON| api
    ollama -->|Song JSON| api

    app -->|playback in browser| audio
```

## Main request paths

- **Open and save:** The app lists, loads, creates, and updates Songs through the FastAPI routes. The backend validates Song data and stores it in SQLite. Docker Compose keeps the database file in the `song-data` volume.
- **Generate:** The app sends a generation prompt to the selected provider route. The backend validates the returned Song, saves it, and returns the saved Song to the app.
- **Edit the open Song:** The app saves any unsaved local changes first, then posts the prompt and saved Song ID to `/api/songs/{id}/edit`. The backend loads that Song, sends it with the prompt to OpenAI, validates the complete edited Song, and updates the same database record.
- **Import MIDI:** The browser parses the uploaded Standard MIDI file and opens the resulting Song in the editor. Saving it then uses the normal Song API.
- **Play:** Playback runs entirely in the browser. The timeline schedules note events through SpessaSynth's AudioWorklet and loads the General MIDI SoundFont.
- **Upload audio:** The backend validates MP3, WAV, and Ogg uploads up to 25 MB, saves each reusable Audio asset in the persistent volume, and lists and serves assets through `/api/audio`. Songs store clip references to asset IDs in SQLite.
- **Play audio clips:** The browser decodes audio assets and schedules clips on the same AudioContext clock as note tracks. Clips stop at the Song loop boundary and start again on the next loop. AI edits preserve Audio tracks.
- **Overview Mix:** The browser loads saved Songs and Audio assets and arranges them in a temporary Mix. A separate playback engine schedules each Song for one loop and each Audio asset once on a shared clock, with a gain control per Mix clip. Mix editing stays in memory across page navigation. The generation action sends source IDs and start times to the backend, which loads the saved Songs, asks OpenAI to arrange their note parts, preserves audio clips, and saves a new Song.

## Source map

- [Frontend entry and editor](../frontend/src/App.tsx)
- [Frontend API client](../frontend/src/songApi.ts)
- [MIDI import](../frontend/src/importMidi.ts)
- [Audio playback](../frontend/src/timelineAudio.ts)
- [Audio asset routes](../backend/audio_routes.py)
- [Overview Mix](../frontend/src/OverviewPage.tsx)
- [Mix playback](../frontend/src/mixAudio.ts)
- [Mix Song generation](../backend/mix_song_generation.py)
- [FastAPI app and startup](../backend/main.py)
- [Song routes, validation, and persistence](../backend/songs.py)
- [Container and volume wiring](../compose.yaml)
