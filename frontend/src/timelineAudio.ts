import type { WorkletSynthesizer } from "spessasynth_lib";
import processorUrl from "spessasynth_lib/dist/spessasynth_processor.min.js?url";
import { midiNoteNumber } from "./generalMidi";
import type { Instrument } from "./generalMidi";
import { beatsToSeconds, meterBeatLength, secondsToBeats } from "./song";
import type { TimeSignature } from "./song";

type AudioTrack = {
    instrument: Instrument;
    notes: readonly { startBeat: number; durationBeats: number; note: string; velocity?: number }[];
};

type PlaybackOptions = {
    loopBeats: number;
    bpm: number;
    timeSignature: TimeSignature;
    offsetBeat: number;
    metronomeEnabled: boolean;
};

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

export function createTimelineAudio(
    tracks: readonly AudioTrack[],
    { loopBeats, bpm, timeSignature, offsetBeat, metronomeEnabled }: PlaybackOptions,
) {
    const loopSeconds = beatsToSeconds(loopBeats, bpm);
    const offsetSeconds = beatsToSeconds(offsetBeat, bpm);
    // A whole-beat loop can round slightly upward when loaded from saved seconds.
    const meterBeat = meterBeatLength(timeSignature);
    const clicksPerLoop = Math.max(1, Math.ceil(loopBeats / meterBeat - 1e-9));
    let synth: WorkletSynthesizer | undefined;
    let mixBus: DynamicsCompressorNode | undefined;
    let metronomeBus: GainNode | undefined;
    let nextClick = 0;
    let timer: number | undefined;
    let scheduleNotes: ((horizon: number) => void) | undefined;
    let startedAt = 0;
    let stopped = false;

    function stopScheduling() {
        window.clearInterval(timer);
        timer = undefined;
    }

    function scheduleMetronome(audio: AudioContext, horizon: number) {
        if (!metronomeEnabled) return;
        if (!metronomeBus) {
            metronomeBus = audio.createGain();
            metronomeBus.connect(audio.destination);
        }

        const earliest = Math.max(audio.currentTime, startedAt + offsetSeconds);
        const elapsed = earliest - startedAt;
        const cycle = Math.floor(elapsed / loopSeconds);
        const beat = Math.floor(secondsToBeats(elapsed - cycle * loopSeconds, bpm) / meterBeat);
        // Jump ahead if the tab was suspended or the metronome was off.
        nextClick = Math.max(nextClick, cycle * clicksPerLoop + beat);

        while (true) {
            const loop = Math.floor(nextClick / clicksPerLoop);
            const beat = nextClick % clicksPerLoop;
            const time = startedAt + loop * loopSeconds + beatsToSeconds(beat * meterBeat, bpm);
            if (time > horizon) break;
            if (time >= earliest) {
                const downbeat = beat % timeSignature.numerator === 0;
                const oscillator = audio.createOscillator();
                const envelope = audio.createGain();
                oscillator.frequency.value = downbeat ? 1500 : 1000;
                envelope.gain.setValueAtTime(downbeat ? 0.17 : 0.1, time);
                envelope.gain.exponentialRampToValueAtTime(0.001, time + 0.035);
                oscillator.connect(envelope);
                envelope.connect(metronomeBus);
                oscillator.onended = () => {
                    oscillator.disconnect();
                    envelope.disconnect();
                };
                oscillator.start(time);
                oscillator.stop(time + 0.04);
            }
            nextClick++;
        }
    }

    function startScheduling(audio: AudioContext) {
        if (stopped || timer !== undefined) return;
        function schedule() {
            const horizon = audio.currentTime + 0.2;
            scheduleNotes?.(horizon);
            scheduleMetronome(audio, horizon);
        }
        schedule();
        timer = window.setInterval(schedule, 30);
    }

    function clearMetronome() {
        // Disconnect queued clicks as well as any click already sounding.
        metronomeBus?.disconnect();
        metronomeBus = undefined;
        nextClick = 0;
    }

    async function prepareNotes(audio: AudioContext) {
        const worklet = audio.audioWorklet;
        if (!worklet) throw new Error("SoundFont playback needs localhost or HTTPS.");

        processor ??= worklet.addModule(processorUrl).catch((error: unknown) => {
            processor = undefined;
            throw error;
        });
        const [{ WorkletSynthesizer }, bank] = await Promise.all([
            import("spessasynth_lib"), loadSoundBank(), processor, audio.resume(),
        ]);
        if (stopped) return;

        const player = new WorkletSynthesizer(audio);
        synth = player;
        await player.isReady;
        if (stopped) return;
        await player.soundBankManager.addSoundBank(bank.slice(0), "general-midi");
        if (stopped) return;

        const audibleTracks = tracks.filter(({ notes }) => notes.length > 0);
        const events: NoteEvent[] = [];
        let nextMelodicChannel = 0;
        for (const { instrument, notes } of audibleTracks) {
            const isDrum = !instrument.startsWith("program:");
            // Reserve GM channel 10 (zero-based channel 9) for the shared drum kit.
            if (nextMelodicChannel === 9) nextMelodicChannel++;
            const channel = isDrum ? 9 : nextMelodicChannel++;
            if (!isDrum) {
                // The worklet processes channel creation and program changes in message order.
                if (channel >= player.midiChannels.length) player.addNewChannel();
                player.programChange(channel, Number(instrument.slice("program:".length)));
            }

            for (const note of notes) {
                const key = instrument.startsWith("drum:")
                    ? Number(instrument.slice("drum:".length)) : midiNoteNumber(note.note);
                const start = beatsToSeconds(note.startBeat, bpm);
                const end = beatsToSeconds(note.startBeat + note.durationBeats, bpm);
                events.push({ seconds: start, noteStart: start, channel, key, velocity: note.velocity ?? 88 });
                events.push({ seconds: end, noteStart: start, channel, key, velocity: 0 });
            }
        }

        // Release a note before attacking a new one at the same time.
        events.sort((a, b) => a.seconds - b.seconds || a.velocity - b.velocity);
        if (events.length === 0) return;

        const bus = mixBus = audio.createDynamicsCompressor();
        bus.threshold.value = -8;
        bus.ratio.value = 8;
        bus.connect(audio.destination);
        player.connect(bus);
        // Leave headroom as more parts are mixed together.
        player.setSystemParameter("gain", Math.min(0.8, 1.5 / Math.sqrt(audibleTracks.length)));

        let index = 0;
        let cycle = 0;
        scheduleNotes = (horizon) => {
            // Send a short lookahead window to the audio thread, including across the loop boundary.
            while (true) {
                const event = events[index];
                const time = startedAt + cycle * loopSeconds + event.seconds;
                if (time > horizon) break;

                // Skip both events for notes already in progress at an edited resume.
                if (cycle !== 0 || event.noteStart >= offsetSeconds) {
                    if (event.velocity === 0) {
                        player.noteOff(event.channel, event.key, { time });
                    } else {
                        player.noteOn(event.channel, event.key, event.velocity, { time });
                    }
                }
                if (++index === events.length) {
                    index = 0;
                    cycle++;
                }
            }
        };
    }

    return {
        async start() {
            // Resume immediately from the Play gesture while the engine and samples load.
            const audio = context ??= new AudioContext();
            if (tracks.length) await prepareNotes(audio);
            else await audio.resume();
            if (stopped) return;
            startedAt = audio.currentTime + 0.15 - offsetSeconds;
            startScheduling(audio);
        },

        setMetronome(enabled: boolean) {
            if (stopped || metronomeEnabled === enabled) return;
            metronomeEnabled = enabled;
            if (!enabled) clearMetronome();
            else if (context && timer !== undefined) scheduleMetronome(context, context.currentTime + 0.2);
        },

        elapsedSeconds() {
            return Math.max(offsetSeconds, (context?.currentTime ?? 0) - startedAt);
        },

        async pause() {
            await context?.suspend();
            stopScheduling();
        },

        async resume() {
            if (!context) return;
            await context.resume();
            startScheduling(context);
        },

        stop() {
            stopped = true;
            stopScheduling();
            clearMetronome();
            scheduleNotes = undefined;
            synth?.destroy();
            synth = undefined;
            mixBus?.disconnect();
            mixBus = undefined;
        },
    };
}
