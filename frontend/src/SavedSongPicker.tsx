import ArrowDropDownIcon from "@mui/icons-material/ArrowDropDown";
import DeleteIcon from "@mui/icons-material/Delete";
import { Box, Button, IconButton, Popover, Typography } from "@mui/material";
import { useId, useState } from "react";
import type { SongSummary } from "./songApi";

type Props = {
    songs: readonly SongSummary[];
    selectedId?: string;
    disabled: boolean;
    onSelect: (song: SongSummary) => void;
    onDelete: (song: SongSummary) => void;
};

export default function SavedSongPicker({ songs, selectedId, disabled, onSelect, onDelete }: Props) {
    const [anchor, setAnchor] = useState<HTMLElement | null>(null);
    const panelId = useId();
    const selected = songs.find((song) => song.id === selectedId);

    return (
        <>
            <Button
                variant="outlined"
                endIcon={<ArrowDropDownIcon />}
                disabled={disabled || songs.length === 0}
                aria-label={selected ? `Saved songs, current song ${selected.name}` : "Saved songs"}
                aria-haspopup="dialog"
                aria-expanded={Boolean(anchor)}
                aria-controls={anchor ? panelId : undefined}
                onClick={(event) => setAnchor(event.currentTarget)}
                sx={{
                    justifyContent: "space-between",
                    width: "min(100%, 250px)",
                    color: "text.primary",
                    borderColor: "divider",
                }}
            >
                <Typography component="span" variant="inherit" noWrap>{selected?.name ?? "Saved songs"}</Typography>
            </Button>
            <Popover
                open={Boolean(anchor)}
                anchorEl={anchor}
                onClose={() => setAnchor(null)}
                anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
                slotProps={{ paper: {
                    id: panelId,
                    role: "dialog",
                    "aria-label": "Saved songs",
                    sx: { width: 340, maxWidth: "calc(100vw - 32px)", maxHeight: "min(22rem, 65dvh)", overflowY: "auto" },
                } }}
            >
                <Box component="ul" sx={{ listStyle: "none", m: 0, p: 0.75 }}>
                    {songs.map((song) => (
                        <Box component="li" key={song.id} sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
                            <Button
                                aria-current={song.id === selectedId ? "true" : undefined}
                                onClick={() => {
                                    setAnchor(null);
                                    onSelect(song);
                                }}
                                sx={{ flex: 1, minWidth: 0, justifyContent: "flex-start", textAlign: "left", color: "text.primary" }}
                            >
                                <Typography component="span" variant="inherit" noWrap>{song.name}</Typography>
                            </Button>
                            <IconButton
                                size="small"
                                sx={{ color: "text.primary" }}
                                aria-label={`Delete saved song ${song.name}`}
                                title={`Delete ${song.name}`}
                                onClick={() => {
                                    setAnchor(null);
                                    onDelete(song);
                                }}
                            >
                                <DeleteIcon fontSize="small" />
                            </IconButton>
                        </Box>
                    ))}
                </Box>
            </Popover>
        </>
    );
}
