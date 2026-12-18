import workletUrl from "./microphone-worklet.js?url&no-inline";

const WAV_HEADER_BYTES = 44;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_SAMPLES = (MAX_UPLOAD_BYTES - WAV_HEADER_BYTES) / 2;

function wavRecording(chunks: ArrayBuffer[], sampleRate: number): File {
    const dataBytes = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
    if (!dataBytes) throw new Error("No audio was captured. Record again.");

    const header = new DataView(new ArrayBuffer(WAV_HEADER_BYTES));
    const label = (offset: number, value: string) => {
        for (let index = 0; index < value.length; index++) header.setUint8(offset + index, value.charCodeAt(index));
    };
    label(0, "RIFF");
    header.setUint32(4, WAV_HEADER_BYTES - 8 + dataBytes, true);
    label(8, "WAVE");
    label(12, "fmt ");
    header.setUint32(16, 16, true);
    header.setUint16(20, 1, true); // PCM
    header.setUint16(22, 1, true); // Mono
    header.setUint32(24, sampleRate, true);
    header.setUint32(28, sampleRate * 2, true);
    header.setUint16(32, 2, true);
    header.setUint16(34, 16, true);
    label(36, "data");
    header.setUint32(40, dataBytes, true);

    const timestamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
    return new File([header.buffer, ...chunks], `Recording ${timestamp}.wav`, { type: "audio/wav" });
}

export async function startMicrophone(
    signal: AbortSignal,
    onRecorded: (file: File) => void,
    onError: (cause: unknown) => void,
): Promise<() => void> {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
        throw new Error("Microphone recording requires a supported browser on HTTPS or localhost.");
    }

    const context = new AudioContext();
    let stream: MediaStream | undefined;
    let node: AudioWorkletNode | undefined;
    const chunks: ArrayBuffer[] = [];
    function release() {
        signal.removeEventListener("abort", release);
        node?.port.close();
        stream?.getTracks().forEach((track) => track.stop());
        if (context.state !== "closed") void context.close().catch(() => undefined);
    }
    signal.addEventListener("abort", release, { once: true });

    try {
        // Resume from the click that requested recording, while the browser asks for permission.
        const ready = context.resume();
        void ready.catch(() => undefined);
        stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        });
        signal.throwIfAborted();
        await Promise.all([ready, context.audioWorklet.addModule(workletUrl)]);
        signal.throwIfAborted();
        node = new AudioWorkletNode(context, "microphone-recorder", {
            channelCount: 1,
            channelCountMode: "explicit",
            processorOptions: { maxSamples: MAX_SAMPLES },
        });
        const stop = () => node?.port.postMessage("stop");
        node.port.onmessage = ({ data }: MessageEvent<ArrayBuffer | null>) => {
            if (signal.aborted) return;
            if (data !== null) {
                chunks.push(data);
                return;
            }
            release();
            try {
                onRecorded(wavRecording(chunks, context.sampleRate));
            } catch (cause) {
                onError(cause);
            }
        };
        node.onprocessorerror = () => {
            release();
            if (!signal.aborted) onError(new Error("Microphone recording stopped unexpectedly."));
        };
        for (const track of stream.getAudioTracks()) track.addEventListener("ended", stop, { once: true });
        context.createMediaStreamSource(stream).connect(node);
        // The worklet leaves its output silent, so microphone audio is never played back live.
        node.connect(context.destination);
        return stop;
    } catch (cause) {
        release();
        throw cause;
    }
}
