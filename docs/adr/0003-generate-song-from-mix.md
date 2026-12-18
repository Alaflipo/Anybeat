---
status: accepted
---

# Generate a separate Song from a temporary Mix

Combine Songs sends the placed source IDs and start times to the backend. The backend reloads saved Songs rather than trusting browser copies, gives OpenAI their note tracks and timeline entrances, checks that each source's generated note tracks enter at the placed time, and saves the validated Song as a new record. The original Songs and the temporary Mix remain unchanged. The result appears below the Mix for immediate playback comparison and in the saved Song library. If the Mix changes afterward, the preview identifies the result as coming from an earlier arrangement.

Uploaded Audio assets and Audio clips inside source Songs are copied to the generated Song at their arranged times. OpenAI receives their timing metadata but not the recording bytes, so it cannot hear or reharmonize those recordings. The Song model does not store per clip volume or mute, so those Mix playback controls do not transfer to the generated Song.

Generation requires at least two Song placements and accepts up to eight placements, a 60 second Mix, and 320 source note blocks to bound the request and response. If OpenAI returns an invalid arrangement, nothing is saved.
