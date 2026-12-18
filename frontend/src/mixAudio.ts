import type { WorkletSynthesizer } from "spessasynth_lib";
import processorUrl from "spessasynth_lib/dist/spessasynth_processor.min.js?url";
import { audioUrl } from "./audioApi";
import { midiNoteNumber } from "./generalMidi";
import type { MixClip } from "./mix";
import { isAudioTrack } from "./song";
import type { SoundTrack } from "./SoundTimeline";

type NoteEvent = {
    time: number;
    player: WorkletSynthesizer;
    channel: number;
    key: number;
    velocity: number;
};

type SampleEvent = {
    start: number;
    duration: number;
    buffer: AudioBuffer;
    gain: GainNode;
};

let soundBank: Promise<ArrayBuffer> | undefined;

function loadSoundBank() {
    soundBank ??= fetch(`${import.meta.env.BASE_URL}soundfonts/GeneralUser-GS.sf2`)
        .then((response) => {
            if (!response.ok) throw new Error("Could not load the General MIDI sound bank.");
            return response.arrayBuffer();
        })
        .catch((error: unknown) => {
            soundBank = undefined;
            throw error;
        });
    return soundBank;
}

function effectiveVolume(clip: MixClip) {
    return clip.muted ? 0 : clip.volume / 100;
}

