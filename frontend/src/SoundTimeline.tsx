import AddIcon from "@mui/icons-material/Add";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import PauseIcon from "@mui/icons-material/Pause";
import ReplayIcon from "@mui/icons-material/Replay";
import { Alert, Autocomplete, Box, Button, FormControlLabel, IconButton, Stack, Switch, TextField, Typography } from "@mui/material";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import NoteDialog from "./NoteDialog";
import DraggableSoundBlock from "./DraggableSoundBlock";
import { createTimelineAudio } from "./timelineAudio";
import { instruments, midiNoteName, midiNoteNumber } from "./generalMidi";
import type { Instrument } from "./generalMidi";
import { BEAT_STEP, DEFAULT_TIME_SIGNATURE, MAX_BPM, MIN_BPM, meterBeatLength, secondsToBeats } from "./song";
import type { TimeSignature } from "./song";

const instrumentOptions = [...instruments.keys()];
const playheadPosition = "var(--seek-preview, var(--seek-position, var(--playhead-position, 0%)))";

// One note block. Its start and duration are measured in beats relative to the loop.
// The note is written as a pitch such as C4.
export type SoundBlock = {
    id: string;
    startBeat: number;
    durationBeats: number;
    note: string;
    velocity?: number;
};

// A track groups blocks that share one instrument.
export type SoundTrack = {
    id: string;
    name: string;
    instrument: Instrument;
    blocks: readonly SoundBlock[];
};

type SoundTimelineProps = {
    tracks: readonly SoundTrack[];
    loopBeats: number;
    bpm: number;
    timeSignature?: TimeSignature;
    onBpmChange: (bpm: number) => void;
    metronomeEnabled: boolean;
    onMetronomeChange: (enabled: boolean) => void;
    onTrackAdd: () => void;
    onInstrumentChange: (trackId: string, instrument: Instrument) => void;
    onBlockAdd: (trackId: string, note: string) => void;
    onBlockNoteChange: (trackId: string, blockId: string, note: string) => void;
    onBlockTimingChange: (trackId: string, blockId: string, startBeat: number, durationBeats: number) => void;
};

type PlaybackStatus = "starting" | "playing" | "pausing" | "paused";

type PlaybackSession = {
    trackId: string | null;
    status: PlaybackStatus;
    tracks: readonly SoundTrack[];
    bpm: number;
    audio: ReturnType<typeof createTimelineAudio>;
    frame: number;
    pausedAt: number;
    dispose: () => void;
};

// Prepare the same note timings for the track display and the audio scheduler.
function layoutBlocks(blocks: readonly SoundBlock[], loopBeats: number) {
    // Each entry is the time when a lane becomes available again.
    const laneEnds: number[] = [];
    const notes = blocks
        // Ignore blocks that cannot start or sound within the loop.
        .filter(({ startBeat, durationBeats }) =>
            Number.isFinite(startBeat) && startBeat >= 0 && startBeat < loopBeats &&
            Number.isFinite(durationBeats) && durationBeats > 0
        )
        // Place blocks in chronological order so each can reuse the first available lane.
        .sort((a, b) => a.startBeat - b.startBeat)
        .map((block) => {
            // Clip the block at the loop boundary so its held note fits within the loop.
            const durationBeats = Math.min(block.durationBeats, loopBeats - block.startBeat);
            // Find a lane whose previous block has already ended. If none is free, add a lane.
            const freeLane = laneEnds.findIndex((end) => end <= block.startBeat);
            const lane = freeLane === -1 ? laneEnds.length : freeLane;
            laneEnds[lane] = block.startBeat + durationBeats;
            return { ...block, durationBeats, lane };
        });

    // Keep one visible lane even when a track has no notes.
    return { notes, laneCount: Math.max(1, laneEnds.length) };
}

