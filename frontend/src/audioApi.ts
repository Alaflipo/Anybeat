export type AudioAsset = { id: string; name: string; contentType: string; duration: number | null };

export function audioUrl(id: string) {
    return `/api/audio/${encodeURIComponent(id)}`;
}

export async function listAudioAssets(): Promise<AudioAsset[]> {
    const response = await fetch("/api/audio");
    if (!response.ok) throw new Error("Could not load audio assets.");
    return response.json();
}

export async function uploadAudio(file: File): Promise<AudioAsset> {
    const form = new FormData();
    form.append("file", file);
    const response = await fetch("/api/audio", { method: "POST", body: form });
    if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        if (typeof body === "object" && body !== null && "detail" in body && typeof body.detail === "string") {
            throw new Error(body.detail);
        }
        throw new Error(`Audio upload failed (HTTP ${response.status}).`);
    }
    return response.json();
}

export function audioDuration(url: string): Promise<number> {
    return new Promise((resolve, reject) => {
        const audio = new Audio();
        audio.preload = "metadata";
        audio.onloadedmetadata = () => {
            const duration = audio.duration;
            audio.src = "";
            if (Number.isFinite(duration) && duration > 0) resolve(duration);
            else reject(new Error("Could not read the audio duration."));
        };
        audio.onerror = () => {
            audio.src = "";
            reject(new Error("The browser cannot play this audio file."));
        };
        audio.src = url;
    });
}
