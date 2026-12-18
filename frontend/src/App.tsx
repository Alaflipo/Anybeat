import {
    Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle,
    MenuItem, Stack, TextField, Typography,
} from "@mui/material";
import { useEffect, useRef, useState } from "react";
import SoundTimeline from "./SoundTimeline";
import type { SoundBlock, SoundTrack } from "./SoundTimeline";
import { DEFAULT_BPM, MAX_BPM, MIN_BPM } from "./song";
import type { Song } from "./song";
import { importMidi } from "./importMidi";
import { editSong, generateSong, generateSongFromImage, listSongs, loadSong, saveSong } from "./songApi";
import type { GenerationProvider, ImageSongResult, SavedSong, SongSummary } from "./songApi";

type OperationStatus = { kind: "pending" | "success" | "error"; message: string };
type Editor = { song: Song; saved?: { id: string; song: Song }; notice?: string };
type OpenEditor = () => Promise<Editor> | Editor;
type ProtectedAction = { run: (save: boolean) => Promise<void> };

function createPianoTrack(tracks: readonly SoundTrack[]): SoundTrack {
    const names = new Set(tracks.map(({ name }) => name));
    const ids = new Set(tracks.map(({ id }) => id));
    let nameNumber = 1;
    while (names.has(`Track ${nameNumber}`)) nameNumber++;
    let idNumber = nameNumber;
    while (ids.has(`track-${idNumber}`)) idNumber++;
    return { id: `track-${idNumber}`, name: `Track ${nameNumber}`, instrument: "program:0", blocks: [] };
}

async function loadSavedEditor(id: string): Promise<Editor> {
    try {
        const song = await loadSong(id);
        return { song, saved: { id, song } };
    } catch {
        throw new Error("Could not open this song. Select it again to retry.");
    }
}

