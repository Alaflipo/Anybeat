import { Box } from "@mui/material";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { BEAT_STEP } from "./song";

type DraggableSoundBlockProps = {
    note: string;
    label?: string;
    showLabel?: boolean;
    startBeat: number;
    durationBeats: number;
    lane: number;
    loopBeats: number;
    disabled: boolean;
    onEdit?: () => void;
    onTimingChange: (startBeat: number, durationBeats: number) => void;
};

type DragMode = "move" | "left" | "right";

function snapBeat(beat: number) {
    return Math.round(beat / BEAT_STEP) * BEAT_STEP;
}

// Color follows the note letter across octaves and accidentals.
const noteColors: Partial<Record<string, { bgcolor: string; color: string }>> = {
    C: { bgcolor: "#A7E3B8", color: "#17482A" },
    D: { bgcolor: "#A1D7F5", color: "#153F5A" },
    E: { bgcolor: "#B9BDF5", color: "#2E316C" },
    F: { bgcolor: "#DBB4F3", color: "#4E2563" },
    G: { bgcolor: "#F4A8AD", color: "#682630" },
    A: { bgcolor: "#F7BD91", color: "#633616" },
    B: { bgcolor: "#F5DB86", color: "#5A430F" },
};

export default function DraggableSoundBlock({
    note, label = note, showLabel = true, startBeat, durationBeats, lane, loopBeats, disabled, onEdit, onTimingChange,
}: DraggableSoundBlockProps) {
    const [preview, setPreview] = useState<{ mode: DragMode; startBeat: number; durationBeats: number } | null>(null);
    const block = useRef<HTMLDivElement>(null);
    const drag = useRef<{
        mode: DragMode;
        pointerId: number;
        x: number;
        y: number;
        trackWidth: number;
        moved: boolean;
    } | null>(null);
    const maxStart = Math.max(0, loopBeats - durationBeats);
    const canMove = !disabled && maxStart > 0;
    const visibleStart = disabled ? startBeat : preview?.startBeat ?? startBeat;
    const visibleDuration = disabled ? durationBeats : preview?.durationBeats ?? durationBeats;

    useEffect(() => {
        const pointerId = drag.current?.pointerId;
        const target = block.current;
        if (!disabled || pointerId === undefined) return;

        drag.current = null;
        setPreview(null);
        if (target?.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
    }, [disabled]);

    function clampStart(time: number) {
        return Math.min(maxStart, Math.max(0, time));
    }

    function pointerStart(event: PointerEvent<HTMLDivElement>) {
        if (disabled || event.button !== 0 || drag.current) return;

        const edge = event.target instanceof HTMLElement ? event.target.dataset.resizeEdge : undefined;
        const mode = edge === "left" || edge === "right" ? edge : "move";
        if (mode === "move" && !canMove && !onEdit) return;

        const trackWidth = event.currentTarget.parentElement?.clientWidth ?? 0;
        if (trackWidth === 0) return;

        // Capture keeps the drag active when the pointer leaves the block or track.
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
            mode,
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            trackWidth,
            moved: false,
        };
    }

    function updateGesture(event: PointerEvent<HTMLDivElement>) {
        const gesture = drag.current;
        if (!gesture || gesture.pointerId !== event.pointerId) return null;

        const deltaX = event.clientX - gesture.x;
        const deltaY = event.clientY - gesture.y;
        // Allow small pointer jitter on click. Once it becomes a drag, moving back
        // to the starting point still counts as a drag.
        gesture.moved ||= Math.hypot(deltaX, deltaY) >= 5;
        const offset = deltaX / gesture.trackWidth * loopBeats;
        if (gesture.mode !== "move") {
            const fromLeft = gesture.mode === "left";
            const end = startBeat + durationBeats;
            const minimum = Math.min(BEAT_STEP, durationBeats);
            const maximum = fromLeft ? end : loopBeats - startBeat;
            const requestedDuration = fromLeft
                ? end - snapBeat(startBeat + offset)
                : snapBeat(end + offset) - startBeat;
            const nextDuration = Math.min(maximum, Math.max(minimum, requestedDuration));
            if (fromLeft && nextDuration !== durationBeats) {
                const nextStart = end - nextDuration;
                // Keep adjacent notes in the same lane by reconstructing the duration from the fixed end.
                return { mode: gesture.mode, moved: gesture.moved, timing: { startBeat: nextStart, durationBeats: end - nextStart } };
            }
            return { mode: gesture.mode, moved: gesture.moved, timing: { startBeat, durationBeats: nextDuration } };
        }
        const nextStart = canMove ? clampStart(snapBeat(startBeat + offset)) : startBeat;
        return { mode: gesture.mode, moved: gesture.moved, timing: { startBeat: nextStart, durationBeats } };
    }

    function clearDrag(event: PointerEvent<HTMLDivElement>) {
        if (drag.current?.pointerId !== event.pointerId) return;
        drag.current = null;
        setPreview(null);
    }

    function pointerEnd(event: PointerEvent<HTMLDivElement>) {
        const gesture = updateGesture(event);
        clearDrag(event);
        if (disabled || !gesture) return;

        // Decide on release so dragging never opens the editor.
        if (!gesture.moved) {
            onEdit?.();
        } else if (gesture.timing.startBeat !== startBeat || gesture.timing.durationBeats !== durationBeats) {
            onTimingChange(gesture.timing.startBeat, gesture.timing.durationBeats);
        }
    }

    function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
        if (disabled || drag.current) return;
        if (onEdit && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            if (!event.repeat) onEdit();
            return;
        }
        if (!canMove) return;

        // Arrow keys move the block by one sixteenth note. Home and End go to the boundaries.
        const keyTimes: Record<string, number> = {
            ArrowLeft: startBeat - BEAT_STEP,
            ArrowRight: startBeat + BEAT_STEP,
            ArrowDown: startBeat - BEAT_STEP,
            ArrowUp: startBeat + BEAT_STEP,
            Home: 0,
            End: maxStart,
        };
        if (!Object.hasOwn(keyTimes, event.key)) return;

        event.preventDefault();
        const nextStart = clampStart(keyTimes[event.key]);
        if (nextStart !== startBeat) onTimingChange(nextStart, durationBeats);
    }

    return (
        <Box
            ref={block}
            tabIndex={canMove || (!disabled && onEdit) ? 0 : -1}
            title={`${label} · Starts ${Number(visibleStart.toFixed(3))} beats into the loop · ${Number(visibleDuration.toPrecision(6))} beats long`}
            onPointerDown={pointerStart}
            onPointerMove={(event) => {
                const gesture = updateGesture(event);
                if (!disabled && gesture?.moved && (canMove || gesture.mode !== "move")) {
                    setPreview({ mode: gesture.mode, ...gesture.timing });
                }
            }}
            onPointerUp={pointerEnd}
            onPointerCancel={clearDrag}
            onLostPointerCapture={clearDrag}
            onKeyDown={handleKeyDown}
            sx={{
                position: "absolute",
                left: `${visibleStart / loopBeats * 100}%`,
                width: `${visibleDuration / loopBeats * 100}%`,
                top: lane * 50 + 5,
                height: 40,
                borderRadius: 1,
                bgcolor: "action.selected",
                color: "text.primary",
                ...noteColors[note.charAt(0).toUpperCase()],
                boxShadow: "inset 0 0 0 1px rgba(0, 0, 0, 0.1)",
                display: "grid",
                placeItems: "center",
                overflow: "hidden",
                typography: "caption",
                fontWeight: 600,
                cursor: !disabled && preview && preview.mode !== "move"
                    ? "ew-resize"
                    : canMove ? (preview === null ? "grab" : "grabbing") : !disabled && onEdit ? "pointer" : "default",
                touchAction: disabled ? "auto" : "none",
                userSelect: "none",
                zIndex: !disabled && preview !== null ? 1 : undefined,
            }}
        >
            {showLabel && label}
            {!disabled && (["left", "right"] as const).map((edge) => (
                <Box
                    key={edge}
                    data-resize-edge={edge}
                    aria-hidden="true"
                    sx={{
                        position: "absolute",
                        insetBlock: 0,
                        [edge]: 0,
                        width: "min(8px, 25%)",
                        bgcolor: "currentColor",
                        opacity: 0.35,
                        cursor: "ew-resize",
                    }}
                />
            ))}
        </Box>
    );
}
