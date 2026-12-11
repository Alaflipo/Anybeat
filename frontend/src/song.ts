import type { SoundBlock, SoundTrack } from "./SoundTimeline";

export const DEFAULT_BPM = 120;
export const MIN_BPM = 1;
export const MAX_BPM = 1000;
export const BEATS_PER_BAR = 4;
export const BEAT_STEP = 0.25;

export function beatsToSeconds(beats: number, bpm: number) {
    return beats * (60 / bpm);
}

export function secondsToBeats(seconds: number, bpm: number) {
    return seconds * (bpm / 60);
}

export type Song = {
    name: string;
    bpm: number;
    loopBeats: number;
    tracks: readonly SoundTrack[];
};

export type SecondsBlock = Omit<SoundBlock, "startBeat" | "durationBeats"> & {
    start: number;
    duration: number;
};

export type SecondsTrack = Omit<SoundTrack, "blocks"> & { blocks: readonly SecondsBlock[] };

export type SecondsSong = {
    name: string;
    bpm?: number;
    loopSeconds: number;
    tracks: readonly SecondsTrack[];
};
