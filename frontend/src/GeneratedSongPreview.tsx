import PauseIcon from "@mui/icons-material/Pause";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import ReplayIcon from "@mui/icons-material/Replay";
import { Alert, Box, Button, Slider, Stack, Typography } from "@mui/material";
import { useEffect, useRef, useState } from "react";
import { createMixAudio } from "./mixAudio";
import type { MixClip } from "./mix";
import type { SavedSong } from "./songApi";

export default function GeneratedSongPreview({ song }: { song: SavedSong }) {
    const [status, setStatus] = useState<"stopped" | "starting" | "playing" | "paused">("stopped");
    const [playhead, setPlayhead] = useState(0);
    const [error, setError] = useState("");
    const position = useRef(0);
    const engine = useRef<ReturnType<typeof createMixAudio> | null>(null);
    const frame = useRef(0);
    const session = useRef(0);

    function setPosition(seconds: number) {
        position.current = seconds;
        setPlayhead(seconds);
    }

    function stop() {
        session.current++;
        cancelAnimationFrame(frame.current);
        engine.current?.stop();
        engine.current = null;
    }

    useEffect(() => () => stop(), []);

    function animate(active: ReturnType<typeof createMixAudio>, activeSession: number) {
        function draw() {
            if (session.current !== activeSession) return;
            const elapsed = active.elapsedSeconds();
            if (elapsed >= song.loopSeconds) {
                stop();
                setPosition(0);
                setStatus("stopped");
                return;
            }
            setPosition(elapsed);
            frame.current = requestAnimationFrame(draw);
        }
        draw();
    }

    async function play() {
        if (status === "starting") return;
        if (status === "playing" && engine.current) {
            await engine.current.pause();
            cancelAnimationFrame(frame.current);
            setPosition(Math.min(song.loopSeconds, engine.current.elapsedSeconds()));
            setStatus("paused");
            return;
        }
        if (status === "paused" && engine.current) {
            await engine.current.resume();
            setStatus("playing");
            animate(engine.current, session.current);
            return;
        }
        stop();
        const activeSession = session.current;
        const clip: MixClip = { id: song.id, source: { kind: "song", id: song.id, song },
            start: 0, volume: 100, muted: false };
        const active = createMixAudio([clip], position.current >= song.loopSeconds ? 0 : position.current);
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
            stop();
            setStatus("paused");
            setError(cause instanceof Error ? cause.message : "Could not play the saved Song.");
        }
    }

    return <Box component="section" aria-label="Generated Song" sx={{ mt: 3, p: 2,
        border: 1, borderColor: "divider", borderRadius: 1 }}>
        <Typography component="h3" variant="h6">{song.name}</Typography>
        <Typography color="text.secondary" variant="body2" sx={{ mb: 2 }}>
            Saved Song · {song.loopSeconds.toFixed(1)} s · {song.tracks.length} tracks
        </Typography>
        {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
        <Stack direction="row" spacing={2} sx={{ alignItems: "center" }}>
            <Button startIcon={status === "playing" ? <PauseIcon /> : <PlayArrowIcon />}
                disabled={status === "starting"} onClick={() => void play()}>
                {status === "playing" ? "Pause" : status === "starting" ? "Starting…" : "Play"}
            </Button>
            <Button startIcon={<ReplayIcon />} disabled={status === "stopped" && playhead === 0}
                onClick={() => { stop(); setPosition(0); setStatus("stopped"); }}>Reset</Button>
            <Typography variant="body2">{playhead.toFixed(1)} s</Typography>
        </Stack>
        <Slider aria-label="Generated Song playhead" min={0} max={song.loopSeconds} step={0.1}
            value={Math.min(playhead, song.loopSeconds)}
            onChange={(_, value) => { stop(); setPosition(value as number); setStatus("paused"); }} />
    </Box>;
}
