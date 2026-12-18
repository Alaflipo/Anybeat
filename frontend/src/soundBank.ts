let soundBank: Promise<ArrayBuffer> | undefined;

export function loadSoundBank() {
    // Keep the original bytes for later sessions. Each worklet takes a copy.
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
