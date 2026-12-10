import os
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient

from main import app


class AudioAssetApiTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"ANYBEAT_DB_PATH": str(Path(directory) / "songs.sqlite3")}))

    def test_uploaded_asset_is_reusable_after_restart(self):
        wav = b"RIFF" + (40).to_bytes(4, "little") + b"WAVEfmt " + b"\x00" * 32
        with TestClient(app) as client:
            upload = client.post("/api/audio", files={"file": ("tap.wav", wav, "audio/wav")})
            self.assertEqual(upload.status_code, 201, upload.text)
            asset = upload.json()
            self.assertEqual(asset["name"], "tap.wav")
            self.assertEqual(client.get("/api/audio").json(), [asset])
            self.assertEqual(client.get(f"/api/audio/{asset['id']}").content, wav)

        with TestClient(app) as client:
            self.assertEqual(client.get("/api/audio").json(), [asset])
            self.assertEqual(client.get(f"/api/audio/{asset['id']}").content, wav)

    def test_rejects_non_audio_upload(self):
        with TestClient(app) as client:
            response = client.post("/api/audio", files={"file": ("fake.mp3", b"not audio", "audio/mpeg")})
            self.assertEqual(response.status_code, 415)
            self.assertEqual(client.get("/api/audio").json(), [])

    def test_song_reuses_asset_and_ai_edit_preserves_audio_track(self):
        wav = b"RIFF" + (40).to_bytes(4, "little") + b"WAVEfmt " + b"\x00" * 32
        note_track = {"id": "notes", "name": "Piano", "instrument": "program:0", "blocks": []}
        with TestClient(app) as client:
            asset = client.post("/api/audio", files={"file": ("tap.wav", wav, "audio/wav")}).json()
            audio_track = {"kind": "audio", "id": "recordings", "name": "Audio", "clips": [
                {"id": "first", "assetId": asset["id"], "start": 1, "duration": 2},
                {"id": "second", "assetId": asset["id"], "start": 1.5, "duration": 2},
            ]}
            song = {"name": "Mix", "loopSeconds": 8, "tracks": [note_track, audio_track]}
            saved = client.post("/api/songs", json=song)
            self.assertEqual(saved.status_code, 201, saved.text)
            song_id = saved.json()["id"]
            self.assertEqual(client.get(f"/api/songs/{song_id}").json()["tracks"][1], audio_track)

            response = Mock()
            response.json.return_value = {"status": "completed", "output": [{"type": "message", "content": [
                {"type": "output_text", "text": json.dumps({**song, "tracks": [note_track]})}
            ]}]}
            with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}), patch("httpx.post", return_value=response):
                edited = client.post(f"/api/songs/{song_id}/edit", json={"prompt": "change the piano"})
            self.assertEqual(edited.status_code, 200, edited.text)
            self.assertEqual(edited.json()["tracks"][1], audio_track)

    def test_song_rejects_missing_asset(self):
        song = {"name": "Broken", "loopSeconds": 8, "tracks": [{"kind": "audio", "id": "audio",
            "name": "Audio", "clips": [{"id": "clip", "assetId": "missing", "start": 0, "duration": 1}]}]}
        with TestClient(app) as client:
            response = client.post("/api/songs", json=song)
            self.assertEqual(response.status_code, 422)


if __name__ == "__main__":
    unittest.main()
