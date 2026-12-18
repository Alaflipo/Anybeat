class MicrophoneRecorder extends AudioWorkletProcessor {
    constructor({ processorOptions: { maxSamples } }) {
        super();
        this.remaining = maxSamples;
        this.buffer = new DataView(new ArrayBuffer(8192));
        this.size = 0;
        this.active = true;
        this.port.onmessage = () => this.finish();
    }

    flush() {
        if (this.size === 0) return;
        const pcm = this.buffer.buffer.slice(0, this.size);
        this.port.postMessage(pcm, [pcm]);
        this.size = 0;
    }

    finish() {
        if (!this.active) return;
        this.active = false;
        this.flush();
        this.port.postMessage(null);
    }

    process(inputs) {
        if (!this.active) return false;
        const channel = inputs[0][0];
        if (!channel) return true;
        const count = Math.min(channel.length, this.remaining);
        for (let index = 0; index < count; index++) {
            const sample = Math.max(-1, Math.min(1, channel[index]));
            this.buffer.setInt16(this.size, sample * (sample < 0 ? 32768 : 32767), true);
            this.size += 2;
            if (this.size === this.buffer.byteLength) this.flush();
        }
        this.remaining -= count;
        if (this.remaining === 0) this.finish();
        return this.active;
    }
}

registerProcessor("microphone-recorder", MicrophoneRecorder);
