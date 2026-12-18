import PauseIcon from "@mui/icons-material/Pause";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import ReplayIcon from "@mui/icons-material/Replay";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutlined";
import {
    Alert, Box, Button, IconButton, MenuItem, Slider, Stack, TextField, Typography,
} from "@mui/material";
import { useEffect, useRef, useState } from "react";
import type { Dispatch, PointerEvent, SetStateAction } from "react";
import { Link } from "react-router";
import { audioDuration, audioUrl, listAudioAssets } from "./audioApi";
import type { AudioAsset } from "./audioApi";
import { createMixAudio } from "./mixAudio";
import { mixDuration, sourceDuration } from "./mix";
import type { MixClip, MixSource } from "./mix";
import { listSongs, loadSong } from "./songApi";
import { generateSongFromMix } from "./songApi";
import type { SavedSong, SongSummary } from "./songApi";
import GeneratedSongPreview from "./GeneratedSongPreview";

type OverviewProps = {
    clips: readonly MixClip[];
    setClips: Dispatch<SetStateAction<readonly MixClip[]>>;
    generatedSong: { song: SavedSong; sourceSnapshot: string } | null;
    setGeneratedSong: Dispatch<SetStateAction<{ song: SavedSong; sourceSnapshot: string } | null>>;
};

type PlaybackStatus = "stopped" | "starting" | "playing" | "paused";

function MixClipRow({ clip, seconds, playhead, disabled, onMove, onRemove, onVolume, onMute }: {
    clip: MixClip;
    seconds: number;
    playhead: number;
    disabled: boolean;
    onMove: (start: number) => void;
    onRemove: () => void;
    onVolume: (volume: number) => void;
    onMute: () => void;
}) {
    const [previewStart, setPreviewStart] = useState<number | null>(null);
    const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
    const start = previewStart ?? clip.start;
    const duration = sourceDuration(clip.source);
    const label = clip.source.kind === "song" ? clip.source.song.name : clip.source.asset.name;
    const kind = clip.source.kind === "song" ? "Song" : "Audio";

    function positionAtPointer(event: PointerEvent<HTMLDivElement>) {
        const gesture = drag.current;
        if (!gesture) return clip.start;
        return Math.max(0, clip.start + (event.clientX - gesture.x) / gesture.width * seconds);
    }

    return <Stack component="section" spacing={1} aria-label={`${kind}: ${label}`}>
        <Stack direction="row" spacing={2} sx={{ alignItems: "center", flexWrap: "wrap" }}>
            <Typography variant="subtitle1" sx={{ minWidth: 180 }}>{kind}: {label}</Typography>
            <Typography variant="caption" color="text.secondary">{duration.toFixed(1)} s</Typography>
            <Slider
                aria-label={`${label} volume`}
                min={0} max={100} value={clip.volume}
                disabled={disabled}
                onChange={(_, value) => onVolume(value as number)}
                valueLabelDisplay="auto"
                sx={{ width: 130 }}
            />
            <Button size="small" variant={clip.muted ? "contained" : "outlined"} disabled={disabled} onClick={onMute}>
                {clip.muted ? "Unmute" : "Mute"}
            </Button>
            <IconButton title={`Remove ${label}`} onClick={onRemove} size="small" disabled={disabled}>
                <DeleteOutlineIcon fontSize="small" />
            </IconButton>
        </Stack>
        <Box sx={{ position: "relative", height: 56, border: 1, borderColor: "divider",
            bgcolor: "action.hover", borderRadius: 1, overflow: "visible" }}>
            <Box
                role="button"
                tabIndex={disabled ? -1 : 0}
                aria-label={`Move ${label} clip, starts at ${clip.start.toFixed(2)} seconds`}
                onKeyDown={(event) => {
                    if (!disabled && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
                        event.preventDefault();
                        onMove(Math.max(0, clip.start + (event.key === "ArrowRight" ? 0.125 : -0.125)));
                    }
                }}
                onPointerDown={(event) => {
                    if (disabled || event.button !== 0 || drag.current) return;
                    const width = event.currentTarget.parentElement?.clientWidth ?? 0;
                    if (!width) return;
                    drag.current = { pointerId: event.pointerId, x: event.clientX, width };
                    event.currentTarget.setPointerCapture(event.pointerId);
                }}
                onPointerMove={(event) => {
                    if (drag.current?.pointerId === event.pointerId) setPreviewStart(positionAtPointer(event));
                }}
                onPointerUp={(event) => {
                    if (drag.current?.pointerId !== event.pointerId) return;
                    const next = positionAtPointer(event);
                    drag.current = null;
                    setPreviewStart(null);
                    if (Math.abs(next - clip.start) > 0.001) onMove(next);
                }}
                onPointerCancel={() => { drag.current = null; setPreviewStart(null); }}
                sx={{ position: "absolute", top: 5, height: 44, boxSizing: "border-box",
                    left: `${start / seconds * 100}%`, width: `${duration / seconds * 100}%`,
                    minWidth: 44, borderRadius: 1, px: 1, display: "flex", alignItems: "center",
                    bgcolor: clip.source.kind === "song" ? "primary.light" : "secondary.light",
                    color: clip.source.kind === "song" ? "primary.contrastText" : "secondary.contrastText",
                    cursor: "grab", touchAction: "none", userSelect: "none", whiteSpace: "nowrap", overflow: "hidden" }}
            >
                <Typography variant="caption" noWrap>{label}</Typography>
            </Box>
            <Box sx={{ position: "absolute", left: `${playhead / seconds * 100}%`,
                top: -4, bottom: -4, width: 2, bgcolor: "error.main", pointerEvents: "none" }} />
        </Box>
    </Stack>;
}

