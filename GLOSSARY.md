# Anybeat

Anybeat uses a looping timeline to arrange and play music.

## Language

balfbdldsabf
**Song**

A looping timeline with a shared duration and one or more tracks.

**Generation prompt**

The original text instruction used to generate a Song. It remains the Song's provenance after later edits.

**Track**

A row in an song that holds note blocks and has one assigned instrument.

**Note block**  
The timeline representation of a single pitched note or drum hit with a start time and duration.

**Playhead**

The timeline marker for the current position in the loop.

**Seek**

Moves the playhead to a chosen position for the next playback.

**Pause**

Halts playback and holds the playhead at its current position so playback can resume there.

**Reset**

Ends the current playback session and returns the playhead to the beginning, ready for the next Play.
