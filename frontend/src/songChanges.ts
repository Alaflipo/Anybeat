import { instruments, midiNoteNumber } from "./generalMidi";
import type { Song } from "./song";
import type { SoundTrack } from "./SoundTimeline";

function noteCount(count: number) {
    return `${count} ${count === 1 ? "note" : "notes"}`;
}

function instrumentName(instrument: SoundTrack["instrument"]) {
    return instruments.get(instrument) ?? instrument;
}

function pitch(track: SoundTrack, note: string) {
    return track.instrument.startsWith("drum:")
        ? Number(track.instrument.slice("drum:".length))
        : midiNoteNumber(note);
}

function notePattern(track: SoundTrack) {
    return track.blocks.map((block) =>
        JSON.stringify([pitch(track, block.note), block.start, block.duration, block.velocity ?? 88])).sort();
}

function describeTrackChanges(before: SoundTrack, after: SoundTrack) {
    const changes: string[] = [];
    if (before.name !== after.name) changes.push(`renamed it to “${after.name}”`);
    if (before.instrument !== after.instrument) {
        changes.push(`changed the instrument from ${instrumentName(before.instrument)} to ${instrumentName(after.instrument)}`);
    }
    if ((before.volume ?? 100) !== (after.volume ?? 100)) {
        changes.push(`changed the volume from ${before.volume ?? 100}% to ${after.volume ?? 100}%`);
    }
    if (before.blocks.length !== after.blocks.length) {
        changes.push(`changed the note count from ${before.blocks.length} to ${after.blocks.length}`);
    }

    const oldPattern = notePattern(before);
    const newPattern = notePattern(after);
    if (oldPattern.length !== newPattern.length || oldPattern.some((note, index) => note !== newPattern[index])) {
        const oldBlocks = new Map(before.blocks.map((block) => [block.id, block]));
        const matched = after.blocks.map((block) => ({ block, previous: oldBlocks.get(block.id) }));
        const noteChanges: string[] = [];
        if (matched.some(({ previous, block }) => previous && pitch(before, previous.note) !== pitch(after, block.note))) {
            noteChanges.push("changed pitches");
        }
        if (matched.some(({ previous, block }) => previous && (previous.start !== block.start || previous.duration !== block.duration))) {
            noteChanges.push("changed note timing");
        }
        if (matched.some(({ previous, block }) => previous && (previous.velocity ?? 88) !== (block.velocity ?? 88))) {
            noteChanges.push("changed how strongly notes are played");
        }
        if (noteChanges.length === 0 && oldPattern.length === newPattern.length) {
            noteChanges.push("changed the note pattern");
        }
        changes.push(...noteChanges);
    }
    return changes;
}

export function describeSongChanges(before: Song, after: Song): string[] {
    const changes: string[] = [];
    if (before.name !== after.name) changes.push(`I renamed the Song to “${after.name}”.`);
    if (before.loopSeconds !== after.loopSeconds) {
        changes.push(`I changed the loop length from ${before.loopSeconds} to ${after.loopSeconds} seconds.`);
    }

    const previousTracks = new Map(before.tracks.map((track) => [track.id, track]));
    for (const track of after.tracks) {
        const previous = previousTracks.get(track.id);
        if (!previous) {
            changes.push(`I added “${track.name}” with ${instrumentName(track.instrument)} and ${noteCount(track.blocks.length)}.`);
            continue;
        }
        previousTracks.delete(track.id);
        const details = describeTrackChanges(previous, track);
        if (details.length) changes.push(`In “${previous.name}”, I ${new Intl.ListFormat("en").format(details)}.`);
    }
    for (const track of previousTracks.values()) changes.push(`I removed “${track.name}”.`);
    return changes;
}
