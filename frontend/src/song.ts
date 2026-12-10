import type { AudioTrack, TimelineTrack } from "./SoundTimeline";

export function isAudioTrack(track: TimelineTrack): track is AudioTrack {
    return "kind" in track && track.kind === "audio";
}

export type Song = {
    name: string;
    loopSeconds: number;
    tracks: readonly TimelineTrack[];
};
