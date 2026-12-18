# Anybeat

Anybeat uses a looping timeline to arrange and play music.

## Language

**Song**

A looping timeline with a shared duration and one or more tracks.

**Mix**

A temporary, finite timeline that combines placements of saved Songs and Audio assets for playback.

**Mix clip**

One placement of a saved Song or Audio asset on a Mix, with its own start time.

**Generation prompt**

The original text instruction used to generate a Song. It remains the Song's provenance after later edits.

**Track**

A row in a Song that holds either note blocks or audio clips.

**Note track**

A Track that holds note blocks and has one assigned instrument.

**Audio track**

A Track that holds audio clips.

**Note block**  
The timeline representation of a single pitched note or drum hit with a start time and duration.

**Audio asset**

A reusable uploaded audio recording that can be used in multiple Songs.
_Avoid_: Sound file, uploaded sound

**Audio clip**

The placement of an Audio asset on a Song's timeline.
_Avoid_: MP3 block

**Instrumental interpretation**

A Song generated from an Audio asset that uses instruments to represent the recording's recognizable sounds over its full duration.

**Playhead**

The timeline marker for the current position in the loop.

**Seek**

Moves the playhead to a chosen position for the next playback.

**Pause**

Halts playback and holds the playhead at its current position so playback can resume there.

**Reset**

Ends the current playback session and returns the playhead to the beginning, ready for the next Play.
