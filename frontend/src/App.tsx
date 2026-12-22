import ArrowForwardIcon from "@mui/icons-material/ArrowForward";
import CloseIcon from "@mui/icons-material/Close";
import {
    Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle,
    IconButton, InputAdornment, MenuItem, Stack, TextField, Typography,
} from "@mui/material";
import { useCallback, useEffect, useRef, useState } from "react";
import melody from "./assets/melody.svg";
import "./studio.css";
import SoundTimeline from "./SoundTimeline";
import SavedSongPicker from "./SavedSongPicker";
import type { SoundBlock, SoundTrack } from "./SoundTimeline";
import type { Song } from "./song";
import { describeSongChanges } from "./songChanges";
import { importMidi } from "./importMidi";
import { deleteSong, generateSong, listSongs, loadSong, reviseSong, saveSong } from "./songApi";
import type { ChatTurn, GenerationProvider, SavedSong, SongChat, SongSummary } from "./songApi";

type OperationStatus = { kind: "pending" | "success" | "error"; message: string };
type Editor = { song: Song; chat?: SongChat; saved?: { id: string; tracks: Song["tracks"]; chat?: SongChat } };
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
        return { song, chat: song.chat, saved: { id, tracks: song.tracks, chat: song.chat } };
    } catch {
        throw new Error("Could not open this song. Select it again to retry.");
    }
}

