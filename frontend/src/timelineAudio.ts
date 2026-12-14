import type { WorkletSynthesizer } from "spessasynth_lib";
import processorUrl from "spessasynth_lib/dist/spessasynth_processor.min.js?url";
import { midiNoteNumber } from "./generalMidi";
import { audioUrl } from "./audioApi";
import { isAudioTrack } from "./song";
import type { SoundTrack, TimelineTrack } from "./SoundTimeline";

type NoteEvent = {
    seconds: number;
    noteStart: number;
    channel: number;
    key: number;
    velocity: number;
};

let context: AudioContext | undefined;
let processor: Promise<void> | undefined;
let soundBank: Promise<ArrayBuffer> | undefined;
const decodedAudio = new Map<string, Promise<AudioBuffer>>();

function loadAudio(id: string, context: AudioContext) {
    let buffer = decodedAudio.get(id);
    if (!buffer) {
        buffer = fetch(audioUrl(id)).then((response) => {
            if (!response.ok) throw new Error("Could not load an audio asset.");
            return response.arrayBuffer();
        }).then((bytes) => context.decodeAudioData(bytes)).catch((error: unknown) => {
            decodedAudio.delete(id);
            throw error;
        });
        decodedAudio.set(id, buffer);
    }
    return buffer;
}

function loadSoundBank() {
    // Keep the original bytes for later sessions. The worklet takes ownership of each copy.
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

export function createTimelineAudio(tracks: readonly TimelineTrack[], loopSeconds: number, offsetSeconds = 0) {
    let synth: WorkletSynthesizer | undefined;
    let mixBus: DynamicsCompressorNode | undefined;
    let timer: number | undefined;
    let scheduleAudio: (() => void) | undefined;
    const sources = new Set<AudioBufferSourceNode>();
    let startedAt = 0;
    let stopped = false;

    function stopScheduling() {
        window.clearInterval(timer);
        timer = undefined;
    }

    function startScheduling() {
        if (stopped || !scheduleAudio) return;
        scheduleAudio();
        timer = window.setInterval(scheduleAudio, 30);
    }

    return {
        async start() {
            // Resume on the Play gesture, then load the files before starting the shared clock.
            const audio = context ??= new AudioContext();
            const resumed = audio.resume();
            const noteTracks = tracks.filter((track): track is SoundTrack => !isAudioTrack(track));
            const clipTracks = tracks.filter(isAudioTrack);
            const assetIds = [...new Set(clipTracks.flatMap((track) => track.clips.map((clip) => clip.assetId)))];
            const buffers = new Map<string, AudioBuffer>();
            await resumed;
            const loaded = await Promise.all(assetIds.map(async (id) => [id, await loadAudio(id, audio)] as const));
            for (const [id, buffer] of loaded) buffers.set(id, buffer);
            if (stopped) return;

            let player: WorkletSynthesizer | undefined;
            const events: NoteEvent[] = [];
            if (noteTracks.some((track) => track.blocks.length > 0)) {
                const worklet = audio.audioWorklet;
                if (!worklet) throw new Error("SoundFont playback needs localhost or HTTPS.");
                processor ??= worklet.addModule(processorUrl).catch((error: unknown) => {
                    processor = undefined;
                    throw error;
                });
                const [{ WorkletSynthesizer }, bank] = await Promise.all([
                    import("spessasynth_lib"), loadSoundBank(), processor,
                ]);
                if (stopped) return;
                player = new WorkletSynthesizer(audio);
                synth = player;
                await player.isReady;
                if (stopped) return;
                await player.soundBankManager.addSoundBank(bank.slice(0), "general-midi");
                if (stopped) return;

                let nextMelodicChannel = 0;
                for (const { instrument, blocks } of noteTracks) {
                    if (!blocks.length) continue;
                    const isDrum = !instrument.startsWith("program:");
                    if (nextMelodicChannel === 9) nextMelodicChannel++;
                    const channel = isDrum ? 9 : nextMelodicChannel++;
                    if (!isDrum) {
                        if (channel >= player.midiChannels.length) player.addNewChannel();
                        player.programChange(channel, Number(instrument.slice("program:".length)));
                    }
                    for (const note of blocks) {
                        const key = instrument.startsWith("drum:")
                            ? Number(instrument.slice("drum:".length)) : midiNoteNumber(note.note);
                        events.push({ seconds: note.start, noteStart: note.start, channel, key, velocity: note.velocity ?? 88 });
                        events.push({ seconds: note.start + note.duration, noteStart: note.start, channel, key, velocity: 0 });
                    }
                }
                events.sort((a, b) => a.seconds - b.seconds || a.velocity - b.velocity);
            }

            const bus = mixBus = audio.createDynamicsCompressor();
            bus.threshold.value = -8;
            bus.ratio.value = 8;
            bus.connect(audio.destination);
            if (player) {
                player.connect(bus);
                player.setSystemParameter("gain", Math.min(0.8, 1.5 / Math.sqrt(noteTracks.length + clipTracks.length)));
            }
            startedAt = audio.currentTime + 0.15 - offsetSeconds;
            let noteIndex = 0;
            let noteCycle = 0;
            const clips = clipTracks.flatMap((track) => track.clips.map((clip) => ({
                clip, buffer: buffers.get(clip.assetId), cycle: 0,
            })));

            function schedule() {
                const horizon = audio.currentTime + 0.2;
                if (player && events.length) {
                    while (true) {
                        const event = events[noteIndex];
                        const time = startedAt + noteCycle * loopSeconds + event.seconds;
                        if (time > horizon) break;
                        if (noteCycle !== 0 || event.noteStart >= offsetSeconds) {
                            if (event.velocity === 0) player.noteOff(event.channel, event.key, { time });
                            else player.noteOn(event.channel, event.key, event.velocity, { time });
                        }
                        if (++noteIndex === events.length) { noteIndex = 0; noteCycle++; }
                    }
                }
                for (const entry of clips) {
                    const { clip, buffer } = entry;
                    if (!buffer) continue;
                    const playableDuration = Math.min(buffer.duration, loopSeconds - clip.start);
                    while (true) {
                        const sourceOffset = entry.cycle === 0 ? Math.max(0, offsetSeconds - clip.start) : 0;
                        const time = startedAt + entry.cycle * loopSeconds + clip.start + sourceOffset;
                        if (time > horizon) break;
                        if (sourceOffset < playableDuration) {
                            const source = audio.createBufferSource();
                            source.buffer = buffer;
                            source.connect(bus);
                            source.onended = () => { source.disconnect(); sources.delete(source); };
                            sources.add(source);
                            source.start(Math.max(time, audio.currentTime), sourceOffset, playableDuration - sourceOffset);
                        }
                        entry.cycle++;
                    }
                }
            }
            scheduleAudio = schedule;
            startScheduling();
        },

        elapsedSeconds() {
            return Math.max(offsetSeconds, (context?.currentTime ?? 0) - startedAt);
        },

        async pause() {
            await context?.suspend();
            stopScheduling();
        },

        async resume() {
            await context?.resume();
            startScheduling();
        },

        stop() {
            stopped = true;
            stopScheduling();
            scheduleAudio = undefined;
            for (const source of sources) {
                try { source.stop(); } catch { /* Already ended. */ }
                source.disconnect();
            }
            sources.clear();
            synth?.destroy();
            synth = undefined;
            mixBus?.disconnect();
            mixBus = undefined;
        },
    };
}
