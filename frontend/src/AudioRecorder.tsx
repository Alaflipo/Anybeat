import { Alert, Button, Typography } from "@mui/material";
import { useEffect, useRef, useState } from "react";
import { startMicrophone } from "./microphone";

type Capture = {
    controller: AbortController;
    stop?: () => void;
};

function microphoneError(cause: unknown) {
    if (cause instanceof DOMException) {
        if (cause.name === "NotAllowedError") return "Allow microphone access in your browser to record audio.";
        if (cause.name === "NotFoundError") return "No microphone was found.";
        if (cause.name === "NotReadableError") return "The microphone is unavailable. Check that it is connected.";
    }
    return cause instanceof Error ? cause.message : "Could not record audio.";
}

export default function AudioRecorder({ disabled, onSave }: {
    disabled: boolean;
    onSave: (file: File) => Promise<boolean>;
}) {
    const [phase, setPhase] = useState<"idle" | "starting" | "recording" | "finishing" | "saving">("idle");
    const [unsaved, setUnsaved] = useState<File | null>(null);
    const [error, setError] = useState("");
    const capture = useRef<Capture | null>(null);

    useEffect(() => () => capture.current?.controller.abort(), []);

    async function save(file: File) {
        setUnsaved(file);
        setPhase("saving");
        if (await onSave(file)) setUnsaved(null);
        setPhase("idle");
    }

    async function start() {
        if (capture.current) return;
        const current: Capture = { controller: new AbortController() };
        capture.current = current;
        setError("");
        setPhase("starting");
        const failed = (cause: unknown) => {
            if (capture.current !== current) return;
            capture.current = null;
            setPhase("idle");
            setError(microphoneError(cause));
        };
        try {
            current.stop = await startMicrophone(current.controller.signal, (file) => {
                if (capture.current !== current) return;
                capture.current = null;
                void save(file);
            }, failed);
            if (capture.current === current) setPhase("recording");
        } catch (cause) {
            failed(cause);
        }
    }

    function cancel() {
        capture.current?.controller.abort();
        capture.current = null;
        setPhase("idle");
    }

    if (phase === "starting" || phase === "recording" || phase === "finishing") {
        return <>
            <Typography role="status" variant="body2">
                {phase === "starting" ? "Opening microphone…" : phase === "recording" ? "Recording…" : "Finishing recording…"}
            </Typography>
            <Button disabled={phase !== "recording"} onClick={() => {
                setPhase("finishing");
                capture.current?.stop?.();
            }}>Stop and save</Button>
            <Button onClick={cancel}>Cancel recording</Button>
        </>;
    }
    if (phase === "saving") return <Button disabled>Saving recording…</Button>;
    if (unsaved) return <>
        <Button disabled={disabled} onClick={() => void save(unsaved)}>Retry saving recording</Button>
        <Button onClick={() => setUnsaved(null)}>Discard recording</Button>
    </>;
    return <>
        <Button disabled={disabled} onClick={() => void start()}>Record audio</Button>
        {error && <Alert severity="error">{error}</Alert>}
    </>;
}
