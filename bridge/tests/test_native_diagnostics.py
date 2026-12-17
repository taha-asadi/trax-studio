"""Fixed API diagnostics against fake objects. These tests do not establish native support."""
import json
import pathlib
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from TRAX_Companion_v1.protocol import ProtocolError, validate_request
from TRAX_Companion_v1.reader import (SessionReader, MAX_API_DOC_CHARS, CLIP_API_METHODS, NOTE_API_FIELDS,
                                      SONG_VIEW_SELECTION_MEMBERS, SONG_TRANSPORT_MEMBERS)


class NativeDiagnosticsTests(unittest.TestCase):
    def fixture(self):
        def never_call(*_args, **_kwargs):
            self.fail("Diagnostics invoked a native operation")
        never_call.__doc__ = "Observed Python signature (self, start_time, length)"
        track = SimpleNamespace(name="MIDI", has_midi_input=True, is_frozen=False, arrangement_clips=[],
                                devices=[], create_midi_clip=never_call, delete_clip=never_call,
                                duplicate_clip_to_arrangement=never_call)
        song = SimpleNamespace(tracks=[track], view=SimpleNamespace(selected_track=track),
                               file_path="/test/TRAX disposable/TRAX.als", name="TRAX", tempo=126.)
        application = SimpleNamespace(get_major_version=lambda: 12, get_minor_version=lambda: 4,
                                      get_bugfix_version=lambda: 6)
        reader = SessionReader(lambda: song, lambda: application, "live_diagnostics")
        class FakeClip:
            """A fake clip class; never instantiated."""
            start_time = property(never_call)
            get_notes_extended = never_call
            get_all_notes_extended = never_call
            add_new_notes = never_call
            def __init__(self):
                raise AssertionError("A native class was instantiated")
        class FakeNote:
            pitch = property(never_call)
            def __init__(self):
                raise AssertionError("A note was instantiated")
        live = SimpleNamespace(Clip=SimpleNamespace(Clip=FakeClip, MidiNoteSpecification=FakeNote))
        return song, reader, live

    def test_fixed_method_and_empty_parameters_only(self):
        request = {"version": 1, "id": "request1", "clientId": "diagnostic_client",
                   "connectionId": "live_diagnostics", "method": "inspect_native_api", "params": {}}
        self.assertEqual(validate_request(request, "live_diagnostics"), request)
        for params in ({"attribute": "delete_track"}, {"path": "/tmp"}, [], None):
            with self.assertRaises(ProtocolError):
                validate_request({**request, "params": params}, "live_diagnostics")

    def test_reports_actual_path_and_signatures_without_invoking_methods(self):
        song, reader, live = self.fixture()
        with patch.dict(sys.modules, {"Live": live}):
            result = reader.handle({"method": "inspect_native_api", "params": {}})
        self.assertEqual(result["identity"]["savedPath"], song.file_path)
        self.assertTrue(result["identity"]["savedPathReadable"])
        self.assertFalse(result["identity"]["verifiedDisposable"])
        self.assertEqual(result["hostVersion"], "12.4.6")
        self.assertTrue(result["selectedTrack"]["methods"]["create_midi_clip"]["callable"])
        self.assertIn("start_time", result["selectedTrack"]["methods"]["create_midi_clip"]["doc"])
        self.assertTrue(result["clipClass"]["fields"]["start_time"]["present"])
        self.assertFalse(result["clipClass"]["fields"]["end_time"]["present"])
        self.assertEqual(set(result["clipClass"]["methods"]), set(CLIP_API_METHODS))
        self.assertEqual(set(result["midiNoteSpecification"]["fields"]), set(NOTE_API_FIELDS))
        self.assertFalse(result["nativeEditing"])
        json.dumps(result, allow_nan=False)

    def test_runs_without_live_module(self):
        _, reader, _ = self.fixture()
        with patch.dict(sys.modules, {"Live": None}):
            result = reader.inspect_native_api()
        self.assertFalse(result["liveModulePresent"])
        self.assertFalse(result["clipClass"]["present"])
        self.assertFalse(result["midiNoteSpecification"]["present"])

    def test_track_and_session_identifiers_are_stable_and_match_snapshot(self):
        _, reader, live = self.fixture()
        with patch.dict(sys.modules, {"Live": live}):
            first = reader.inspect_native_api()
            second = reader.inspect_native_api()
            snapshot = reader.snapshot()
        self.assertEqual(first["sessionId"], second["sessionId"])
        self.assertEqual(first["selectedTrack"]["id"], snapshot["tracks"][0]["id"])

    def test_unsaved_and_unreadable_paths_are_distinct(self):
        song, reader, _ = self.fixture()
        song.file_path = ""
        self.assertEqual(reader.inspect_native_api()["identity"]["savedPath"], "")
        del song.file_path
        result = reader.inspect_native_api()
        self.assertIsNone(result["identity"]["savedPath"])
        self.assertFalse(result["identity"]["savedPathReadable"])

    def test_no_selected_track_is_supported(self):
        song, reader, _ = self.fixture()
        song.view.selected_track = None
        self.assertIsNone(reader.inspect_native_api()["selectedTrack"])

    def test_documentation_and_paths_are_bounded(self):
        song, reader, live = self.fixture()
        song.file_path = "/" + "x" * 5000
        song.name = "x" * 500
        live.Clip.Clip.add_new_notes.__doc__ = "x" * 5000
        with patch.dict(sys.modules, {"Live": live}):
            result = reader.inspect_native_api()
        self.assertEqual(len(result["identity"]["savedPath"]), 4096)
        self.assertTrue(result["identity"]["savedPathTruncated"])
        self.assertEqual(len(result["identity"]["name"]), 256)
        documentation = result["clipClass"]["methods"]["add_new_notes"]
        self.assertEqual(len(documentation["doc"]), MAX_API_DOC_CHARS)
        self.assertTrue(documentation["docTruncated"])
        self.assertLess(len(json.dumps(result)), 131072)

    def test_diagnostics_do_not_change_handshake_capabilities(self):
        _, reader, live = self.fixture()
        before = reader.handshake()
        with patch.dict(sys.modules, {"Live": live}):
            reader.inspect_native_api()
        self.assertEqual(reader.handshake(), before)

    def test_save_as_path_is_fresh_even_if_song_pointer_stays_same(self):
        song, reader, _ = self.fixture()
        before = reader.inspect_native_api()
        song.file_path = "/test/another-set.als"
        after = reader.inspect_native_api()
        self.assertNotEqual(before["sessionId"], after["sessionId"])
        self.assertNotEqual(before["identity"]["savedPath"], after["identity"]["savedPath"])

    def test_groove_diagnostic_reports_actual_values_and_missing_fields(self):
        song, reader, live = self.fixture()
        groove = SimpleNamespace(_live_ptr=404, name="Swing 16ths 66", base=3, quantization_amount=0.,
                                 random_amount=0., timing_amount=100., velocity_amount=0.)
        song.groove_pool = SimpleNamespace(grooves=[groove])
        song.groove_amount = 0.
        with patch.dict(sys.modules, {"Live": live}):
            result = reader.inspect_native_api()
        self.assertEqual(result["song"]["grooveValues"]["groove_amount"]["value"], 0.)
        self.assertEqual(result["groovePool"]["grooveCount"], 1)
        self.assertEqual(result["groovePool"]["grooves"][0]["nativePointer"], "404")
        self.assertEqual(result["groovePool"]["grooves"][0]["fields"]["timing_amount"]["value"], 100.)
        self.assertFalse(result["groovePool"]["fields"]["default_groove"]["present"])

    def test_groove_diagnostic_bounds_pool_without_claiming_full_coverage(self):
        song, reader, live = self.fixture()
        song.groove_pool = SimpleNamespace(grooves=[SimpleNamespace(_live_ptr=index, name="Test") for index in range(33)])
        with patch.dict(sys.modules, {"Live": live}):
            result = reader.inspect_native_api()
        self.assertEqual(result["groovePool"]["grooveCount"], 33)
        self.assertEqual(len(result["groovePool"]["grooves"]), 32)
        self.assertTrue(result["groovePool"]["truncated"])
        self.assertFalse(result["groovePool"]["grooves"][0]["fields"]["base"]["present"])
    # inspect_selection_api: read-only presence, nothing invoked, nothing verified.

    def selection_fixture(self, view_extra=None):
        def never_call(*_args, **_kwargs):
            self.fail("Selection diagnostics invoked a native member")
        track = SimpleNamespace(_live_ptr=7, name="Lead", has_midi_input=True, arrangement_clips=[], devices=[])
        view = SimpleNamespace(selected_track=track, selected_scene=None, follow_song=False, _private_member=never_call, **(view_extra or {}))
        song = SimpleNamespace(_live_ptr=1, tracks=[track], view=view, file_path="/test/TRAX disposable/TRAX.als", name="TRAX",
                               tempo=126., loop=True, loop_start=4., loop_length=8., current_song_time=16., is_playing=False,
                               record_mode=False, start_playing=never_call, stop_playing=never_call)
        application = SimpleNamespace(get_major_version=lambda: 12, get_minor_version=lambda: 4, get_bugfix_version=lambda: 6)
        reader = SessionReader(lambda: song, lambda: application, "live_diagnostics")
        return song, reader

    def test_selection_method_is_fixed_and_takes_empty_parameters_only(self):
        request = {"version": 1, "id": "request2", "clientId": "diagnostic_client",
                   "connectionId": "live_diagnostics", "method": "inspect_selection_api", "params": {}}
        self.assertEqual(validate_request(request, "live_diagnostics"), request)
        for params in ({"member": "start_playing"}, {"name": "time_selection"}, [], None, ""):
            with self.assertRaises(ProtocolError):
                validate_request({**request, "params": params}, "live_diagnostics")

    def test_selection_reports_presence_without_invoking_members(self):
        song, reader = self.selection_fixture(view_extra={"selected_clips": lambda: self.fail("selected_clips was called")})
        result = reader.handle({"method": "inspect_selection_api", "params": {}})
        self.assertEqual(set(result["songViewMembers"]), set(SONG_VIEW_SELECTION_MEMBERS))
        self.assertEqual(set(result["songMembers"]), set(SONG_TRANSPORT_MEMBERS))
        self.assertEqual(result["songViewMembers"]["selected_clips"], {"present": True, "callable": True, "type": "function"})
        self.assertEqual(result["songViewMembers"]["selected_track"]["type"], "SimpleNamespace")
        self.assertEqual(result["songViewMembers"]["time_selection"], {"present": False, "callable": False, "type": None})
        self.assertEqual(result["songMembers"]["start_playing"], {"present": True, "callable": True, "type": "function"})
        self.assertEqual(result["songMembers"]["loop"], {"present": True, "callable": False, "type": "bool"})
        self.assertFalse(result["songMembers"]["arrangement_overdub"]["present"])
        self.assertEqual(result["selectedTrack"]["name"], "Lead")
        self.assertEqual(result["selectedTrack"]["id"], reader.snapshot()["tracks"][0]["id"])
        self.assertEqual(result["hostVersion"], "12.4.6")
        self.assertEqual(result["connectionId"], "live_diagnostics")
        self.assertEqual(result["sessionId"], reader.snapshot()["sessionId"])
        self.assertIn("nothing invoked", result["coverage"])
        for member in list(result["songViewMembers"].values()) + list(result["songMembers"].values()):
            self.assertEqual(set(member), {"present", "callable", "type"})
        self.assertFalse(song.is_playing)
        json.dumps(result, allow_nan=False)

    def test_selection_public_names_are_bounded_and_public_only(self):
        song, reader = self.selection_fixture()
        class WideView:
            _private = 1
            __slots__ = ()
        for index in range(300):
            setattr(WideView, "member_%03d" % index, index)
        setattr(WideView, "n" * 120, True)
        song.view = WideView()
        result = reader.inspect_selection_api()
        names = result["songViewPublicNames"]
        self.assertEqual(len(names), 256)
        self.assertTrue(all(isinstance(name, str) and not name.startswith("_") and 0 < len(name) <= 80 for name in names))
        self.assertIn("member_000", names)
        self.assertNotIn("_private", names)
        self.assertNotIn("__class__", names)
        self.assertIn("loop", result["songPublicNames"])
        self.assertIn("start_playing", result["songPublicNames"])
        self.assertNotIn("_live_ptr", result["songPublicNames"])
        self.assertTrue(all(len(name) <= 80 for name in result["songPublicNames"]))
        self.assertIsNone(result["selectedTrack"])
        self.assertLess(len(json.dumps(result)), 65536)

    def test_selection_reports_loop_brace_values_read_only(self):
        song, reader = self.selection_fixture()
        result = reader.inspect_selection_api()
        self.assertEqual(result["loopBrace"], {"readable": True, "loopEnabled": True, "loopStartBeat": 4., "loopLengthBeats": 8.})
        self.assertEqual((song.loop, song.loop_start, song.loop_length, song.current_song_time), (True, 4., 8., 16.))
        song.loop = "on"
        song.loop_length = float("nan")
        result = reader.inspect_selection_api()
        self.assertEqual(result["loopBrace"], {"readable": False, "loopEnabled": None, "loopStartBeat": 4., "loopLengthBeats": None})
        del song.loop_start
        self.assertIsNone(reader.inspect_selection_api()["loopBrace"]["loopStartBeat"])

    def test_selection_time_selection_is_never_verified(self):
        _, reader = self.selection_fixture()
        absent = reader.inspect_selection_api()["timeSelection"]
        self.assertEqual(absent, {"verified": False, "reason": "no arrangement time-selection member found among candidates", "candidatesPresent": []})
        _, reader = self.selection_fixture(view_extra={"time_selection": None, "selected_clips": ()})
        present = reader.inspect_selection_api()["timeSelection"]
        self.assertFalse(present["verified"])
        self.assertEqual(present["candidatesPresent"], ["selected_clips", "time_selection"])
        self.assertTrue(present["reason"].startswith("candidate present but unverified: "))
        self.assertIn("time_selection", present["reason"])
        self.assertIn("selected_clips", present["reason"])
        self.assertIs(present["verified"], False)

    def test_selection_works_with_view_none_and_without_live_module(self):
        song, reader = self.selection_fixture()
        song.view = None
        with patch.dict(sys.modules, {"Live": None}):
            result = reader.handle({"method": "inspect_selection_api", "params": {}})
        self.assertIsNone(result["selectedTrack"])
        self.assertTrue(all(member == {"present": False, "callable": False, "type": None} for member in result["songViewMembers"].values()))
        self.assertEqual(result["songViewPublicNames"], [])
        self.assertEqual(result["songMembers"]["view"], {"present": True, "callable": False, "type": "NoneType"})
        self.assertEqual(result["timeSelection"]["candidatesPresent"], [])
        self.assertTrue(result["loopBrace"]["readable"])
        json.dumps(result, allow_nan=False)
        del song.view
        self.assertIsNone(reader.inspect_selection_api()["selectedTrack"])
        self.assertFalse(reader.inspect_selection_api()["songMembers"]["view"]["present"])

    def test_selection_diagnostics_do_not_change_handshake_or_revision(self):
        _, reader = self.selection_fixture()
        before_handshake = reader.handshake()
        before_revision = reader.snapshot()["observedRevision"]
        self.assertEqual(before_handshake["bridgeVersion"], "0.3.2")
        reader.inspect_selection_api()
        self.assertEqual(reader.handshake(), before_handshake)
        self.assertEqual(reader.snapshot()["observedRevision"], before_revision)


if __name__ == "__main__":
    unittest.main()
