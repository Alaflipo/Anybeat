import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock, patch

import httpx
from fastapi.testclient import TestClient

from main import app
from songs import Song


SONG = {
    "name": "Evening",
    "loopSeconds": 8,
    "tracks": [
        {
            "id": "drums",
            "name": "Drums",
            "instrument": "drum-kit",
            "blocks": [
                {"id": "kick", "start": 0, "duration": 0.25, "note": "C2", "velocity": 94},
                {"id": "snare", "start": 1, "duration": 0.25, "note": "D2"},
            ],
        },
        {"id": "piano", "name": "Piano", "instrument": "program:0", "blocks": []},
    ],
}

GENERATED_SONG = {
    "name": SONG["name"],
    "bars": 4,
    "tracks": [
        {
            **SONG["tracks"][0],
            "blocks": [
                {"id": "kick", "startStep": 0, "durationSteps": 2, "note": "C2", "velocity": 94},
                {"id": "snare", "startStep": 8, "durationSteps": 2, "note": "D2", "velocity": None},
            ],
        },
        {
            **SONG["tracks"][1],
            "blocks": [
                {"id": "piano-g4", "startStep": 8, "durationSteps": 4, "note": "G4", "velocity": None},
            ],
        },
    ],
}


def openai_output(value: dict) -> Mock:
    response = Mock()
    response.json.return_value = {
        "status": "completed",
        "output": [{"type": "message", "content": [{"type": "output_text", "text": json.dumps(value)}]}],
    }
    return response


class SongApiTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        path = Path(directory) / "library.sqlite3"
        self.db_path = path
        self.enterContext(patch.dict(os.environ, {"ANYBEAT_DB_PATH": str(path)}))

    def test_manual_demo_import_preserves_existing_songs_and_edits(self):
        def import_demos():
            result = subprocess.run(
                [sys.executable, "-m", "import_demo_songs"],
                cwd=Path(__file__).parent,
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)

        with TestClient(app) as client:
            self.assertEqual(client.get("/api/songs").json(), [])
            existing = client.post("/api/songs", json={**SONG, "name": "Original"}).json()

            import_demos()
            summaries = client.get("/api/songs").json()
            self.assertEqual(len(summaries), 20)
            self.assertEqual(sum(summary["name"] == "Original" for summary in summaries), 2)
            for summary in summaries:
                with self.subTest(song_id=summary["id"]):
                    self.assertEqual(client.get(f"/api/songs/{summary['id']}").status_code, 200)
            original_id = "demo-original"
            original = client.get(f"/api/songs/{original_id}").json()
            self.assertEqual(original["name"], "Original")
            self.assertTrue(original["tracks"][0]["blocks"])

            renamed = {**original, "name": "Edited demo"}
            self.assertEqual(
                client.put(f"/api/songs/{original_id}", json={
                    key: value for key, value in renamed.items() if key != "id"
                }).status_code,
                200,
            )

            import_demos()
            self.assertEqual(len(client.get("/api/songs").json()), 20)
            self.assertEqual(client.get(f"/api/songs/{original_id}").json(), renamed)
            self.assertEqual(client.get(f"/api/songs/{existing['id']}").json(), existing)

    def test_song_survives_app_restart(self):
        with TestClient(app) as client:
            response = client.post("/api/songs", json=SONG)
            self.assertEqual(response.status_code, 201, response.text)
            song_id = response.json()["id"]

        with TestClient(app) as client:
            response = client.get(f"/api/songs/{song_id}")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json(), {"id": song_id, **SONG})

    def test_tempo_and_time_signature_survive_update_and_ai_edit(self):
        time_signature = {"numerator": 3, "denominator": 4}
        song_with_tempo = {**SONG, "bpm": 96.5, "timeSignature": time_signature}
        with TestClient(app) as client:
            response = client.post("/api/songs", json=song_with_tempo)
            self.assertEqual(response.status_code, 201, response.text)
            song_id = response.json()["id"]
            path = f"/api/songs/{song_id}"

            response = client.put(path, json={**song_with_tempo, "bpm": 72})
            self.assertEqual(response.status_code, 200, response.text)
            saved = client.get(path).json()
            self.assertEqual(saved["bpm"], 72)
            self.assertEqual(saved["timeSignature"], time_signature)

            with patch("song_routes.edit_song", return_value=Song.model_validate(SONG)) as edit:
                response = client.post(f"{path}/edit", json={"prompt": "Change the melody"})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(edit.call_args.args[1].bpm, 72)
            saved = client.get(path).json()
            self.assertEqual(saved["bpm"], 72)
            self.assertEqual(saved["timeSignature"], time_signature)

    def test_ai_edit_uses_saved_meter_and_preserves_untouched_timing(self):
        time_signature = {"numerator": 3, "denominator": 4}
        original_hit = {**SONG["tracks"][0]["blocks"][0], "start": 0.04, "duration": 0.19}
        original = {
            **SONG, "bpm": 120, "timeSignature": time_signature, "loopSeconds": 3,
            "tracks": [{**SONG["tracks"][0], "blocks": [original_hit, SONG["tracks"][0]["blocks"][1]]}],
        }
        edited = {
            "name": SONG["name"], "loopSteps": None,
            "tracks": [
                {**SONG["tracks"][0], "blocks": [
                    {"id": "kick", "note": "C2", "velocity": 94, "timing": None},
                    {"id": "snare", "note": "D2", "velocity": None, "timing": {"startStep": 12, "durationSteps": 1}},
                ]},
                {**SONG["tracks"][1], "blocks": [
                    {"id": "piano-g4", "note": "G4", "velocity": None, "timing": {"startStep": 16, "durationSteps": 4}},
                ]},
            ],
        }
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}), TestClient(app) as client:
            song_id = client.post("/api/songs", json=original).json()["id"]
            path = f"/api/songs/{song_id}"
            with patch("httpx.post", return_value=openai_output(edited)) as post:
                response = client.post(f"{path}/edit", json={"prompt": "Move the snare to bar two and add piano."})
            self.assertEqual(response.status_code, 200, response.text)
            saved = response.json()
            self.assertEqual(saved["timeSignature"], time_signature)
            self.assertEqual(saved["bpm"], 120)
            self.assertEqual(saved["loopSeconds"], 3)
            self.assertEqual(saved["tracks"][0]["blocks"][0], original_hit)
            self.assertEqual(saved["tracks"][0]["blocks"][1]["start"], 1.5)
            self.assertEqual(saved["tracks"][1]["blocks"][0]["start"], 2)
            self.assertEqual(saved["tracks"][1]["blocks"][0]["duration"], 0.5)
            self.assertEqual(client.get(path).json(), saved)

            request = post.call_args.kwargs["json"]
            self.assertIn("fixed at 3/4", request["instructions"])
            self.assertIn("beats start at steps 0, 4, 8; bar 2 starts at 12", request["instructions"])
            current_song = json.loads(request["input"].removeprefix("Existing Song:\n").split("\n\n", 1)[0])
            self.assertEqual(current_song["timeSignature"], time_signature)
            self.assertEqual(current_song["loopSteps"], 24)
            self.assertEqual(current_song["tracks"][0]["blocks"][0]["timing"]["startStep"], 0.32)

    def test_ai_edit_rejects_invalid_timing_without_saving(self):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}), TestClient(app) as client:
            original = client.post("/api/songs", json=SONG).json()
            path = f"/api/songs/{original['id']}"
            for timing in (None, {"startStep": 1.5, "durationSteps": 1}, {"startStep": 63, "durationSteps": 2}):
                with self.subTest(timing=timing):
                    edited = {
                        "name": SONG["name"], "loopSteps": None,
                        "tracks": [{**SONG["tracks"][1], "blocks": [
                            {"id": "new-note", "note": "C4", "velocity": None, "timing": timing},
                        ]}],
                    }
                    with patch("httpx.post", return_value=openai_output(edited)):
                        response = client.post(f"{path}/edit", json={"prompt": "Add piano."})
                    self.assertEqual(response.status_code, 502, response.text)
                    self.assertEqual(client.get(path).json(), original)

    def test_generation_saves_a_playable_song_with_its_prompt(self):
        time_signature = {"numerator": 3, "denominator": 4}
        generated = {**GENERATED_SONG, "name": "Happy Loop"}
        responses = [openai_output(time_signature), openai_output(generated)]
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}), patch("httpx.post", side_effect=responses) as post:
            with TestClient(app) as client:
                prompt = "  create a fast, happy waltz  "
                response = client.post("/api/songs/generate", json={"prompt": prompt, "bpm": 80})
                self.assertEqual(response.status_code, 201, response.text)
                saved = response.json()
                self.assertEqual(saved["name"], "Happy Loop")
                self.assertEqual(saved["generationPrompt"], prompt)
                self.assertEqual(saved["bpm"], 80)
                self.assertEqual(saved["timeSignature"], time_signature)
                self.assertEqual(saved["loopSeconds"], 9)
                self.assertEqual(saved["tracks"][0]["blocks"][1]["start"], 1.5)
                self.assertEqual(saved["tracks"][1]["blocks"][0]["start"], 1.5)
                self.assertEqual(saved["tracks"][1]["blocks"][0]["duration"], 0.75)
                meter_request, composition_request = [call.kwargs["json"] for call in post.call_args_list]
                self.assertEqual(meter_request["input"], prompt)
                self.assertIn("waltz normally uses 3/4", meter_request["instructions"])
                self.assertIn("80 BPM", composition_request["instructions"])
                self.assertIn("fixed at 3/4", composition_request["instructions"])
                self.assertIn("beats start at steps 0, 4, 8", composition_request["instructions"])
                self.assertNotIn("timeSignature", composition_request["text"]["format"]["schema"]["properties"])
                self.assertEqual(client.get(f"/api/songs/{saved['id']}").json(), saved)
                self.assertEqual(client.get("/api/songs").json()[0]["id"], saved["id"])

    def test_ollama_generation_uses_prompt_tempo_and_shared_grid(self):
        with patch("ollama_song_generation.ollama.Client") as create_client, TestClient(app) as client:
            chat = create_client.return_value.chat
            time_signature = {"numerator": 7, "denominator": 8}
            for prompt, bpm in (("slow piano", 80), ("fast piano", 150), ("slow piano at 92.5 BPM", 92.5), ("play piano", 120)):
                with self.subTest(prompt=prompt):
                    chat.reset_mock()
                    chat.side_effect = [
                        Mock(message=Mock(content=json.dumps(time_signature))),
                        Mock(message=Mock(content=json.dumps(GENERATED_SONG))),
                    ]
                    response = client.post("/api/songs/generate/ollama", json={"prompt": prompt})
                    self.assertEqual(response.status_code, 201, response.text)
                    song = response.json()
                    self.assertEqual(song["bpm"], bpm)
                    self.assertEqual(song["timeSignature"], time_signature)
                    self.assertAlmostEqual(song["loopSeconds"], 14 * 60 / bpm)
                    self.assertAlmostEqual(song["tracks"][0]["blocks"][1]["start"], 2 * 60 / bpm)
                    self.assertAlmostEqual(song["tracks"][1]["blocks"][0]["start"], 2 * 60 / bpm)
                    meter_request, composition_request = [call.kwargs for call in chat.call_args_list]
                    self.assertIn("numerator", meter_request["format"]["properties"])
                    self.assertIn("fixed at 7/8", composition_request["messages"][0]["content"])
                    self.assertIn(f"{bpm:g} BPM", chat.call_args.kwargs["messages"][0]["content"])
                    self.assertIn("bars", chat.call_args.kwargs["format"]["properties"])

    def test_generation_constrains_drum_hit_notes_to_midi_pitches(self):
        def openai_response_for_schema(*args, **kwargs):
            note_schema = kwargs["json"]["text"]["format"]["schema"]["properties"]["tracks"]["items"]["properties"]["blocks"]["items"]["properties"]["note"]
            note = "C2" if "C2" in note_schema.get("enum", []) and "drum:36" not in note_schema["enum"] else "drum:36"
            generated = {
                **GENERATED_SONG,
                "tracks": [{
                    **GENERATED_SONG["tracks"][0],
                    "blocks": [{**GENERATED_SONG["tracks"][0]["blocks"][0], "note": note}],
                }],
            }
            response = Mock()
            response.json.return_value = {
                "status": "completed",
                "output": [{"type": "message", "content": [{"type": "output_text", "text": json.dumps(generated)}]}],
            }
            return response

        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}), patch("httpx.post", side_effect=openai_response_for_schema):
            with TestClient(app) as client:
                response = client.post("/api/songs/generate", json={"prompt": "a song with drums in 4/4"})
                self.assertEqual(response.status_code, 201, response.text)
                self.assertEqual(response.json()["tracks"][0]["blocks"][0]["note"], "C2")

    def test_editing_generated_song_keeps_original_prompt(self):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}), patch("httpx.post", return_value=openai_output(GENERATED_SONG)) as post:
            with TestClient(app) as client:
                prompt = "an evening song in 3/4"
                generated = client.post("/api/songs/generate", json={"prompt": prompt})
                self.assertEqual(generated.status_code, 201, generated.text)
                saved = generated.json()
                self.assertEqual(saved["timeSignature"], {"numerator": 3, "denominator": 4})
                post.assert_called_once()
                self.assertIn("fixed at 3/4", post.call_args.kwargs["json"]["instructions"])
                edited = {**SONG, "name": "Edited", "bpm": saved["bpm"], "timeSignature": saved["timeSignature"]}
                response = client.put(f"/api/songs/{saved['id']}", json=edited)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json(), {"id": saved["id"], **edited, "generationPrompt": prompt})
                self.assertEqual(client.get(f"/api/songs/{saved['id']}").json(), response.json())

    def test_generation_failures_save_nothing(self):
        invalid = {**GENERATED_SONG, "tracks": [{**GENERATED_SONG["tracks"][0], "instrument": "program:128"}]}
        off_grid = {**GENERATED_SONG, "tracks": [{
            **GENERATED_SONG["tracks"][0],
            "blocks": [{**GENERATED_SONG["tracks"][0]["blocks"][0], "startStep": 0.5}],
        }]}
        out_of_loop = {**GENERATED_SONG, "bars": 1, "tracks": [{
            **GENERATED_SONG["tracks"][0],
            "blocks": [{**GENERATED_SONG["tracks"][0]["blocks"][0], "startStep": 11}],
        }]}
        for output in (invalid, {**GENERATED_SONG, "bars": 5}, {**GENERATED_SONG, "tracks": []}, off_grid, out_of_loop):
            with self.subTest(output=output):
                with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}), patch("httpx.post", return_value=openai_output(output)) as post:
                    with TestClient(app) as client:
                        response = client.post("/api/songs/generate", json={"prompt": "make a song in 3/4"})
                        self.assertEqual(response.status_code, 502, response.text)
                        self.assertEqual(client.get("/api/songs").json(), [])
                        post.assert_called_once()

    def test_generation_rejects_invalid_input_and_missing_configuration(self):
        with patch("httpx.post") as post, patch.dict(os.environ, {"OPENAI_API_KEY": ""}):
            with TestClient(app) as client:
                for prompt in ("", "   ", 42):
                    with self.subTest(prompt=prompt):
                        self.assertEqual(client.post("/api/songs/generate", json={"prompt": prompt}).status_code, 422)
                for bpm in (0, 1001, "90"):
                    self.assertEqual(client.post("/api/songs/generate", json={"prompt": "happy", "bpm": bpm}).status_code, 422)
                self.assertEqual(client.post("/api/songs/generate", json={"prompt": "happy"}).status_code, 503)
                self.assertEqual(client.get("/api/songs").json(), [])
                post.assert_not_called()

    def test_openai_error_saves_nothing_and_does_not_expose_credentials(self):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "secret-test-key"}), patch("httpx.post", side_effect=httpx.TimeoutException("timed out")):
            with TestClient(app) as client:
                response = client.post("/api/songs/generate", json={"prompt": "happy"})
                self.assertEqual(response.status_code, 502, response.text)
                self.assertNotIn("secret-test-key", response.text)
                self.assertEqual(client.get("/api/songs").json(), [])

    def test_incomplete_or_malformed_openai_response_saves_nothing(self):
        for payload in (
            {"status": "incomplete", "output": []},
            {"status": "completed", "output": None},
            {"status": "completed", "output": [None]},
            [],
        ):
            with self.subTest(payload=payload):
                openai_response = Mock()
                openai_response.json.return_value = payload
                with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}), patch("httpx.post", return_value=openai_response):
                    with TestClient(app) as client:
                        response = client.post("/api/songs/generate", json={"prompt": "happy"})
                        self.assertEqual(response.status_code, 502, response.text)
                        self.assertEqual(client.get("/api/songs").json(), [])

    def test_existing_library_is_migrated_without_losing_songs(self):
        with closing(sqlite3.connect(self.db_path)) as connection, connection:
            connection.execute(
                "CREATE TABLE songs (id TEXT PRIMARY KEY, name TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
            )
            connection.execute(
                "INSERT INTO songs VALUES (?, ?, ?, ?, ?)",
                ("old-song", SONG["name"], json.dumps({key: SONG[key] for key in ("loopSeconds", "tracks")}), "old", "old"),
            )
        with TestClient(app) as client:
            response = client.get("/api/songs/old-song")
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json(), {"id": "old-song", **SONG})

    def test_list_and_update_songs_with_duplicate_names(self):
        with TestClient(app) as client:
            self.assertEqual(client.get("/api/songs").json(), [])
            first = client.post("/api/songs", json=SONG).json()["id"]
            second = client.post("/api/songs", json=SONG).json()["id"]
            self.assertNotEqual(first, second)
            summaries = client.get("/api/songs").json()
            self.assertEqual([song["id"] for song in summaries], [second, first])
            self.assertEqual(summaries[0]["name"], "Evening")
            self.assertGreaterEqual(summaries[0]["updatedAt"], summaries[1]["updatedAt"])

            changed = {**SONG, "loopSeconds": 12, "tracks": SONG["tracks"][::-1]}
            response = client.put(f"/api/songs/{first}", json=changed)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json(), {"id": first, **changed})
            self.assertEqual(client.get(f"/api/songs/{first}").json(), response.json())
            self.assertEqual(client.get(f"/api/songs/{second}").json(), {"id": second, **SONG})
            self.assertEqual([song["id"] for song in client.get("/api/songs").json()], [first, second])

    def test_invalid_song_leaves_saved_data_unchanged(self):
        with TestClient(app) as client:
            song_id = client.post("/api/songs", json=SONG).json()["id"]
            for invalid in (
                {**SONG, "loopSeconds": 0.5},
                {**SONG, "tracks": []},
                {**SONG, "tracks": [{**SONG["tracks"][0], "instrument": "program:128"}]},
            ):
                with self.subTest(invalid=invalid):
                    self.assertEqual(client.post("/api/songs", json=invalid).status_code, 422)
                    self.assertEqual(client.put(f"/api/songs/{song_id}", json=invalid).status_code, 422)

            self.assertEqual(client.get(f"/api/songs/{song_id}").json(), {"id": song_id, **SONG})
            self.assertEqual(len(client.get("/api/songs").json()), 1)

    def test_unknown_song_returns_not_found(self):
        with TestClient(app) as client:
            self.assertEqual(client.get("/api/songs/unknown").status_code, 404)
            self.assertEqual(client.put("/api/songs/unknown", json=SONG).status_code, 404)

    def test_nonfinite_json_number_returns_validation_error(self):
        with TestClient(app) as client:
            song_id = client.post("/api/songs", json=SONG).json()["id"]
            payload = '{"name":"Invalid","loopSeconds":1e309,"tracks":[]}'
            for method, url in (("POST", "/api/songs"), ("PUT", f"/api/songs/{song_id}")):
                with self.subTest(method=method):
                    response = client.request(
                        method, url, content=payload, headers={"Content-Type": "application/json"}
                    )
                    self.assertEqual(response.status_code, 422, response.text)
            self.assertEqual(client.get(f"/api/songs/{song_id}").json(), {"id": song_id, **SONG})
