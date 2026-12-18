import type { Song } from "./song";

export type SongSummary = {
    id: string;
    name: string;
};

export type SavedSong = Song & { id: string };

export type ImageSongResult = {
    description: string;
    feeling: string;
    musicPrompt: string;
    song: SavedSong;
};

async function request(path: string, options?: RequestInit, timeoutMs: number | null = 15_000) {
    const response = await fetch(`/api/songs${path}`, {
        ...options,
        signal: timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs),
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

export async function saveSong({ name, loopSeconds, tracks }: Song, id?: string): Promise<SongSummary> {
    const response = await request(id === undefined ? "" : `/${encodeURIComponent(id)}`, {
        method: id === undefined ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, loopSeconds, tracks }),
    });
    return response.json();
}

export async function listSongs(): Promise<SongSummary[]> {
    return (await request("")).json();
}

export async function loadSong(id: string): Promise<Song> {
    return (await request(`/${encodeURIComponent(id)}`)).json();
}

export type GenerationProvider = "openai" | "ollama";

export type MixPlacement = { kind: "song" | "audio"; sourceId: string; start: number };

export async function generateSongFromMix(placements: MixPlacement[]): Promise<SavedSong> {
    const response = await request("/generate/from-mix", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ placements }),
    }, 140_000);
    return response.json();
}

export async function generateSong(prompt: string, provider: GenerationProvider): Promise<SavedSong> {
    const path = provider === "ollama" ? "/generate/ollama" : "/generate";
    const timeoutMs = provider === "ollama" ? 120_000 : 60_000;
    const response = await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt }),
    }, timeoutMs);
    return response.json();
}

export async function generateSongFromImage(image: File): Promise<ImageSongResult> {
    const form = new FormData();
    form.append("image", image);
    const response = await request("/generate/from-image", {
        method: "POST",
        body: form,
    }, 180_000);
    return response.json();
}

export async function generateSongFromAudio(assetId: string): Promise<SavedSong> {
    const response = await request("/generate/from-audio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assetId }),
    }, null);
    return response.json();
}

export async function editSong(id: string, prompt: string): Promise<SavedSong> {
    const response = await request(`/${encodeURIComponent(id)}/edit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt }),
    }, 110_000);
    return response.json();
}
