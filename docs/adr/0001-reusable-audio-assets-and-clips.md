---
status: accepted
---

# Store reusable audio assets separately from Songs

Anybeat will store uploaded audio files in its persistent backend volume, keep asset IDs and metadata in SQLite, and let Songs refer to those IDs through Audio clips on Audio tracks. This separates a reusable recording from each placement of it on a timeline, avoids embedding large audio files in Song JSON, and allows one asset to appear in multiple Songs. Note tracks retain MIDI instruments and note blocks; Audio tracks hold clips, and AI edits preserve those tracks while changing note tracks.

## Consequences

- The upload creates an Audio asset immediately, independently of saving a Song. Assets remain in a library shared by everyone with access to the prototype, even if a Song edit is discarded; the first version has no asset deletion. Uploading also places a clip in the open Song, and users can place clips from the existing library.
- The backend accepts MP3, WAV, and Ogg audio up to 25 MB, validates the upload, and serves saved files for browser playback. It does not convert formats.
- A clip starts its recording from the beginning at its timeline position. Playback stops when the recording ends or the Song loop boundary is reached, and the clip starts again in the next loop. Clips may overlap, and one asset may be placed multiple times.
- Audio tracks join Play all and use the same per-track play, pause, seek, and reset controls as note tracks. Clips can be moved or removed and are displayed as labeled rectangles; trimming, volume, speed, and waveform controls are outside the first version.
