# Song communication flows

![Anybeat communication diagram](communication.png)

```mermaid
sequenceDiagram
    participant UI as Frontend
    participant API as FastAPI backend
    participant DB as SQLite
    participant OpenAI as OpenAI Responses API
    participant Ollama as Ollama chat API

    UI->>API: GET /api/songs
    API->>DB: SELECT song summaries
    DB-->>API: ID, name, updated time
    API-->>UI: Song summaries
    UI->>API: GET /api/songs/{id}
    API->>DB: SELECT saved Song
    DB-->>API: Song and original generation prompt
    API-->>UI: Saved Song

    alt New Song
        UI->>API: POST /api/songs with Song JSON
        API->>API: Validate Song
        API->>DB: INSERT Song
        DB-->>API: Saved
        API-->>UI: Saved Song
    else Existing Song
        UI->>API: PUT /api/songs/{id} with Song JSON
        API->>API: Validate Song
        API->>DB: UPDATE Song; preserve generation prompt
        DB-->>API: Saved
        API-->>UI: Updated Song
    end

    alt Generate with OpenAI
        UI->>API: POST /api/songs/generate with prompt
        API->>OpenAI: Responses API + Song schema
        OpenAI-->>API: Generated Song JSON
    else Generate with Ollama
        UI->>API: POST /api/songs/generate/ollama with prompt
        API->>Ollama: Chat API + Song schema
        Ollama-->>API: Generated Song JSON
    end
    API->>API: Validate generated Song
    API->>DB: INSERT Song and generation prompt
    DB-->>API: Saved
    API-->>UI: Saved Song

    opt Current Song has unsaved changes
        UI->>API: POST or PUT to save current Song
        API->>DB: INSERT or UPDATE Song
        DB-->>API: Saved
        API-->>UI: Saved Song ID
    end
    UI->>API: POST /api/songs/{id}/edit with prompt
    API->>DB: SELECT current saved Song
    DB-->>API: Song and original generation prompt
    API->>OpenAI: Responses API + current Song + edit prompt
    OpenAI-->>API: Complete edited Song JSON
    API->>API: Validate edited Song
    API->>DB: UPDATE same Song row
    DB-->>API: Saved
    API-->>UI: Updated Song
```

The frontend talks only to the backend. The backend owns SQLite access and calls the model providers. Generation can use OpenAI or Ollama; the edit endpoint currently uses OpenAI. Invalid model output fails validation before a database write.