export default function OverviewPage({ clips, setClips, generatedSong, setGeneratedSong }: OverviewProps) {
    const [songs, setSongs] = useState<SongSummary[]>([]);
    const [assets, setAssets] = useState<AudioAsset[]>([]);
    const [selectedSong, setSelectedSong] = useState("");
    const [selectedAsset, setSelectedAsset] = useState("");
    const [loading, setLoading] = useState(true);
    const [adding, setAdding] = useState(false);
    const [generating, setGenerating] = useState(false);
    const [error, setError] = useState("");
    const [status, setStatus] = useState<PlaybackStatus>("stopped");
    const [playhead, setPlayhead] = useState(0);
    const playheadRef = useRef(0);
    const engine = useRef<ReturnType<typeof createMixAudio> | null>(null);
    const frame = useRef(0);
    const session = useRef(0);
    const duration = mixDuration(clips);
    const seconds = duration > 0 ? duration : 8;
    const canCombine = clips.filter((clip) => clip.source.kind === "song").length >= 2 &&
        clips.length <= 8 && duration <= 60;
    const [initialSongIds] = useState(() => clips.filter((clip) => clip.source.kind === "song")
        .map((clip) => ({ clipId: clip.id, songId: clip.source.id })));

    function setPosition(position: number) {
        playheadRef.current = position;
        setPlayhead(position);
    }

    function stopEngine() {
        session.current++;
        cancelAnimationFrame(frame.current);
        engine.current?.stop();
        engine.current = null;
    }

    useEffect(() => {
        let cancelled = false;
        async function initialize() {
            try {
                const [savedSongs, audioAssets] = await Promise.all([listSongs(), listAudioAssets()]);
                if (!cancelled) { setSongs(savedSongs); setAssets(audioAssets); }
                const refreshed = await Promise.allSettled(initialSongIds.map(async ({ clipId, songId }) => ({
                    clipId, song: await loadSong(songId),
                })));
                if (!cancelled) {
                    setClips((current) => current.map((clip) => {
                        const update = refreshed.find((result) => result.status === "fulfilled" && result.value.clipId === clip.id);
                        return update?.status === "fulfilled" && clip.source.kind === "song"
                            ? { ...clip, source: { ...clip.source, song: update.value.song } } : clip;
                    }));
                    if (refreshed.some((result) => result.status === "rejected")) {
                        setError("Some source Songs could not be refreshed.");
                    }
                }
            } catch (cause) {
                if (!cancelled) setError(cause instanceof Error ? cause.message : "Could not load the Mix library.");
            } finally {
                if (!cancelled) setLoading(false);
            }
        }
        void initialize();
        return () => { cancelled = true; stopEngine(); };
    }, [initialSongIds, setClips]);

    function animate(active: ReturnType<typeof createMixAudio>, activeSession: number) {
        function draw() {
            if (session.current !== activeSession) return;
            const position = active.elapsedSeconds();
            if (position >= duration) {
                stopEngine();
                setPosition(0);
                setStatus("stopped");
                return;
            }
            setPosition(position);
            frame.current = requestAnimationFrame(draw);
        }
        draw();
    }

    async function startAt(position: number) {
        stopEngine();
        const activeSession = session.current;
        const active = createMixAudio(clips, position);
        engine.current = active;
        setStatus("starting");
        setError("");
        try {
            await active.start();
            if (session.current !== activeSession) return;
            setStatus("playing");
            animate(active, activeSession);
        } catch (cause) {
            if (session.current !== activeSession) return;
            stopEngine();
            setStatus("paused");
            setError(cause instanceof Error ? cause.message : "Could not play the Mix.");
        }
    }

    async function togglePlayback() {
        if (status === "starting" || generating || duration <= 0) return;
        if (status === "playing" && engine.current) {
            await engine.current.pause();
            cancelAnimationFrame(frame.current);
            setPosition(Math.min(duration, engine.current.elapsedSeconds()));
            setStatus("paused");
        } else if (status === "paused" && engine.current) {
            await engine.current.resume();
            setStatus("playing");
            animate(engine.current, session.current);
        } else {
            await startAt(playheadRef.current >= duration ? 0 : playheadRef.current);
        }
    }

    function pauseForEdit() {
        if (!engine.current) return;
        setPosition(Math.min(duration, engine.current.elapsedSeconds()));
        stopEngine();
        setStatus("paused");
    }

    function reset() {
        stopEngine();
        setPosition(0);
        setStatus("stopped");
    }

    function seek(position: number) {
        if (generating) return;
        const target = Math.min(duration, Math.max(0, position));
        const wasPlaying = status === "playing";
        stopEngine();
        setPosition(target);
        setStatus("paused");
        if (wasPlaying && target < duration) void startAt(target);
    }

    async function addSource(kind: "song" | "audio") {
        if (adding || generating || loading || status === "starting") return;
        pauseForEdit();
        setAdding(true);
        setError("");
        try {
            let source: MixSource;
            if (kind === "song") {
                if (!selectedSong) return;
                source = { kind, id: selectedSong, song: await loadSong(selectedSong) };
            } else {
                const asset = assets.find(({ id }) => id === selectedAsset);
                if (!asset) return;
                const duration = asset.duration ?? await audioDuration(audioUrl(asset.id));
                source = { kind, id: asset.id, asset: { ...asset, duration } };
            }
            setClips((current) => [...current, {
                id: crypto.randomUUID(), source, start: playheadRef.current, volume: 100, muted: false,
            }]);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "Could not add this source.");
        } finally {
            setAdding(false);
        }
    }

    function moveClip(id: string, start: number) {
        pauseForEdit();
        const next = clips.map((clip) => clip.id === id ? { ...clip, start } : clip);
        setClips(next);
        setPosition(Math.min(playheadRef.current, mixDuration(next)));
    }

    function removeClip(id: string) {
        pauseForEdit();
        const next = clips.filter((clip) => clip.id !== id);
        setClips(next);
        setPosition(Math.min(playheadRef.current, mixDuration(next)));
    }

    function changeVolume(id: string, volume: number) {
        setClips((current) => current.map((clip) => clip.id === id ? { ...clip, volume } : clip));
        const clip = clips.find((item) => item.id === id);
        if (clip) engine.current?.setClipVolume({ ...clip, volume });
    }

    function toggleMute(id: string) {
        setClips((current) => current.map((clip) => clip.id === id ? { ...clip, muted: !clip.muted } : clip));
        const clip = clips.find((item) => item.id === id);
        if (clip) engine.current?.setClipVolume({ ...clip, muted: !clip.muted });
    }

    async function combineSongs() {
        if (generating || adding || !canCombine) return;
        pauseForEdit();
        setGenerating(true);
        setError("");
        try {
            const song = await generateSongFromMix(clips.map((clip) => ({
                kind: clip.source.kind, sourceId: clip.source.id, start: clip.start,
            })));
            setGeneratedSong({ song, sourceSnapshot: JSON.stringify(clips) });
            setSongs((current) => [{ id: song.id, name: song.name }, ...current]);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "Could not combine the Mix.");
        } finally {
            setGenerating(false);
        }
    }

    const tickStep = Math.max(1, Math.ceil(seconds / 16));
    const ticks = Array.from({ length: Math.floor(seconds / tickStep) + 1 }, (_, index) => index * tickStep);

    return <Box component="main" sx={{ p: 4, fontFamily: "sans-serif" }}>
        <Stack direction="row" spacing={2} sx={{ alignItems: "center", mb: 3 }}>
            <Typography component="h1" variant="h4">Overview Mix</Typography>
            <Button component={Link} to="/">Song editor</Button>
        </Stack>
        <Typography color="text.secondary" sx={{ mb: 2 }}>
            Arrange saved Songs and Audio assets to hear them together. This Mix stays in this tab until you refresh.
        </Typography>
        <Stack direction="row" spacing={2} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap", mb: 3 }}>
            <TextField select size="small" label="Saved Song" value={selectedSong}
                onChange={(event) => setSelectedSong(event.target.value)} sx={{ width: 240 }}>
                {songs.map((song) => <MenuItem key={song.id} value={song.id}>{song.name}</MenuItem>)}
            </TextField>
            <Button disabled={loading || adding || generating || !selectedSong || status === "starting"}
                onClick={() => void addSource("song")}>Add Song</Button>
            <TextField select size="small" label="Audio asset" value={selectedAsset}
                onChange={(event) => setSelectedAsset(event.target.value)} sx={{ width: 240 }}>
                {assets.map((asset) => <MenuItem key={asset.id} value={asset.id}>{asset.name}</MenuItem>)}
            </TextField>
            <Button disabled={loading || adding || generating || !selectedAsset || status === "starting"}
                onClick={() => void addSource("audio")}>Add Audio</Button>
        </Stack>
        {loading && <Typography role="status" sx={{ mb: 2 }}>Loading saved sources…</Typography>}
        {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
        <Stack direction="row" spacing={2} sx={{ alignItems: "center", mb: 2 }}>
            <Button variant="contained" disabled={!duration || loading || adding || generating || status === "starting"}
                startIcon={status === "playing" ? <PauseIcon /> : <PlayArrowIcon />}
                onClick={() => void togglePlayback()}>
                {status === "playing" ? "Pause" : status === "starting" ? "Starting…" : "Play"}
            </Button>
            <Button startIcon={<ReplayIcon />} disabled={generating || (status === "stopped" && playhead === 0)}
                onClick={reset}>Reset</Button>
            <Typography variant="body2" color="text.secondary">{duration.toFixed(1)} s Mix</Typography>
        </Stack>
        <Box role={duration > 0 ? "slider" : undefined} aria-label={duration > 0 ? "Mix playhead" : undefined}
            aria-valuemin={duration > 0 ? 0 : undefined} aria-valuemax={duration > 0 ? duration : undefined}
            aria-valuenow={duration > 0 ? Math.min(playhead, duration) : undefined}
            tabIndex={duration > 0 ? 0 : -1}
            onKeyDown={(event) => {
                if (!duration) return;
                if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                    event.preventDefault();
                    seek(playheadRef.current + (event.key === "ArrowRight" ? 0.125 : -0.125));
                }
                if (event.key === "Home") seek(0);
                if (event.key === "End") seek(duration);
            }}
            onPointerDown={(event) => {
                if (!duration || event.button !== 0) return;
                const { left, width } = event.currentTarget.getBoundingClientRect();
                if (width) seek((event.clientX - left) / width * seconds);
            }}
            sx={{ position: "relative", height: 36, mb: 1, cursor: duration ? "ew-resize" : "default" }}>
            {ticks.map((second) => <Typography key={second} variant="caption" color="text.secondary"
                sx={{ position: "absolute", left: `${second / seconds * 100}%`,
                    transform: second === 0 ? undefined : "translateX(-50%)" }}>
                {second}s
            </Typography>)}
            <Box sx={{ position: "absolute", left: `${playhead / seconds * 100}%`, bottom: 0,
                width: 10, height: 10, bgcolor: "error.main", transform: "translateX(-50%)",
                clipPath: "polygon(0 0, 100% 0, 50% 100%)", pointerEvents: "none" }} />
        </Box>
        {clips.length === 0 ? <Box sx={{ border: 1, borderStyle: "dashed", borderColor: "divider",
            borderRadius: 1, p: 4 }}>
            <Typography color="text.secondary">Add a saved Song or Audio asset to start the Mix.</Typography>
        </Box> : <Stack spacing={2}>
            {clips.map((clip) => <MixClipRow key={clip.id} clip={clip} seconds={seconds}
                playhead={playhead} disabled={status === "starting" || generating}
                onMove={(start) => moveClip(clip.id, start)}
                onRemove={() => removeClip(clip.id)} onVolume={(volume) => changeVolume(clip.id, volume)}
                onMute={() => toggleMute(clip.id)} />)}
        </Stack>}
        <Box sx={{ mt: 4, pt: 3, borderTop: 1, borderColor: "divider" }}>
            <Typography component="h2" variant="h5" sx={{ mb: 1 }}>Combine into a new Song</Typography>
            <Typography color="text.secondary" sx={{ mb: 2 }}>
                OpenAI arranges the note parts from placed Songs around their timeline entrances.
                Audio clips are copied at their placed times. OpenAI receives note data and audio clip
                timing, not the recordings themselves. The source Songs stay unchanged.
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                Place at least two Songs. Generation supports up to eight clips and a 60 second Mix.
            </Typography>
            <Button variant="contained" disabled={generating || adding || loading ||
                !canCombine}
                onClick={() => void combineSongs()}>
                {generating ? "Combining Songs…" : "Combine Songs"}
            </Button>
            {generating && <Typography role="status" sx={{ mt: 1 }}>Creating and saving a new Song…</Typography>}
            {generatedSong && <>
                {generatedSong.sourceSnapshot !== JSON.stringify(clips) &&
                    <Alert severity="info" sx={{ mt: 2 }}>
                        This saved Song came from an earlier Mix arrangement. Combine again to compare the current Mix.
                    </Alert>}
                <GeneratedSongPreview key={generatedSong.song.id} song={generatedSong.song} />
            </>}
        </Box>
    </Box>;
}