export default function SoundTimeline({
    tracks, loopBeats, bpm, timeSignature = DEFAULT_TIME_SIGNATURE, onBpmChange, metronomeEnabled, onMetronomeChange,
    onTrackAdd, onInstrumentChange, onBlockAdd, onBlockNoteChange, onBlockTimingChange,
}: SoundTimelineProps) {
    // The timeline element holds one CSS position inherited by all the playheads.
    const timeline = useRef<HTMLDivElement>(null);
    const playback = useRef<PlaybackSession | null>(null);
    const [active, setActive] = useState<Pick<PlaybackSession, "trackId" | "status" | "pausedAt"> | null>(null);
    const [seekPosition, setSeekPosition] = useState<number | null>(null);
    const seekDrag = useRef<{ pointerId: number; ruler: HTMLDivElement } | null>(null);
    const [noteTarget, setNoteTarget] = useState<{ trackId: string; blockId?: string } | null>(null);
    const noteTrack = tracks.find(({ id }) => id === noteTarget?.trackId);
    const isEditingDrumKit = noteTrack?.instrument === "drum-kit";
    const editedBlock = noteTrack?.blocks.find(({ id }) => id === noteTarget?.blockId);
    const [error, setError] = useState("");
    const [tempoDraft, setTempoDraft] = useState<string | null>(null);
    const mixStatus = active?.trackId === null ? active.status : "stopped";
    const editingLocked = active !== null && active.status !== "paused";

    const validLoop = Number.isFinite(loopBeats) && loopBeats > 0;
    const canSeek = validLoop && !editingLocked;
    const visibleSeek = canSeek ? seekPosition : null;
    const rulerPosition = visibleSeek ?? active?.pausedAt ?? 0;
    // Lay out each track's blocks before playback.
    const arrangedTracks = tracks.map((track) => ({
        ...track,
        ...layoutBlocks(track.blocks, validLoop ? loopBeats : 0),
    }));
    const beatWidth = validLoop ? 100 / loopBeats : 0;
    const meterBeat = meterBeatLength(timeSignature);
    const beatsPerBar = timeSignature.numerator;
    const meterBeats = loopBeats / meterBeat;
    // On longer Songs, show fewer labels while keeping their absolute beat numbers.
    const labelStride = meterBeats <= 32 ? 1 : beatsPerBar * Math.ceil(meterBeats / (32 * beatsPerBar));
    const ticks = validLoop
        ? Array.from({ length: Math.max(1, Math.ceil((meterBeats - 1e-9) / labelStride)) },
            (_, index) => index * labelStride)
        : [];
    const gridBeatWidth = beatWidth * meterBeat;
    const showBeatLines = meterBeats <= 64;
    const barLine = "linear-gradient(to right, rgba(127,127,127,0.55) 2px, transparent 2px)";
    const beatLine = "linear-gradient(to right, rgba(127,127,127,0.2) 1px, transparent 1px)";
    const barBackgroundSize = `${gridBeatWidth * beatsPerBar}% 100%`;
    const beatBackgroundSize = `${gridBeatWidth}% 100%`;
    const canPlay = validLoop && (
        metronomeEnabled || mixStatus === "playing" || arrangedTracks.some(({ notes }) => notes.length > 0)
    );

    // App remounts the timeline when the selected song changes.
    useEffect(() => () => {
        playback.current?.dispose();
        playback.current = null;
    }, []);

    function setPlaybackStatus(session: PlaybackSession, status: PlaybackStatus) {
        session.status = status;
        setActive({ trackId: session.trackId, status, pausedAt: session.pausedAt });
    }

    function reset() {
        clearSeekDrag();
        setSeekPosition(null);
        endPlayback();
    }

    function endPlayback() {
        playback.current?.dispose();
        playback.current = null;
        setActive(null);
    }

    function reportPlaybackError(session: PlaybackSession, cause: unknown) {
        if (playback.current !== session) return;
        endPlayback();
        setError(cause instanceof Error ? cause.message : "Could not change playback.");
    }

    function drawPlayhead(element: HTMLDivElement, position: number) {
        element.style.setProperty("--playhead-position", `${position / loopBeats * 100}%`);
    }

    function clearSeekDrag() {
        const drag = seekDrag.current;
        if (!drag) return;

        seekDrag.current = null;
        timeline.current?.style.removeProperty("--seek-preview");
        updateRulerValue(drag.ruler, rulerPosition);
        if (drag.ruler.hasPointerCapture(drag.pointerId)) {
            drag.ruler.releasePointerCapture(drag.pointerId);
        }
    }

    function updateRulerValue(ruler: HTMLDivElement, position: number) {
        ruler.setAttribute("aria-valuenow", String(position));
        ruler.setAttribute("aria-valuetext", formatRulerValue(position));
    }

    function formatRulerValue(position: number) {
        return `Beat ${Number((1 + position / meterBeat).toFixed(3))}`;
    }

    function previewSeek(event: PointerEvent<HTMLDivElement>) {
        const position = positionAtPointer(event);
        timeline.current?.style.setProperty("--seek-preview", `${position / loopBeats * 100}%`);
        updateRulerValue(event.currentTarget, position);
    }

    function cancelSeek(event: PointerEvent<HTMLDivElement>) {
        if (seekDrag.current?.pointerId === event.pointerId) clearSeekDrag();
    }

    function positionAtPointer(event: PointerEvent<HTMLDivElement>) {
        const { left, width } = event.currentTarget.getBoundingClientRect();
        return clampSeek((event.clientX - left) / width * loopBeats);
    }

    function clampSeek(position: number) {
        return Math.min(loopBeats, Math.max(0, position));
    }

    function seekWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
        if (!canSeek || seekDrag.current) return;
        const positions: Record<string, number> = {
            ArrowLeft: rulerPosition - BEAT_STEP,
            ArrowDown: rulerPosition - BEAT_STEP,
            ArrowRight: rulerPosition + BEAT_STEP,
            ArrowUp: rulerPosition + BEAT_STEP,
            Home: 0,
            End: loopBeats,
        };
        if (!Object.hasOwn(positions, event.key)) return;
        event.preventDefault();
        setSeekPosition(clampSeek(positions[event.key]));
    }

    function animatePlayhead(session: PlaybackSession, element: HTMLDivElement) {
        function draw() {
            drawPlayhead(element, secondsToBeats(session.audio.elapsedSeconds(), session.bpm) % loopBeats);
            session.frame = requestAnimationFrame(draw);
        }
        draw();
    }

    async function beginPlayback(session: PlaybackSession, element: HTMLDivElement, startAudio: () => Promise<void>) {
        setPlaybackStatus(session, "starting");
        try {
            await startAudio();
            if (playback.current !== session) return;
            setSeekPosition(null);
            animatePlayhead(session, element);
            setPlaybackStatus(session, "playing");
        } catch (cause) {
            reportPlaybackError(session, cause);
        }
    }

    async function togglePlayback(trackId: string | null) {
        const element = timeline.current;
        if (!element || !validLoop) return;

        const playableTracks = arrangedTracks.filter(({ id, notes }) =>
            notes.length > 0 && (trackId === null || id === trackId));
        const hasAudio = playableTracks.length > 0 || (trackId === null && metronomeEnabled);
        const previous = playback.current;
        if (previous && previous.trackId === trackId) {
            if (previous.status === "starting" || previous.status === "pausing") return;

            if (previous.status === "playing") {
                setPlaybackStatus(previous, "pausing");
                try {
                    await previous.audio.pause();
                    if (playback.current !== previous) return;
                    cancelAnimationFrame(previous.frame);
                    previous.pausedAt = secondsToBeats(previous.audio.elapsedSeconds(), previous.bpm) % loopBeats;
                    drawPlayhead(element, previous.pausedAt);
                    setPlaybackStatus(previous, "paused");
                } catch (cause) {
                    reportPlaybackError(previous, cause);
                }
                return;
            }

            const sameTracks = previous.tracks.length === playableTracks.length &&
                previous.tracks.every(({ id, blocks, instrument }, index) => {
                    const track = playableTracks[index];
                    return id === track.id && blocks === track.blocks && instrument === track.instrument;
                });
            if (hasAudio && sameTracks && previous.bpm === bpm && seekPosition === null) {
                clearSeekDrag();
                await beginPlayback(previous, element, previous.audio.resume);
                return;
            }
        }

        if (!hasAudio) return;

        clearSeekDrag();
        const position = seekPosition ?? (previous?.trackId === trackId ? previous.pausedAt : 0);
        const offset = position === loopBeats ? 0 : position;
        previous?.dispose();
        const audio = createTimelineAudio(playableTracks, {
            loopBeats, bpm, timeSignature, offsetBeat: offset, metronomeEnabled,
        });
        const session: PlaybackSession = {
            trackId,
            status: "starting",
            tracks: playableTracks,
            bpm,
            audio,
            frame: 0,
            pausedAt: offset,
            dispose() {
                cancelAnimationFrame(session.frame);
                audio.stop();
                element.style.removeProperty("--playhead-position");
            },
        };
        playback.current = session;
        setError("");
        drawPlayhead(element, offset);
        await beginPlayback(session, element, audio.start);
    }

    function canEdit() {
        return playback.current === null || playback.current.status === "paused";
    }

    return (
        <Stack spacing={2}>
            <Stack direction="row" spacing={2} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap" }}>
                <Button
                    variant="contained"
                    startIcon={mixStatus === "playing" || mixStatus === "pausing" ? <PauseIcon /> : <PlayArrowIcon />}
                    disabled={!canPlay || mixStatus === "starting" || mixStatus === "pausing"}
                    onClick={() => void togglePlayback(null)}
                >
                    {mixStatus === "playing" || mixStatus === "pausing" ? "Pause all tracks" : mixStatus === "starting" ? "Starting…" : "Play all tracks"}
                </Button>
                {mixStatus !== "stopped" && <Button startIcon={<ReplayIcon />} onClick={reset}>Reset</Button>}
                <FormControlLabel
                    label="Metronome"
                    control={<Switch
                        checked={metronomeEnabled}
                        onChange={(_, enabled) => {
                            playback.current?.audio.setMetronome(enabled);
                            onMetronomeChange(enabled);
                        }}
                    />}
                />
                <TextField
                    label="BPM"
                    size="small"
                    type="number"
                    value={tempoDraft ?? bpm}
                    disabled={editingLocked}
                    slotProps={{ htmlInput: { min: MIN_BPM, max: MAX_BPM, step: "any" } }}
                    onChange={(event) => setTempoDraft(event.target.value)}
                    onBlur={() => {
                        if (tempoDraft === null) return;
                        const nextBpm = Number(tempoDraft);
                        if (canEdit() && nextBpm !== bpm && nextBpm >= MIN_BPM && nextBpm <= MAX_BPM) {
                            onBpmChange(nextBpm);
                        }
                        setTempoDraft(null);
                    }}
                    onKeyDown={(event) => {
                        if (event.key === "Enter" && event.target instanceof HTMLInputElement) event.target.blur();
                    }}
                    sx={{ width: 110 }}
                />
                <Typography variant="body2" color="text.secondary">
                    {Number(meterBeats.toFixed(3))} beats · {beatsPerBar}/{timeSignature.denominator}
                </Typography>
            </Stack>

            {error && <Alert severity="error">{error}</Alert>}

            <Stack ref={timeline} spacing={2} sx={visibleSeek === null ? undefined : {
                "--seek-position": `${visibleSeek / loopBeats * 100}%`,
            }}>
                {/* The ruler uses the same one-pixel inset as the bordered tracks. */}
                <Box
                    role={canSeek ? "slider" : undefined}
                    aria-label={canSeek ? "Playhead" : undefined}
                    aria-valuemin={canSeek ? 0 : undefined}
                    aria-valuemax={canSeek ? loopBeats : undefined}
                    aria-valuenow={canSeek ? rulerPosition : undefined}
                    aria-valuetext={canSeek ? formatRulerValue(rulerPosition) : undefined}
                    tabIndex={canSeek ? 0 : -1}
                    onKeyDown={seekWithKeyboard}
                    onPointerDown={(event) => {
                        if (!canSeek || event.button !== 0 || seekDrag.current ||
                            event.currentTarget.getBoundingClientRect().width === 0) return;
                        event.currentTarget.setPointerCapture(event.pointerId);
                        seekDrag.current = { pointerId: event.pointerId, ruler: event.currentTarget };
                        previewSeek(event);
                    }}
                    onPointerMove={(event) => {
                        if (canSeek && seekDrag.current?.pointerId === event.pointerId) {
                            previewSeek(event);
                        }
                    }}
                    onPointerUp={(event) => {
                        if (seekDrag.current?.pointerId !== event.pointerId) return;
                        if (canSeek) setSeekPosition(positionAtPointer(event));
                        clearSeekDrag();
                    }}
                    onPointerCancel={cancelSeek}
                    onLostPointerCapture={cancelSeek}
                    sx={{
                        position: "relative",
                        height: 32,
                        mx: "1px",
                        cursor: canSeek ? "ew-resize" : "default",
                        touchAction: canSeek ? "none" : "auto",
                        userSelect: "none",
                    }}
                >
                    {ticks.map((beat) => (
                        <Typography
                            key={beat}
                            variant="caption"
                            color="text.secondary"
                            sx={{
                                position: "absolute",
                                left: `${beat * gridBeatWidth}%`,
                                transform: beat === 0 ? undefined
                                    : meterBeats - beat < labelStride / 2 ? "translateX(-100%)" : "translateX(-50%)",
                                whiteSpace: "nowrap",
                            }}
                        >
                            {beat + 1}
                        </Typography>
                    ))}
                    {validLoop && <Box sx={{
                        position: "absolute",
                        left: playheadPosition,
                        bottom: 0,
                        width: 12,
                        height: 12,
                        transform: "translateX(-50%)",
                        clipPath: "polygon(0 0, 100% 0, 50% 100%)",
                        bgcolor: "error.main",
                        pointerEvents: canSeek ? "auto" : "none",
                    }} />}
                </Box>

                {arrangedTracks.map(({ id, name, instrument, notes, laneCount }) => {
                    const drumKey = instrument.startsWith("drum:") ? Number(instrument.slice("drum:".length)) : null;
                    const soloStatus = active?.trackId === id ? active.status : "stopped";
                    const soloPlaying = soloStatus === "playing" || soloStatus === "pausing";
                    const followsPlayhead = active !== null && (active.trackId === null || active.trackId === id);

                    return (
                        <Stack component="section" key={id} spacing={1}>
                            <Stack direction="row" spacing={2} sx={{ alignItems: "center", justifyContent: "space-between" }}>
                                <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }}>
                                    <IconButton
                                        size="small"
                                        title={soloPlaying ? `Pause ${name}` : `Play ${name}`}
                                        disabled={!notes.length || soloStatus === "starting" || soloStatus === "pausing"}
                                        onClick={() => void togglePlayback(id)}
                                    >
                                        {soloPlaying ? <PauseIcon /> : <PlayArrowIcon />}
                                    </IconButton>
                                    {soloStatus !== "stopped" && (
                                        <IconButton size="small" title={`Reset ${name}`} onClick={reset}>
                                            <ReplayIcon />
                                        </IconButton>
                                    )}
                                    <Typography component="h3" variant="subtitle1">{name}</Typography>
                                </Stack>
                                <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                                    <Button
                                        size="small"
                                        startIcon={<AddIcon />}
                                        disabled={!validLoop || editingLocked}
                                        onClick={() => {
                                            if (!canEdit()) return;
                                            if (drumKey === null) setNoteTarget({ trackId: id });
                                            else onBlockAdd(id, midiNoteName(drumKey));
                                        }}
                                    >
                                        {drumKey === null ? "Add note" : "Add hit"}
                                    </Button>
                                    <Autocomplete
                                        size="small"
                                        options={instrumentOptions}
                                        getOptionLabel={(option) => instruments.get(option) ?? option}
                                        renderInput={(params) => <TextField {...params} label="Instrument" />}
                                        value={instrument}
                                        disableClearable
                                        disabled={editingLocked}
                                        onChange={(_, value) => {
                                            if (canEdit()) onInstrumentChange(id, value);
                                        }}
                                        sx={{ width: { xs: 170, sm: 245 } }}
                                    />
                                </Stack>
                            </Stack>

                            <Box
                                sx={{
                                    position: "relative",
                                    height: laneCount * 50,
                                    bgcolor: "action.hover",
                                    border: 1,
                                    borderColor: "divider",
                                    borderRadius: 1,
                                    backgroundImage: validLoop
                                        ? showBeatLines ? `${barLine}, ${beatLine}` : barLine
                                        : undefined,
                                    backgroundSize: showBeatLines
                                        ? `${barBackgroundSize}, ${beatBackgroundSize}`
                                        : barBackgroundSize,
                                }}
                            >
                                {notes.map(({ id: blockId, note, startBeat, durationBeats, lane }) => (
                                    <DraggableSoundBlock
                                        key={blockId}
                                        note={note}
                                        label={instrument === "drum-kit"
                                            ? instruments.get(`drum:${midiNoteNumber(note)}`)
                                            : drumKey === null ? undefined : instruments.get(instrument)}
                                        showLabel={drumKey === null}
                                        startBeat={startBeat}
                                        durationBeats={durationBeats}
                                        lane={lane}
                                        loopBeats={loopBeats}
                                        disabled={editingLocked}
                                        onEdit={drumKey === null ? () => {
                                            if (canEdit()) setNoteTarget({ trackId: id, blockId });
                                        } : undefined}
                                        onTimingChange={(nextStart, nextDuration) => {
                                            if (canEdit()) onBlockTimingChange(id, blockId, nextStart, nextDuration);
                                        }}
                                    />
                                ))}
                                <Box
                                    sx={{
                                        position: "absolute",
                                        insetBlock: -5,
                                        // During solo playback, the other tracks stay at the start.
                                        left: followsPlayhead || visibleSeek !== null
                                            ? playheadPosition : "var(--seek-preview, 0%)",
                                        width: 2,
                                        bgcolor: "error.main",
                                        pointerEvents: "none",
                                    }}
                                />
                            </Box>
                        </Stack>
                    );
                })}
            </Stack>
            <Button
                startIcon={<AddIcon />}
                disabled={editingLocked}
                onClick={() => {
                    if (canEdit()) onTrackAdd();
                }}
                sx={{ alignSelf: "flex-start" }}
            >
                Add track
            </Button>
            {noteTarget && noteTrack && (
                <NoteDialog
                    key={noteTarget.blockId ?? noteTarget.trackId}
                    trackName={noteTrack.name}
                    initialNote={editedBlock?.note}
                    isDrumKit={isEditingDrumKit}
                    onClose={() => setNoteTarget(null)}
                    onSave={(note) => {
                        if (canEdit() && validLoop) {
                            if (editedBlock && editedBlock.note !== note) {
                                onBlockNoteChange(noteTrack.id, editedBlock.id, note);
                            } else if (noteTarget.blockId === undefined) {
                                onBlockAdd(noteTrack.id, note);
                            }
                        }
                        setNoteTarget(null);
                    }}
                />
            )}
        </Stack>
    );
}
