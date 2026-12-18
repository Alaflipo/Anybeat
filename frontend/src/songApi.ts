import { DEFAULT_BPM, beatsToSeconds, secondsToBeats } from "./song";
import type { SecondsSong, Song } from "./song";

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

function readSavedSong({
    id, name, bpm = DEFAULT_BPM, timeSignature, loopSeconds, tracks,
}: SecondsSong & { id: string }): SavedSong {
    return {
        id, name, bpm, timeSignature,
        loopBeats: secondsToBeats(loopSeconds, bpm),
        tracks: tracks.map((track) => ({
            ...track,
            blocks: track.blocks.map(({ start, duration, ...block }) => ({
                ...block,
                startBeat: secondsToBeats(start, bpm),
                durationBeats: secondsToBeats(duration, bpm),
            })),
        })),
    };
}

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

export async function saveSong({ name, bpm, timeSignature, loopBeats, tracks }: Song, id?: string): Promise<SongSummary> {
    const body: SecondsSong = {
        name, bpm, timeSignature,
        loopSeconds: beatsToSeconds(loopBeats, bpm),
        tracks: tracks.map((track) => ({
            ...track,
            blocks: track.blocks.map(({ startBeat, durationBeats, ...block }) => ({
                ...block,
                start: beatsToSeconds(startBeat, bpm),
                duration: beatsToSeconds(durationBeats, bpm),
            })),
        })),
    };
    const response = await request(id === undefined ? "" : `/${encodeURIComponent(id)}`, {
        method: id === undefined ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    return response.json();
}

export async function listSongs(): Promise<SongSummary[]> {
    return (await request("")).json();
}

export async function loadSong(id: string): Promise<Song> {
    return readSavedSong(await (await request(`/${encodeURIComponent(id)}`)).json());
}

export type GenerationProvider = "openai" | "ollama";

export async function generateSong(prompt: string, provider: GenerationProvider, bpm?: number): Promise<SavedSong> {
    const path = provider === "ollama" ? "/generate/ollama" : "/generate";
    const timeoutMs = provider === "ollama" ? 250_000 : 125_000;
    const response = await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, bpm }),
    }, timeoutMs);
    return readSavedSong(await response.json());
}

export async function generateSongFromImage(image: File): Promise<ImageSongResult> {
    const form = new FormData();
    form.append("image", image);
    const response = await request("/generate/from-image", {
        method: "POST",
        body: form,
    }, 180_000);
    const { song, ...interpretation }: Omit<ImageSongResult, "song"> & { song: SecondsSong & { id: string } } = await response.json();
    return { ...interpretation, song: readSavedSong(song) };
}

export async function editSong(id: string, prompt: string): Promise<SavedSong> {
    const response = await request(`/${encodeURIComponent(id)}/edit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt }),
    }, 110_000);
    return readSavedSong(await response.json());
}
