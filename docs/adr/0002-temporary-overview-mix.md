---
status: accepted
---

# Keep the overview Mix separate from saved Songs

The overview will arrange Mix clips that refer to existing Songs or Audio assets without changing either source or saving the Mix to the backend. A Song remains a looping, editable composition, while a Mix is a finite listening arrangement that plays each placed Song for one loop and each placed Audio asset once. Keeping these models separate avoids treating a complete Song as a note or Audio track in another saved Song.

The Mix exists only in browser memory: it survives navigation between the editor and overview in the same tab, and disappears on refresh or tab close. Each clip has its own volume and mute controls; the Mix has shared play, pause, seek, and reset controls.

New clips start at the playhead, or at zero before playback. The Mix length follows the last clip end and grows as clips are moved. Clips can be moved or removed but not trimmed or sped up. Seeking into a clip begins at the corresponding point in its source. The editor and overview link to each other, and Mix clips appear as labeled rectangles with source type and duration rather than waveforms.

Each clip has its own lane and starts at 100% volume, adjustable from 0% to 100%. Volume and mute changes take effect during playback; adding, moving, or removing clips pauses playback first. The Mix stops and resets to zero at its end, and playback stops when leaving the overview while the arrangement remains in memory. When returning from the editor, Mix clips use the latest saved version of their source Songs and adjust their lengths if those Songs changed.