export function createMixAudio(clips: readonly MixClip[], offsetSeconds: number) {
    let context: AudioContext | undefined;
    let timer: number | undefined;
    let schedule: (() => void) | undefined;
    let startedAt = 0;
    let stopped = false;
    const synths: WorkletSynthesizer[] = [];
    const sources = new Set<AudioBufferSourceNode>();
    const gains = new Map<string, GainNode>();

    function stopScheduling() {
        window.clearInterval(timer);
        timer = undefined;
    }

    function startScheduling() {
        if (stopped || !schedule) return;
        schedule();
        timer = window.setInterval(schedule, 30);
    }

    return {
        async start() {
            const audio = context = new AudioContext();
            // Resume while the Play gesture is active, before file and SoundFont loading.
            const resumed = audio.resume();
            const assetIds = new Set<string>();
            for (const clip of clips) {
                if (clip.source.kind === "audio") assetIds.add(clip.source.id);
                else for (const track of clip.source.song.tracks) {
                    if (isAudioTrack(track)) for (const item of track.clips) assetIds.add(item.assetId);
                }
            }
            await resumed;
            const buffers = new Map<string, AudioBuffer>();
            await Promise.all([...assetIds].map(async (id) => {
                const response = await fetch(audioUrl(id));
                if (!response.ok) throw new Error("Could not load an Audio asset in this Mix.");
                buffers.set(id, await audio.decodeAudioData(await response.arrayBuffer()));
            }));
            if (stopped) return;

            const bus = audio.createDynamicsCompressor();
            bus.threshold.value = -8;
            bus.ratio.value = 8;
            bus.connect(audio.destination);
            for (const clip of clips) {
                const gain = audio.createGain();
                gain.gain.value = effectiveVolume(clip);
                gain.connect(bus);
                gains.set(clip.id, gain);
            }

            const noteEvents: NoteEvent[] = [];
            const sampleEvents: SampleEvent[] = [];
            const songsWithNotes = clips.filter((clip) => clip.source.kind === "song" &&
                clip.source.song.tracks.some((track) => !isAudioTrack(track) && track.blocks.length > 0));
            let Synthesizer: typeof WorkletSynthesizer | undefined;
            let bank: ArrayBuffer | undefined;
            if (songsWithNotes.length) {
                if (!audio.audioWorklet) throw new Error("Song playback needs localhost or HTTPS.");
                const [module, loadedBank] = await Promise.all([
                    import("spessasynth_lib"), loadSoundBank(), audio.audioWorklet.addModule(processorUrl),
                ]);
                Synthesizer = module.WorkletSynthesizer;
                bank = loadedBank;
            }
            if (stopped) return;

            for (const clip of clips) {
                const gain = gains.get(clip.id)!;
                if (clip.source.kind === "audio") {
                    const buffer = buffers.get(clip.source.id);
                    if (buffer) sampleEvents.push({ start: clip.start, duration: buffer.duration, buffer, gain });
                    continue;
                }

                const song = clip.source.song;
                const noteTracks = song.tracks.filter((track): track is SoundTrack => !isAudioTrack(track) && track.blocks.length > 0);
                if (noteTracks.length && Synthesizer && bank) {
                    const player = new Synthesizer(audio);
                    synths.push(player);
                    await player.isReady;
                    if (stopped) return;
                    await player.soundBankManager.addSoundBank(bank.slice(0), "general-midi");
                    if (stopped) return;
                    player.connect(gain);
                    player.setSystemParameter("gain", Math.min(0.8, 1.5 / Math.sqrt(noteTracks.length)));
                    let nextChannel = 0;
                    for (const track of noteTracks) {
                        if (nextChannel === 9) nextChannel++;
                        const channel = track.instrument.startsWith("program:") ? nextChannel++ : 9;
                        if (channel !== 9) {
                            if (channel >= player.midiChannels.length) player.addNewChannel();
                            player.programChange(channel, Number(track.instrument.slice("program:".length)));
                        }
                        for (const block of track.blocks) {
                            const end = clip.start + Math.min(song.loopSeconds, block.start + block.duration);
                            if (end <= offsetSeconds) continue;
                            const start = Math.max(clip.start + block.start, offsetSeconds);
                            if (start >= end) continue;
                            const key = track.instrument.startsWith("drum:")
                                ? Number(track.instrument.slice("drum:".length)) : midiNoteNumber(block.note);
                            noteEvents.push({ time: start, player, channel, key, velocity: block.velocity ?? 88 });
                            noteEvents.push({ time: end, player, channel, key, velocity: 0 });
                        }
                    }
                }
                for (const track of song.tracks) {
                    if (!isAudioTrack(track)) continue;
                    for (const item of track.clips) {
                        const buffer = buffers.get(item.assetId);
                        if (!buffer) continue;
                        const duration = Math.min(buffer.duration, song.loopSeconds - item.start);
                        if (duration > 0) sampleEvents.push({ start: clip.start + item.start, duration, buffer, gain });
                    }
                }
            }
            if (stopped) return;

            noteEvents.sort((a, b) => a.time - b.time || a.velocity - b.velocity);
            sampleEvents.sort((a, b) => a.start - b.start);
            let noteIndex = 0;
            let sampleIndex = 0;
            startedAt = audio.currentTime + 0.15 - offsetSeconds;

            schedule = () => {
                const horizon = audio.currentTime + 0.2;
                while (noteIndex < noteEvents.length) {
                    const event = noteEvents[noteIndex];
                    const time = startedAt + event.time;
                    if (time > horizon) break;
                    if (event.velocity === 0) event.player.noteOff(event.channel, event.key, { time });
                    else event.player.noteOn(event.channel, event.key, event.velocity, { time });
                    noteIndex++;
                }
                while (sampleIndex < sampleEvents.length) {
                    const event = sampleEvents[sampleIndex];
                    const sourceOffset = Math.max(0, offsetSeconds - event.start);
                    const time = startedAt + event.start + sourceOffset;
                    if (time > horizon) break;
                    if (sourceOffset < event.duration) {
                        const late = Math.max(0, audio.currentTime - time);
                        const playbackOffset = sourceOffset + late;
                        if (playbackOffset < event.duration) {
                            const source = audio.createBufferSource();
                            source.buffer = event.buffer;
                            source.connect(event.gain);
                            source.onended = () => { source.disconnect(); sources.delete(source); };
                            sources.add(source);
                            source.start(Math.max(time, audio.currentTime), playbackOffset, event.duration - playbackOffset);
                        }
                    }
                    sampleIndex++;
                }
            };
            startScheduling();
        },

        elapsedSeconds() {
            return Math.max(offsetSeconds, (context?.currentTime ?? 0) - startedAt);
        },

        async pause() {
            stopScheduling();
            await context?.suspend();
        },

        async resume() {
            await context?.resume();
            startScheduling();
        },

        setClipVolume(clip: MixClip) {
            const gain = gains.get(clip.id);
            if (gain && context) gain.gain.setTargetAtTime(effectiveVolume(clip), context.currentTime, 0.01);
        },

        stop() {
            stopped = true;
            stopScheduling();
            schedule = undefined;
            for (const source of sources) {
                try { source.stop(); } catch { /* The source already ended. */ }
                source.disconnect();
            }
            sources.clear();
            for (const synth of synths) synth.destroy();
            synths.length = 0;
            for (const gain of gains.values()) gain.disconnect();
            gains.clear();
            if (context) void context.close();
            context = undefined;
        },
    };
}
