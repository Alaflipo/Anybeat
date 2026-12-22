import { Autocomplete, Button, Dialog, DialogActions, DialogContent, DialogTitle, TextField, Typography } from "@mui/material";
import { useState } from "react";

import { drumKeys, midiNoteName } from "./generalMidi";

const drumNames = new Map(drumKeys.map(({ key, name }) => [midiNoteName(key), name]));
const notes = Array.from({ length: 128 }, (_, pitch) => midiNoteName(pitch));

type NoteDialogProps = {
    trackName: string;
    onClose: () => void;
    initialNote?: string;
    isDrumKit: boolean;
    onSave?: (note: string) => void;
    onDelete?: () => void;
};

export default function NoteDialog({ trackName, initialNote, isDrumKit, onClose, onSave, onDelete }: NoteDialogProps) {
    const [note, setNote] = useState<string | null>(initialNote ?? null);
    // Imported or demo notes may use flats, while the default list uses sharps.
    const sounds = isDrumKit ? [...drumNames.keys()] : notes;
    const options = initialNote && !sounds.includes(initialNote) ? [...sounds, initialNote] : sounds;

    return (
        <Dialog open onClose={onClose} fullWidth maxWidth="xs">
            <DialogTitle>{!onSave ? "Drum hit in" : initialNote ? "Edit note in" : "Add note to"} {trackName}</DialogTitle>
            <DialogContent>
                {onSave ? <Autocomplete
                    options={options}
                    getOptionLabel={(pitch) => isDrumKit ? drumNames.get(pitch) ?? pitch : pitch}
                    value={note}
                    onChange={(_, pitch) => setNote(pitch)}
                    renderInput={(params) => <TextField {...params} autoFocus label="Note" />}
                    sx={{ mt: 1 }}
                /> : <Typography>{initialNote && (drumNames.get(initialNote) ?? initialNote)}</Typography>}
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose} sx={onDelete ? { mr: "auto" } : undefined}>Cancel</Button>
                {onDelete && (
                    <Button color="error" onClick={onDelete}>
                        {onSave && !isDrumKit ? "Delete note" : "Delete hit"}
                    </Button>
                )}
                {onSave && <Button
                    variant="contained"
                    disabled={note === null}
                    onClick={() => {
                        if (note !== null) onSave(note);
                    }}
                >
                    {initialNote ? "Save note" : "Add note"}
                </Button>}
            </DialogActions>
        </Dialog>
    );
}