export default function App() {
    const [editor, setEditor] = useState<Editor | null>(null);
    const [editorVersion, setEditorVersion] = useState(0);
    const [metronomeEnabled, setMetronomeEnabled] = useState(false);
    const [librarySongs, setLibrarySongs] = useState<SongSummary[]>([]);
    const [libraryLoading, setLibraryLoading] = useState(true);
    const [libraryError, setLibraryError] = useState("");
    const [libraryRequest, setLibraryRequest] = useState({ openFirst: true });
    const [openStatus, setOpenStatus] = useState<OperationStatus | null>(null);
    const [saveStatus, setSaveStatus] = useState<OperationStatus | null>(null);
    const [generationPrompt, setGenerationPrompt] = useState("");
    const [generationTempo, setGenerationTempo] = useState("");
    const [generationProvider, setGenerationProvider] = useState<GenerationProvider>("ollama");
    const [generationStatus, setGenerationStatus] = useState<OperationStatus | null>(null);
    const [imageFile, setImageFile] = useState<File | null>(null);
    const [imageInterpretation, setImageInterpretation] = useState<Omit<ImageSongResult, "song"> | null>(null);
    const [editPrompt, setEditPrompt] = useState("");
    const [editStatus, setEditStatus] = useState<OperationStatus | null>(null);
    const [generatedToOpen, setGeneratedToOpen] = useState<{
        song: SavedSong;
        discardedSong?: Song;
    } | null>(null);
    const [replacement, setReplacement] = useState<ProtectedAction | null>(null);
    const fileInput = useRef<HTMLInputElement>(null);
    const imageInput = useRef<HTMLInputElement>(null);
    const nextUntitled = useRef(1);
    const song = editor?.song;
    const savedId = editor?.saved?.id;
    const isUnsaved = Boolean(editor && song !== editor.saved?.song);
    const isOpening = libraryLoading || openStatus?.kind === "pending";
    const busy = isOpening || saveStatus?.kind === "pending";
    const isGenerating = generationStatus?.kind === "pending";
    const isEditing = editStatus?.kind === "pending";
    const replacementBusy = busy || isGenerating || isEditing;
    const generationBpm = generationTempo === "" ? undefined : Number(generationTempo);
    const invalidGenerationBpm = generationBpm !== undefined &&
        (!Number.isFinite(generationBpm) || generationBpm < MIN_BPM || generationBpm > MAX_BPM);

    useEffect(() => {
        let cancelled = false;

        async function initialize() {
            try {
                const songs = await listSongs();
                if (cancelled) return;
                setLibrarySongs(songs);
                if (libraryRequest.openFirst && songs.length > 0) {
                    try {
                        const first = await loadSavedEditor(songs[0].id);
                        if (!cancelled) setEditor(first);
                    } catch (cause) {
                        if (!cancelled) setOpenStatus({
                            kind: "error",
                            message: cause instanceof Error ? cause.message : "Could not open song.",
                        });
                    }
                }
            } catch {
                if (!cancelled) setLibraryError("Could not load saved songs.");
            } finally {
                if (!cancelled) setLibraryLoading(false);
            }
        }

        void initialize();
        return () => { cancelled = true; };
    }, [libraryRequest]);

    async function replaceEditor(open: OpenEditor) {
        setOpenStatus({ kind: "pending", message: "Opening song…" });
        try {
            const next = await open();
            setEditor(next);
            setEditorVersion((version) => version + 1);
            setSaveStatus(null);
            setEditPrompt("");
            setEditStatus(null);
            setOpenStatus(null);
        } catch (cause) {
            setOpenStatus({
                kind: "error",
                message: cause instanceof Error ? cause.message : "Could not open song.",
            });
        }
    }

    function requestReplacement(open: OpenEditor) {
        if (replacementBusy) return;
        if (isUnsaved) {
            setSaveStatus(null);
            setReplacement({ run: () => replaceEditor(open) });
        } else {
            void replaceEditor(open);
        }
    }

    function addSongToLibrary(saved: SongSummary) {
        setLibrarySongs((current) => [
            saved,
            ...current.filter(({ id }) => id !== saved.id),
        ]);
    }

    async function startGeneration(
        prompt: string,
        provider: GenerationProvider,
        bpm?: number,
        discardedSong?: Song,
    ) {
        setGenerationPrompt("");
        setGenerationStatus({ kind: "pending", message: "Generating and saving your Song…" });
        try {
            const generated = await generateSong(prompt, provider, bpm);
            addSongToLibrary({ id: generated.id, name: generated.name });
            setGenerationStatus({ kind: "success", message: `Song ready at ${generated.bpm} BPM: “${generated.name}”.` });
            setGeneratedToOpen({ song: generated, discardedSong });
        } catch (cause) {
            const message = cause instanceof Error ? cause.message : "Could not generate a Song.";
            setGenerationStatus({
                kind: "error",
                message: provider === "ollama" ? message : "Could not generate a Song. Try again.",
            });
        }
    }

    function requestGeneration() {
        if (replacementBusy || !generationPrompt.trim() || invalidGenerationBpm) return;
        const prompt = generationPrompt;
        const provider = generationProvider;
        if (isUnsaved) {
            setSaveStatus(null);
            setReplacement({ run: (save) => startGeneration(prompt, provider, generationBpm, save ? undefined : song) });
        } else {
            void startGeneration(prompt, provider, generationBpm);
        }
    }

    async function startImageGeneration(
        image: File,
        discardedSong?: Song,
    ) {
        setImageInterpretation(null);
        setGenerationStatus({ kind: "pending", message: "Interpreting the image and generating your Song…" });
        try {
            const result = await generateSongFromImage(image);
            addSongToLibrary({ id: result.song.id, name: result.song.name });
            setImageInterpretation({
                description: result.description,
                feeling: result.feeling,
                musicPrompt: result.musicPrompt,
            });
            setGenerationStatus({ kind: "success", message: `Song ready and saved: “${result.song.name}”.` });
            setImageFile(null);
            setGeneratedToOpen({ song: result.song, discardedSong });
        } catch (cause) {
            setGenerationStatus({
                kind: "error",
                message: cause instanceof Error ? cause.message : "Could not create a Song from this image.",
            });
        }
    }

    function requestImageGeneration() {
        if (replacementBusy || !imageFile) return;
        const image = imageFile;
        if (isUnsaved) {
            setSaveStatus(null);
            setReplacement({ run: (save) => startImageGeneration(image, save ? undefined : song) });
        } else {
            void startImageGeneration(image);
        }
    }

    async function requestSongEdit() {
        if (replacementBusy || !song || !editPrompt.trim()) return;
        const prompt = editPrompt.trim();

        const id = !savedId || isUnsaved ? await saveCurrentSong() : savedId;
        if (!id) return;

        setEditStatus({ kind: "pending", message: `Editing “${song.name}”…` });
        try {
            const edited = await editSong(id, prompt);
            setEditor({
                song: edited,
                saved: { id: edited.id, song: edited },
            });
            setEditorVersion((version) => version + 1);
            addSongToLibrary({ id: edited.id, name: edited.name });
            setEditPrompt("");
            setEditStatus({ kind: "success", message: `Song updated: “${edited.name}”.` });
        } catch (cause) {
            setEditStatus({
                kind: "error",
                message: cause instanceof Error ? cause.message : "Could not edit this Song. Try again.",
            });
        }
    }

    async function saveCurrentSong(): Promise<string | null> {
        if (!song || busy) return null;
        const { name } = song;
        setSaveStatus({ kind: "pending", message: `Saving “${name}”…` });
        try {
            const saved = await saveSong(song, savedId);
            setEditor((current) => current && {
                ...current,
                saved: { id: saved.id, song },
            });
            addSongToLibrary(saved);
            setSaveStatus({ kind: "success", message: `Song saved: ${name}.` });
            return saved.id;
        } catch {
            setSaveStatus({ kind: "error", message: `Could not save “${name}”. Try again.` });
            return null;
        }
    }

    async function confirmReplacement(save: boolean) {
        if (!replacement || busy) return;
        if (save && !await saveCurrentSong()) return;
        const action = replacement;
        setReplacement(null);
        await action.run(save);
    }

    useEffect(() => {
        if (!generatedToOpen || busy) return;
        // Wait for the current editor state to commit before deciding whether to protect new edits.
        const timer = window.setTimeout(() => {
            const open = () => ({
                song: generatedToOpen.song,
                saved: { id: generatedToOpen.song.id, song: generatedToOpen.song },
            });
            if (isUnsaved && editor?.song !== generatedToOpen.discardedSong) {
                setSaveStatus(null);
                setReplacement({ run: () => replaceEditor(open) });
            } else {
                void replaceEditor(open);
            }
            setGeneratedToOpen(null);
        }, 0);
        return () => window.clearTimeout(timer);
    }, [generatedToOpen, busy, isUnsaved, editor]);

    function editTracks(edit: (tracks: readonly SoundTrack[]) => readonly SoundTrack[]) {
        setEditor((current) => current && {
            ...current,
            song: { ...current.song, tracks: edit(current.song.tracks) },
        });
    }

    function addTrack() {
        editTracks((tracks) => [...tracks, createPianoTrack(tracks)]);
    }

    function editTrack(trackId: string, edit: (track: SoundTrack) => SoundTrack) {
        editTracks((tracks) => tracks.map((track) => track.id === trackId ? edit(track) : track));
    }

    function editTrackBlocks(trackId: string, edit: (blocks: readonly SoundBlock[]) => readonly SoundBlock[]) {
        editTrack(trackId, (track) => ({ ...track, blocks: edit(track.blocks) }));
    }

    function changeInstrument(trackId: string, instrument: SoundTrack["instrument"]) {
        editTrack(trackId, (track) => ({ ...track, instrument }));
    }

    function addBlock(trackId: string, note: string) {
        const loopBeats = song?.loopBeats;
        if (loopBeats === undefined) return;
        editTrackBlocks(trackId, (blocks) => {
            const ids = new Set(blocks.map(({ id }) => id));
            let index = blocks.length;
            while (ids.has(`added-note-${index}`)) index++;
            // Start new notes at zero so they can be dragged into place immediately.
            return [...blocks, {
                id: `added-note-${index}`,
                note,
                startBeat: 0,
                durationBeats: Math.min(1, loopBeats),
            }];
        });
    }

    function changeBlockNote(trackId: string, blockId: string, note: string) {
        editTrackBlocks(trackId, (blocks) => blocks.map((block) =>
            block.id === blockId ? { ...block, note } : block));
    }

    function changeBlockTiming(trackId: string, blockId: string, startBeat: number, durationBeats: number) {
        editTrackBlocks(trackId, (blocks) => blocks.map((block) =>
            block.id === blockId ? { ...block, startBeat, durationBeats } : block));
    }

    return (
        <main style={{ padding: "2rem", fontFamily: "sans-serif" }}>

            <Box component="section" sx={{ mt: 4}}>
                <Typography variant="h4" component="h2" sx={{ mb: 2 }}>
                    Music timeline experiment
                </Typography>
                <Stack direction="row" useFlexGap spacing={2} sx={{ flexWrap: "wrap", alignItems: "center", mb: 2 }}>
                    <TextField
                        select
                        size="small"
                        label="Song"
                        value={savedId ?? ""}
                        disabled={replacementBusy || librarySongs.length === 0}
                        onChange={(event) => {
                            const id = event.target.value;
                            if (id !== savedId) requestReplacement(() => loadSavedEditor(id));
                        }}
                        sx={{ width: "min(100%, 250px)" }}
                    >
                        {librarySongs.map(({ id, name }) => (
                            <MenuItem key={id} value={id}>{name}</MenuItem>
                        ))}
                    </TextField>
                    <Button disabled={replacementBusy} onClick={() => requestReplacement(() => ({
                        song: {
                            name: `Untitled song ${nextUntitled.current++}`,
                            bpm: DEFAULT_BPM,
                            loopBeats: 16,
                            tracks: [createPianoTrack([])],
                        },
                    }))}>New song</Button>
                    <Button disabled={!song || busy} onClick={() => void saveCurrentSong()}>
                        Save song
                    </Button>
                    <Button disabled={replacementBusy} onClick={() => fileInput.current?.click()}>Upload MIDI</Button>
                    <input
                        ref={fileInput}
                        type="file"
                        accept=".mid,.midi,audio/midi,audio/x-midi"
                        hidden
                        onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = "";
                            if (file) requestReplacement(async () => importMidi(await file.arrayBuffer(), file.name));
                        }}
                    />
                </Stack>
                <Stack direction="row" useFlexGap spacing={2} sx={{ alignItems: "flex-start", flexWrap: "wrap", mb: 2 }}>
                    <TextField
                        multiline
                        minRows={2}
                        size="small"
                        label="Generation prompt"
                        placeholder="Create a happy song"
                        value={generationPrompt}
                        onChange={(event) => setGenerationPrompt(event.target.value)}
                        sx={{ width: "min(100%, 450px)" }}
                    />
                    <TextField
                        select
                        size="small"
                        label="Provider"
                        value={generationProvider}
                        disabled={replacementBusy}
                        onChange={(event) => setGenerationProvider(event.target.value as GenerationProvider)}
                        sx={{ width: "min(100%, 180px)" }}
                    >
                        <MenuItem value="ollama">Ollama</MenuItem>
                        <MenuItem value="openai">OpenAI</MenuItem>
                    </TextField>
                    <TextField
                        label="Generation BPM"
                        placeholder="Auto"
                        type="number"
                        size="small"
                        value={generationTempo}
                        error={invalidGenerationBpm}
                        helperText={invalidGenerationBpm ? `Enter ${MIN_BPM}–${MAX_BPM} BPM` : undefined}
                        disabled={replacementBusy}
                        onChange={(event) => setGenerationTempo(event.target.value)}
                        slotProps={{ htmlInput: { min: MIN_BPM, max: MAX_BPM, step: "any" }, inputLabel: { shrink: true } }}
                        sx={{ width: "min(100%, 150px)" }}
                    />
                    <Button
                        variant="contained"
                        disabled={replacementBusy || !generationPrompt.trim() || invalidGenerationBpm}
                        onClick={requestGeneration}
                    >Generate</Button>
                </Stack>
                {generationStatus && (
                    <Alert severity={generationStatus.kind === "pending" ? "info" : generationStatus.kind} sx={{ mb: 2 }}>
                        {generationStatus.message}
                    </Alert>
                )}
                <Stack direction="row" useFlexGap spacing={2} sx={{ alignItems: "center", flexWrap: "wrap", mb: 2 }}>
                    <Button
                        variant="outlined"
                        disabled={replacementBusy}
                        onClick={() => imageInput.current?.click()}
                    >{imageFile ? "Choose another image" : "Choose image"}</Button>
                    <input
                        ref={imageInput}
                        type="file"
                        accept="image/jpeg,image/png,image/gif,image/webp,.jpg,.jpeg,.png,.gif,.webp"
                        hidden
                        onChange={(event) => {
                            const file = event.target.files?.[0] ?? null;
                            event.target.value = "";
                            setImageFile(file);
                            setImageInterpretation(null);
                        }}
                    />
                    {imageFile && <Typography variant="body2">{imageFile.name}</Typography>}
                    <Button
                        variant="contained"
                        disabled={replacementBusy || !imageFile}
                        onClick={requestImageGeneration}
                    >Create song from image</Button>
                    <Typography variant="caption" color="text.secondary">JPEG, PNG, GIF or WebP · up to 10 MB</Typography>
                </Stack>
                {imageInterpretation && (
                    <Alert severity="info" sx={{ mb: 2 }}>
                        <Typography variant="subtitle2">Image interpretation</Typography>
                        <Typography variant="body2"><strong>Meaning:</strong> {imageInterpretation.description}</Typography>
                        <Typography variant="body2"><strong>Feeling:</strong> {imageInterpretation.feeling}</Typography>
                        <Typography variant="body2"><strong>Music direction:</strong> {imageInterpretation.musicPrompt}</Typography>
                    </Alert>
                )}
                <Stack direction="row" useFlexGap spacing={2} sx={{ alignItems: "flex-start", flexWrap: "wrap", mb: 2 }}>
                    <TextField
                        multiline
                        minRows={2}
                        size="small"
                        label="Edit current song"
                        placeholder="Add a piano melody and keep the drums unchanged"
                        value={editPrompt}
                        slotProps={{ htmlInput: { maxLength: 500 } }}
                        disabled={!song || replacementBusy}
                        onChange={(event) => setEditPrompt(event.target.value)}
                        sx={{ width: "min(100%, 450px)" }}
                    />
                    <Button
                        variant="contained"
                        disabled={!song || replacementBusy || !editPrompt.trim()}
                        onClick={() => void requestSongEdit()}
                    >Edit song</Button>
                </Stack>
                {editStatus && (
                    <Alert severity={editStatus.kind === "pending" ? "info" : editStatus.kind} sx={{ mb: 2 }}>
                        {editStatus.message}
                    </Alert>
                )}
                {libraryLoading && <Typography role="status" sx={{ mb: 2 }}>Loading saved songs…</Typography>}
                {libraryError && (
                    <Alert severity="error" sx={{ mb: 2 }} action={
                        <Button color="inherit" disabled={replacementBusy} onClick={() => {
                            setLibraryError("");
                            setLibraryLoading(true);
                            setLibraryRequest({ openFirst: !editor });
                        }}>Retry</Button>
                    }>{libraryError}</Alert>
                )}
                {!libraryLoading && !libraryError && librarySongs.length === 0 && (
                    <Typography sx={{ mb: 2 }}>No saved songs yet.</Typography>
                )}
                {openStatus && (
                    <Alert severity={openStatus.kind === "pending" ? "info" : openStatus.kind} sx={{ mb: 2 }}>
                        {openStatus.message}
                    </Alert>
                )}
                {isUnsaved && <Typography role="status" sx={{ mb: 2 }}>
                    {savedId ? "Unsaved changes" : `${song?.name} · Unsaved changes`}
                </Typography>}
                {saveStatus && !replacement && (
                    <Alert severity={saveStatus.kind === "pending" ? "info" : saveStatus.kind} sx={{ mb: 2 }}>
                        {saveStatus.message}
                    </Alert>
                )}
                {editor?.notice && <Alert severity="info" sx={{ mb: 2 }}>{editor.notice}</Alert>}
                {song && (
                    <Box inert={isOpening}>
                        <SoundTimeline
                            key={editorVersion}
                            tracks={song.tracks}
                            loopBeats={song.loopBeats}
                            bpm={song.bpm}
                            timeSignature={song.timeSignature}
                            metronomeEnabled={metronomeEnabled}
                            onMetronomeChange={setMetronomeEnabled}
                            onBpmChange={(bpm) => setEditor((current) => current && {
                                ...current, song: { ...current.song, bpm },
                            })}
                            onTrackAdd={addTrack}
                            onInstrumentChange={changeInstrument}
                            onBlockAdd={addBlock}
                            onBlockNoteChange={changeBlockNote}
                            onBlockTimingChange={changeBlockTiming}
                        />
                    </Box>
                )}
            </Box>
            <Dialog
                open={Boolean(replacement)}
                onClose={() => { if (!busy) setReplacement(null); }}
                aria-labelledby="unsaved-song-title"
            >
                <DialogTitle id="unsaved-song-title">Unsaved changes</DialogTitle>
                <DialogContent>
                    <Typography>Save changes to “{song?.name}” before continuing?</Typography>
                    {saveStatus && (
                        <Alert severity={saveStatus.kind === "pending" ? "info" : saveStatus.kind} sx={{ mt: 2 }}>
                            {saveStatus.message}
                        </Alert>
                    )}
                </DialogContent>
                <DialogActions>
                    <Button disabled={busy} onClick={() => setReplacement(null)}>Cancel</Button>
                    <Button disabled={busy} onClick={() => void confirmReplacement(false)}>Discard</Button>
                    <Button disabled={busy} onClick={() => void confirmReplacement(true)}>Save</Button>
                </DialogActions>
            </Dialog>
        </main>
    );
}