export default function App() {
    const [editor, setEditor] = useState<Editor | null>(null);
    const [editorVersion, setEditorVersion] = useState(0);
    const [librarySongs, setLibrarySongs] = useState<SongSummary[]>([]);
    const [libraryLoading, setLibraryLoading] = useState(true);
    const [libraryError, setLibraryError] = useState("");
    const [libraryRequest, setLibraryRequest] = useState({ openFirst: true });
    const [openStatus, setOpenStatus] = useState<OperationStatus | null>(null);
    const [saveStatus, setSaveStatus] = useState<OperationStatus | null>(null);
    const [deleteTarget, setDeleteTarget] = useState<SongSummary | null>(null);
    const [deleteStatus, setDeleteStatus] = useState<OperationStatus | null>(null);
    const [screen, setScreen] = useState<"chat" | "studio">("studio");
    const [songName, setSongName] = useState("");
    const [nameDraft, setNameDraft] = useState("");
    const [generationPrompt, setGenerationPrompt] = useState("");
    const [chatTurns, setChatTurns] = useState<ChatTurn[]>([]);
    const [generationProvider, setGenerationProvider] = useState<GenerationProvider>("ollama");
    const [generationStatus, setGenerationStatus] = useState<OperationStatus | null>(null);
    const [chatSong, setChatSong] = useState<SavedSong | null>(null);
    const [generatedToOpen, setGeneratedToOpen] = useState<{
        song: SavedSong;
        chat: SongChat;
        isRevision: boolean;
        replaceableTracks?: Song["tracks"];
    } | null>(null);
    const [replacement, setReplacement] = useState<ProtectedAction | null>(null);
    const fileInput = useRef<HTMLInputElement>(null);
    const nextUntitled = useRef(1);
    const song = editor?.song;
    const savedId = editor?.saved?.id;
    const hasUnsavedTracks = Boolean(editor && song?.tracks !== editor.saved?.tracks);
    const isUnsaved = hasUnsavedTracks || Boolean(editor?.chat && editor.chat !== editor.saved?.chat);
    const isOpening = libraryLoading || openStatus?.kind === "pending";
    const isDeleting = deleteStatus?.kind === "pending";
    const busy = isOpening || saveStatus?.kind === "pending" || isDeleting;
    const isGenerating = generationStatus?.kind === "pending";
    const replacementBusy = busy || isGenerating || generatedToOpen !== null;
    const revisionUnavailable = chatSong !== null && chatSong.id !== savedId;

    const restoreChat = useCallback((next: Editor | null) => {
        const chat = next?.chat;
        setSongName(chat?.memoryName ?? "");
        setNameDraft("");
        setGenerationPrompt("");
        setChatTurns(chat?.turns ?? []);
        setGenerationStatus(null);
        setChatSong(chat && next?.saved ? { ...next.song, id: next.saved.id } : null);
        if (chat) setGenerationProvider(chat.provider);
    }, []);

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
                        if (!cancelled) {
                            setEditor(first);
                            restoreChat(first);
                        }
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
    }, [libraryRequest, restoreChat]);

    async function replaceEditor(open: OpenEditor, showStudio = true) {
        setOpenStatus({ kind: "pending", message: "Opening song…" });
        try {
            const next = await open();
            setEditor(next);
            if (showStudio) {
                if (!chatSong || next.saved?.id !== chatSong.id) restoreChat(next);
                setScreen("studio");
            }
            setEditorVersion((version) => version + 1);
            setSaveStatus(null);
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

    async function confirmDeleteSong() {
        if (!deleteTarget || replacementBusy) return;
        const { id, name } = deleteTarget;
        setDeleteStatus({ kind: "pending", message: `Deleting “${name}”…` });
        try {
            await deleteSong(id);
            setLibrarySongs((songs) => songs.filter((item) => item.id !== id));
            if (savedId === id) {
                setEditor(null);
                setOpenStatus(null);
                setSaveStatus(null);
                restoreChat(null);
            } else if (chatSong?.id === id) {
                restoreChat(editor);
            }
            setDeleteTarget(null);
            setDeleteStatus({ kind: "success", message: `Deleted “${name}”.` });
        } catch {
            setDeleteStatus({ kind: "error", message: `Could not delete “${name}”. Try again.` });
        }
    }

    async function startGeneration(
        description: string,
        provider: GenerationProvider,
        discardedTracks?: Song["tracks"],
    ) {
        const source = chatSong && savedId === chatSong.id ? song : undefined;
        if (chatSong && !source) return;
        const prompt = chatSong ? description : `Title: ${songName}. ${description}`;
        const last = chatTurns.at(-1);
        const turns = last?.description === description && !last.reply ? chatTurns : [...chatTurns, { description }];
        setChatTurns(turns);
        setGenerationPrompt("");
        setGenerationStatus({
            kind: "pending",
            message: chatSong ? "Revising your Song…" : "Generating and saving your Song…",
        });
        try {
            const generated = source && chatSong
                ? { ...await reviseSong(prompt, provider, source), id: chatSong.id }
                : await generateSong(prompt, provider);
            const changes = source ? describeSongChanges(source, generated) : [];
            const reply = !source ? `I made “${generated.name}”. Let’s keep working on your song.`
                : changes.length ? `${changes.join(" ")} Give it a listen and tell me what you think!`
                    : "I couldn’t find any musical changes from the previous version.";
            const completedTurns = [...turns.slice(0, -1), { description, reply }];
            setChatTurns(completedTurns);
            setChatSong(generated);
            if (!source) addSongToLibrary({ id: generated.id, name: generated.name });
            setGenerationStatus({
                kind: "success",
                message: source
                    ? `Your revision is ready. Save to update “${generated.name}”.`
                    : `Song ready and saved: “${generated.name}”.`,
            });
            setGeneratedToOpen({
                song: generated,
                chat: { memoryName: songName, turns: completedTurns, provider },
                isRevision: Boolean(source),
                replaceableTracks: source?.tracks ?? discardedTracks,
            });
        } catch (cause) {
            const message = cause instanceof Error ? cause.message : "Could not generate a Song.";
            setGenerationPrompt(description);
            setGenerationStatus({
                kind: "error",
                message: provider === "ollama" ? message : "Could not generate a Song. Try again.",
            });
        }
    }

    function requestGeneration() {
        const description = generationPrompt.trim();
        if (replacementBusy || revisionUnavailable || !description) return;
        const provider = generationProvider;
        if (!chatSong && isUnsaved) {
            setSaveStatus(null);
            setReplacement({ run: (save) => startGeneration(description, provider, save ? undefined : song?.tracks) });
        } else {
            void startGeneration(description, provider);
        }
    }

    async function saveCurrentSong(): Promise<boolean> {
        if (!editor || !song || busy || isGenerating) return false;
        const { name } = song;
        const chat = chatSong && savedId === chatSong.id
            ? { memoryName: songName, provider: generationProvider, turns: chatTurns }
            : editor.chat;
        setSaveStatus({ kind: "pending", message: `Saving “${name}”…` });
        try {
            const saved = await saveSong(song, savedId, chat);
            setEditor((current) => current && {
                ...current,
                chat: saved.chat,
                saved: { id: saved.id, tracks: song.tracks, chat: saved.chat },
            });
            addSongToLibrary(saved);
            setSaveStatus({ kind: "success", message: chat ? `Saved “${name}” and its chat.` : `Saved “${name}”.` });
            return true;
        } catch {
            setSaveStatus({ kind: "error", message: `Could not save “${name}”. Try again.` });
            return false;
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
                chat: generatedToOpen.chat,
                saved: generatedToOpen.isRevision && editor?.saved?.id === generatedToOpen.song.id
                    ? editor.saved
                    : { id: generatedToOpen.song.id, tracks: generatedToOpen.song.tracks },
            });
            if (hasUnsavedTracks && editor?.song.tracks !== generatedToOpen.replaceableTracks) {
                setSaveStatus(null);
                setReplacement({ run: () => replaceEditor(open, false) });
            } else {
                void replaceEditor(open, false);
            }
            setGeneratedToOpen(null);
        }, 0);
        return () => window.clearTimeout(timer);
    }, [generatedToOpen, busy, hasUnsavedTracks, editor]);

    function editTracks(edit: (tracks: readonly SoundTrack[]) => readonly SoundTrack[]) {
        setEditor((current) => current && {
            ...current,
            song: { ...current.song, tracks: edit(current.song.tracks) },
        });
    }

    function addTrack() {
        editTracks((tracks) => [...tracks, createPianoTrack(tracks)]);
    }

    function deleteTrack(trackId: string) {
        editTracks((tracks) => tracks.length > 1 ? tracks.filter(({ id }) => id !== trackId) : tracks);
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
        const loopSeconds = song?.loopSeconds;
        if (loopSeconds === undefined) return;
        editTrackBlocks(trackId, (blocks) => {
            const ids = new Set(blocks.map(({ id }) => id));
            let index = blocks.length;
            while (ids.has(`added-note-${index}`)) index++;
            // Start new notes at zero so they can be dragged into place immediately.
            return [...blocks, {
                id: `added-note-${index}`,
                note,
                start: 0,
                duration: Math.min(0.5, loopSeconds),
            }];
        });
    }

    function changeBlockNote(trackId: string, blockId: string, note: string) {
        editTrackBlocks(trackId, (blocks) => blocks.map((block) =>
            block.id === blockId ? { ...block, note } : block));
    }

    function changeBlockTiming(trackId: string, blockId: string, start: number, duration: number) {
        editTrackBlocks(trackId, (blocks) => blocks.map((block) =>
            block.id === blockId ? { ...block, start, duration } : block));
    }

    function deleteBlock(trackId: string, blockId: string) {
        editTrackBlocks(trackId, (blocks) => blocks.filter(({ id }) => id !== blockId));
    }

    function startNewMemory() {
        setSongName("");
        setNameDraft("");
        setGenerationPrompt("");
        setChatTurns([]);
        setGenerationStatus(null);
        setChatSong(null);
    }

    const Brand = screen === "chat" ? "button" : "span";

    return (
        <main className="studio-app">
            <header className="studio-header">
                <Brand
                    className="studio-brand"
                    role={screen === "studio" ? "img" : undefined}
                    type={screen === "chat" ? "button" : undefined}
                    aria-label={screen === "chat" ? "AnyBeat · Go to Song Studio" : "AnyBeat"}
                    onClick={screen === "chat" ? () => setScreen("studio") : undefined}
                >
                    <img src={melody} alt="" />
                    <span>nyBeat</span>
                </Brand>
                {screen === "chat" && (
                    <IconButton
                        className="melody-close"
                        aria-label="Close chat"
                        title="Close chat"
                        onClick={() => setScreen("studio")}
                    >
                        <CloseIcon />
                    </IconButton>
                )}
                <span className="studio-header-title">{screen === "chat" ? "A new memory" : "Song studio"}</span>
                {screen === "studio" && (
                    <Button className="studio-save" variant="contained" disabled={!song || replacementBusy} onClick={() => void saveCurrentSong()}>
                        Save
                    </Button>
                )}
            </header>
            {screen === "chat" ? (
                <section className="studio-content melody-chat" aria-labelledby="melody-title">
                    <div className="melody-intro">
                        <img src={melody} alt="Melody" />
                        <div>
                            <h1 id="melody-title">A little chat with Melody.</h1>
                            <p>Let’s create your memory song together!</p>
                        </div>
                    </div>
                    <div className="melody-messages" aria-live="polite">
                        <p className="melody-bubble">First, let’s give your memory a name. What would you like to call it?</p>
                        {songName && (
                            <>
                                <p className="melody-bubble melody-reply">{songName}</p>
                                <p className="melody-bubble">What should “{songName}” sound like? Tell me about the mood, the instruments, or the memory behind it.</p>
                            </>
                        )}
                        {chatTurns.map(({ description, reply }, index) => (
                            <div key={index} className="melody-turn">
                                <p className="melody-bubble melody-reply">{description}</p>
                                {reply && <p className="melody-bubble">{reply}</p>}
                            </div>
                        ))}
                        {generationStatus && generationStatus.kind !== "success" && (
                            <Alert severity={generationStatus.kind === "pending" ? "info" : generationStatus.kind}>
                                {generationStatus.message}
                            </Alert>
                        )}
                        {saveStatus && !replacement && (
                            <Alert severity={saveStatus.kind === "pending" ? "info" : saveStatus.kind}>{saveStatus.message}</Alert>
                        )}
                    </div>
                    <div className="melody-composer-area">
                        <form className={songName ? "melody-composer melody-composer-prompt" : "melody-composer"} onSubmit={(event) => {
                            event.preventDefault();
                            if (songName) {
                                requestGeneration();
                            } else if (nameDraft.trim()) {
                                setSongName(nameDraft.trim());
                            }
                        }}>
                            {songName ? (
                                <TextField
                                    key="description"
                                    autoFocus={!chatSong}
                                    fullWidth
                                    multiline
                                    minRows={2}
                                    label={chatSong ? "Keep working on your song" : "What should it sound like?"}
                                    placeholder={chatSong ? "Make the drums softer and keep the piano melody" : "A soft piano melody with a warm, nostalgic mood"}
                                    value={generationPrompt}
                                    disabled={replacementBusy}
                                    onChange={(event) => setGenerationPrompt(event.target.value)}
                                    slotProps={{
                                        input: {
                                            endAdornment: (
                                                <InputAdornment position="end">
                                                    <Button
                                                        type="submit"
                                                        variant="contained"
                                                        endIcon={<ArrowForwardIcon />}
                                                        disabled={replacementBusy || revisionUnavailable || !generationPrompt.trim()}
                                                    >Generate</Button>
                                                </InputAdornment>
                                            ),
                                        },
                                        htmlInput: { maxLength: chatSong ? 500 : 490 - songName.length },
                                    }}
                                />
                            ) : (
                                <div className="melody-actions">
                                    <TextField
                                        key="name"
                                        fullWidth
                                        label="What shall we call your song?"
                                        value={nameDraft}
                                        onChange={(event) => setNameDraft(event.target.value)}
                                        slotProps={{ htmlInput: { maxLength: 80 } }}
                                    />
                                    <Button type="submit" variant="contained" disabled={!nameDraft.trim()} aria-label="Send song name">
                                        <ArrowForwardIcon />
                                    </Button>
                                </div>
                            )}
                        </form>
                        {songName && (
                            <div className="melody-toolbar">
                                <TextField
                                    select
                                    size="small"
                                    label="Provider"
                                    value={generationProvider}
                                    disabled={replacementBusy}
                                    onChange={(event) => setGenerationProvider(event.target.value as GenerationProvider)}
                                    sx={{ minWidth: 130 }}
                                >
                                    <MenuItem value="ollama">Ollama</MenuItem>
                                    <MenuItem value="openai">OpenAI</MenuItem>
                                </TextField>
                                {chatSong && (
                                    <div className="melody-actions melody-navigation">
                                    <Button variant="outlined" disabled={replacementBusy} onClick={startNewMemory}>New memory</Button>
                                    <Button variant="contained" disabled={replacementBusy} onClick={() => {
                                            if (savedId === chatSong.id) setScreen("studio");
                                            else requestReplacement(() => loadSavedEditor(chatSong.id));
                                        }}>Open in Song studio</Button>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                </section>
            ) : (
                <section className="studio-content studio-editor" aria-labelledby="studio-title">
                    <h1 id="studio-title">Your song, in layers.</h1>
                    <p className="studio-intro">Every sound has its own place. Select a note block to edit it.</p>
                    <Stack direction="row" useFlexGap spacing={1.5} sx={{ flexWrap: "wrap", alignItems: "center", mb: 3 }}>
                        <SavedSongPicker
                            songs={librarySongs}
                            selectedId={savedId}
                            disabled={replacementBusy}
                            onSelect={({ id }) => {
                                if (id !== savedId) requestReplacement(() => loadSavedEditor(id));
                            }}
                            onDelete={(target) => {
                                setDeleteStatus(null);
                                setDeleteTarget(target);
                            }}
                        />
                        <Button disabled={replacementBusy} onClick={() => requestReplacement(() => ({
                            song: {
                                name: `Untitled song ${nextUntitled.current++}`,
                                loopSeconds: 8,
                                tracks: [createPianoTrack([])],
                            },
                        }))}>New blank song</Button>
                        <Button disabled={replacementBusy} onClick={() => fileInput.current?.click()}>Upload MIDI</Button>
                        <input
                            ref={fileInput}
                            type="file"
                            accept=".mid,.midi,audio/midi,audio/x-midi"
                            hidden
                            onChange={(event) => {
                                const file = event.target.files?.[0];
                                event.target.value = "";
                                if (file) requestReplacement(async () => ({
                                    song: importMidi(await file.arrayBuffer(), file.name),
                                }));
                            }}
                        />
                    </Stack>
                    {generationStatus && !saveStatus && (
                        <Alert severity={generationStatus.kind === "pending" ? "info" : generationStatus.kind} sx={{ mb: 2 }}>
                            {generationStatus.message}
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
                    {deleteStatus?.kind === "success" && (
                        <Alert severity="success" onClose={() => setDeleteStatus(null)} sx={{ mb: 2 }}>
                            {deleteStatus.message}
                        </Alert>
                    )}
                    {song && (
                        <Box inert={isOpening || isGenerating}>
                            <h2 className="studio-eyebrow">Song timeline</h2>
                            <div className="studio-timeline">
                                <div className="studio-song-heading">
                                    <h3 className="studio-song-name">{song.name}</h3>
                                    <p className="studio-tip">Drag a note block to move it. Drag either edge to change how long it plays.</p>
                                </div>
                                <SoundTimeline
                                    key={editorVersion}
                                    tracks={song.tracks}
                                    loopSeconds={song.loopSeconds}
                                    onTrackAdd={addTrack}
                                    onTrackDelete={deleteTrack}
                                    onInstrumentChange={changeInstrument}
                                    onTrackVolumeChange={(id, volume) => editTrack(id, (track) => ({ ...track, volume }))}
                                    onBlockAdd={addBlock}
                                    onBlockDelete={deleteBlock}
                                    onBlockNoteChange={changeBlockNote}
                                    onBlockTimingChange={changeBlockTiming}
                                />
                            </div>
                        </Box>
                    )}
                    <IconButton className="melody-launcher" aria-label="Chat with Melody" onClick={() => setScreen("chat")} disableRipple>
                        <span className="melody-launcher-bubble" aria-hidden="true">
                            Hi, I’m Melody! Let’s work on your song.
                        </span>
                        <img src={melody} alt="" />
                    </IconButton>
                </section>
            )}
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
            <Dialog
                open={deleteTarget !== null}
                onClose={() => { if (!isDeleting) setDeleteTarget(null); }}
                aria-labelledby="delete-song-title"
                aria-describedby="delete-song-description"
            >
                <DialogTitle id="delete-song-title">Delete saved Song?</DialogTitle>
                <DialogContent>
                    <Typography id="delete-song-description">
                        “{deleteTarget?.name}” and its saved chat will be permanently deleted.
                    </Typography>
                    {deleteStatus?.kind === "error" && (
                        <Alert severity="error" sx={{ mt: 2 }}>{deleteStatus.message}</Alert>
                    )}
                </DialogContent>
                <DialogActions>
                    <Button autoFocus disabled={isDeleting} onClick={() => setDeleteTarget(null)}>Cancel</Button>
                    <Button color="error" variant="contained" disabled={isDeleting} onClick={() => void confirmDeleteSong()}>
                        {isDeleting ? "Deleting…" : "Delete Song"}
                    </Button>
                </DialogActions>
            </Dialog>
        </main>
    );
}
