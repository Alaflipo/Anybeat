import type { SoundBlock, SoundTrack } from "./SoundTimeline";

export const DEFAULT_BPM = 120;
export const MIN_BPM = 1;
export const MAX_BPM = 1000;
export const BEAT_STEP = 0.25;

export type TimeSignature = {
    numerator: number;
    denominator: number;
};

export const DEFAULT_TIME_SIGNATURE: TimeSignature = { numerator: 4, denominator: 4 };

// Timeline positions and BPM use quarter notes as their unit.
export function meterBeatLength({ denominator }: TimeSignature) {
    return 4 / denominator;
}

export function beatsToSeconds(beats: number, bpm: number) {
    return beats * (60 / bpm);
}

export function secondsToBeats(seconds: number, bpm: number) {
    return seconds * (bpm / 60);
}

export type Song = {
    name: string;
    bpm: number;
    timeSignature?: TimeSignature;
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
    timeSignature?: TimeSignature;
    loopSeconds: number;
    tracks: readonly SecondsTrack[];
};
