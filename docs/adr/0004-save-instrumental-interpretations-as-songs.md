---
status: accepted
---

# Save instrumental interpretations as standalone Songs

Users can choose to generate a Song from any Audio asset in the Audio library. Generation uses the entire recording and represents its recognizable sounds with instruments over the same duration. On success, Anybeat saves the result in the database as a regular editable Song that can be opened from the Song library and placed in a Mix.

The saved Song is independent of its source. Anybeat uses the Audio asset during generation and stores no source asset ID or other link to the recording on the result. This keeps the feature within the existing Song library and means Anybeat cannot later look up the original recording from the saved Song.
