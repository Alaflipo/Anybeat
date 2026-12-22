import type { Song } from "./song";

export type SongSummary = {
    id: string;
    name: string;
};

export type ChatTurn = { description: string; reply?: string };
export type SongChat = { memoryName: string; provider: GenerationProvider; turns: ChatTurn[] };
export type SavedSong = Song & { id: string; chat?: SongChat };

async function request(path: string, options?: RequestInit, timeoutMs = 15_000) {
    const response = await fetch(`/api/songs${path}`, {
        ...options,
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
        let message = `Request failed (HTTP ${response.status}).`;
        try {
            const body: unknown = await response.json();
            if (typeof body === "object" && body !== null && "detail" in body && typeof body.detail === "string") {
                message = body.detail;
            }
        } catch {
            // Keep the status-based message when the server doesn't return JSON.
        }
        throw new Error(message);
    }
    return response;
}

export async function saveSong({ name, loopSeconds, tracks }: Song, id?: string, chat?: SongChat): Promise<SavedSong> {
    const response = await request(id === undefined ? "" : `/${encodeURIComponent(id)}`, {
        method: id === undefined ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, loopSeconds, tracks, chat }),
    });
    return response.json();
}

export async function listSongs(): Promise<SongSummary[]> {
    return (await request("")).json();
}

export async function loadSong(id: string): Promise<SavedSong> {
    return (await request(`/${encodeURIComponent(id)}`)).json();
}

export async function deleteSong(id: string): Promise<void> {
    await request(`/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export type GenerationProvider = "openai" | "ollama";

async function requestArrangement(path: string, provider: GenerationProvider, body: object) {
    const endpoint = provider === "ollama" ? `${path}/ollama` : path;
    const timeoutMs = provider === "ollama" ? 120_000 : 60_000;
    const response = await request(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    }, timeoutMs);
    return response.json();
}

export async function generateSong(prompt: string, provider: GenerationProvider): Promise<SavedSong> {
    return requestArrangement("/generate", provider, { prompt });
}

export async function reviseSong(prompt: string, provider: GenerationProvider, source: Song): Promise<Song> {
    const { name, loopSeconds, tracks } = source;
    return requestArrangement("/revise", provider, { prompt, sourceSong: { name, loopSeconds, tracks } });
}
