"""Save As invalidation is required even when Live retains its Song object."""
import pathlib
import sys
import unittest
from types import SimpleNamespace
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from TRAX_Companion_v1.reader import SessionReader
from TRAX_Companion_v1.protocol import ProtocolError, validate_request


class SavedIdentityTests(unittest.TestCase):
    def test_save_as_invalidates_connection_scoped_session(self):
        song = SimpleNamespace(file_path="/test/first.als", tracks=[])
        reader = SessionReader(lambda: song, lambda: SimpleNamespace(), "live_test")
        before = reader.snapshot()
        self.assertEqual(before["identity"]["savedPath"], "/test/first.als")
        self.assertFalse(before["identity"]["verifiedDisposable"])
        song.file_path = "/test/second.als"
        self.assertNotEqual(before["sessionId"], reader.snapshot()["sessionId"])

    def test_unusable_paths_are_not_reported_as_saved_identity(self):
        for path in ("", "relative.als", "/test/a\n.als", "/test/a.wav", "/" + "x" * 4096 + ".als"):
            self.assertIsNone(SessionReader.saved_path(SimpleNamespace(file_path=path)))

    def test_disposable_protocol_never_accepts_native_objects_or_paths(self):
        base = {"version": 1, "id": "req", "clientId": "test", "connectionId": "live_test", "method": "native_test_create", "params": {"operationId": "proof_a", "sessionId": "session_a", "expectedRevision": "a" * 64, "trackId": "track_a"}}
        self.assertEqual(validate_request(base, "live_test"), base)
        for params in ({**base["params"], "path": "/test/a.als"}, {**base["params"], "trackId": {"eval": "anything"}}, {}):
            with self.assertRaises(ProtocolError):
                validate_request({**base, "params": params}, "live_test")


if __name__ == "__main__":
    unittest.main()
