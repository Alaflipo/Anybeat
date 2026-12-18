import type { AudioAsset } from "./audioApi";
import type { Song } from "./song";

export type MixSource =
    | { kind: "song"; id: string; song: Song }
    | { kind: "audio"; id: string; asset: AudioAsset };

export type MixClip = {
    id: string;
    source: MixSource;
    start: number;
    volume: number;
    muted: boolean;
};

export function sourceDuration(source: MixSource) {
    return source.kind === "song" ? source.song.loopSeconds : source.asset.duration ?? 0;
}

export function mixDuration(clips: readonly MixClip[]) {
    return clips.reduce((end, clip) => Math.max(end, clip.start + sourceDuration(clip.source)), 0);
}
