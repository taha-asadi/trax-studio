"""Fake-host proof of native test boundaries. Not evidence of native Ableton edits."""
import hashlib
import json
import os
import pathlib
import stat
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from TRAX_Companion_v1.native_test import NativeTest
from TRAX_Companion_v1.protocol import ProtocolError
from TRAX_Companion_v1.reader import SessionReader


class NativeTestTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.directory = pathlib.Path(self.temporary.name).resolve()
        self.saved = self.directory / 'disposable.als'
        self.saved.write_bytes(b'fake saved baseline')
        self.grant = self.directory / 'grant.json'
        self.grant.write_text(json.dumps({'version': 1, 'savedPath': str(self.saved),
                                         'baselineSha256': hashlib.sha256(self.saved.read_bytes()).hexdigest()}))
        self.grant.chmod(0o600)
        self.journals = self.directory / 'journal'
        self.create_calls = 0
        self.delete_calls = 0
        self.raise_after_creation = False
        self.raise_after_notes = False
        self.raise_after_delete = False
        self.delete_changes_groove = False
        self.inherited_groove = None
        self.groove_clear_calls = 0
        self.journal_existed_before_create = False
        owner = self

        class FakeNote:
            def __init__(self, pitch, start_time, duration, velocity, mute, probability, velocity_deviation, release_velocity):
                self.pitch, self.start_time, self.duration = pitch, start_time, duration
                self.velocity, self.mute, self.probability = velocity, mute, probability
                self.velocity_deviation, self.release_velocity = velocity_deviation, release_velocity

        class FakeClip:
            def __init__(self, start, duration):
                self._live_ptr = 202
                self.name = ''
                self.start_time, self.end_time = start, start + duration
                self.start_marker, self.end_marker = 0., duration
                self.loop_start, self.loop_end = 0., duration
                self.looping, self.muted = True, False
                self.is_midi_clip, self.is_arrangement_clip = True, True
                self.has_envelopes = False
                self._groove = owner.inherited_groove
                self.has_groove = self._groove is not None
                self.notes = []
            @property
            def groove(self):
                return self._groove
            @groove.setter
            def groove(self, value):
                owner.groove_clear_calls += 1
                raise AssertionError('The test must never write a groove property')
            def add_new_notes(self, notes):
                for index, note in enumerate(notes):
                    note.note_id = index + 1
                    self.notes.append(note)
                if owner.raise_after_notes:
                    raise RuntimeError('fake exception containing private material')
                return tuple(note.note_id for note in notes)
            def get_all_notes_extended(self):
                return self.notes

        class FakeTrack:
            def __init__(self):
                self._live_ptr = 101
                self.name = 'MIDI'
                self.has_midi_input, self.has_audio_input, self.is_frozen = True, False, False
                self.mute = False
                self.arrangement_clips, self.clip_slots, self.devices = [], [], []
            def create_midi_clip(self, start, duration):
                owner.create_calls += 1
                owner.journal_existed_before_create = any(owner.journals.glob('*.json'))
                clip = FakeClip(start, duration)
                self.arrangement_clips.append(clip)
                if owner.raise_after_creation:
                    raise RuntimeError('creation returned uncertain result')
                return clip
            def delete_clip(self, clip):
                owner.delete_calls += 1
                self.arrangement_clips.remove(clip)
                if owner.delete_changes_groove:
                    owner.song.groove_amount = .1
                if owner.raise_after_delete:
                    raise RuntimeError('delete returned uncertain result')

        self.track = FakeTrack()
        self.song = SimpleNamespace(_live_ptr=1, tracks=[self.track], view=SimpleNamespace(selected_track=self.track),
                                    file_path=str(self.saved), name='TRAX Test', tempo=126., signature_numerator=4,
                                    signature_denominator=4, is_playing=False, record_mode=False, session_record=False,
                                    loop_start=0., loop_length=4., groove_amount=0., groove_pool=SimpleNamespace(grooves=[]))
        self.application = SimpleNamespace(get_major_version=lambda: 12, get_minor_version=lambda: 4, get_bugfix_version=lambda: 6)
        self.reader = SessionReader(lambda: self.song, lambda: self.application, 'live_test')
        self.native = NativeTest(self.reader, self.grant, self.journals)
        self.live_patch = patch.dict(sys.modules, {'Live': SimpleNamespace(Clip=SimpleNamespace(MidiNoteSpecification=FakeNote))})
        self.live_patch.start()

    def tearDown(self):
        self.live_patch.stop()
        self.temporary.cleanup()

    def params(self, operation='test-operation'):
        snapshot = self.reader.snapshot()
        return {'operationId': operation, 'sessionId': snapshot['sessionId'],
                'expectedRevision': snapshot['observedRevision'], 'trackId': snapshot['tracks'][0]['id']}

    def create(self, params=None):
        return self.native.handle('native_test_create', params or self.params())

    def restore(self, result):
        return self.native.handle('native_test_restore', {'operationId': result['operationId'], 'sessionId': result['sessionId']})

    def assert_refused(self, code, function):
        with self.assertRaises(ProtocolError) as raised:
            function()
        self.assertEqual(raised.exception.code, code)

    def test_create_readback_restore_and_private_durable_journal(self):
        before = self.reader.snapshot()
        result = self.create()
        self.assertEqual(result['status'], 'verified')
        self.assertTrue(result['plannedSemanticsMatch'])
        self.assertEqual(result['readback']['start_time'], 64.)
        self.assertEqual([note['pitch'] for note in result['readback']['notes']], [60, 64, 67, 72])
        self.assertEqual([note['noteId'] for note in result['readback']['notes']], ['1', '2', '3', '4'])
        self.assertTrue(self.journal_existed_before_create)
        self.assertEqual(stat.S_IMODE(self.journals.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((self.journals / 'test-operation.json').stat().st_mode), 0o600)
        restored = self.restore(result)
        self.assertEqual(restored['status'], 'restored')
        self.assertFalse(restored['retainedNativeReference'])
        self.assertEqual(self.reader.snapshot()['observedRevision'], before['observedRevision'])
        self.assertEqual(self.saved.read_bytes(), b'fake saved baseline')
        self.assertEqual(self.create_calls, 1)
        self.assertEqual(self.delete_calls, 1)

    def test_readback_is_observed_not_projected(self):
        original = self.track.create_midi_clip
        def modified(start, duration):
            clip = original(start, duration)
            add = clip.add_new_notes
            def altered(notes):
                add(notes)
                clip.notes[0].velocity = 79.
            clip.add_new_notes = altered
            return clip
        self.track.create_midi_clip = modified
        result = self.create()
        self.assertEqual(result['status'], 'partial')
        self.assertFalse(result['plannedSemanticsMatch'])
        self.assertEqual(result['readback']['notes'][0]['velocity'], 79.)
        self.assertEqual(self.restore(result)['status'], 'restored')

    def install_groove(self):
        self.inherited_groove = SimpleNamespace(_live_ptr=404, name='Swing 16ths 66', base=3,
                                               quantization_amount=0., random_amount=0.,
                                               timing_amount=100., velocity_amount=0.)
        self.song.groove_pool = SimpleNamespace(grooves=[self.inherited_groove])
        return self.inherited_groove

    def test_inherited_groove_is_preserved_without_any_setter(self):
        groove = self.install_groove()
        result = self.create()
        self.assertEqual(result['status'], 'verified')
        self.assertEqual(result['inheritedGrooveAssociation'], {'nativePointer': '404', 'name': 'Swing 16ths 66'})
        self.assertFalse(result['readback']['grooveNone'])
        self.assertTrue(result['readback']['has_groove'])
        self.assertTrue(result['readback']['grooveAssociationValid'])
        self.assertEqual(result['baselineGrooveContext'], result['readback']['grooveContext'])
        self.assertEqual(result['readback']['grooveContext']['globalAmount'], 0.)
        self.assertEqual(self.groove_clear_calls, 0)
        self.assertIs(self.track.arrangement_clips[0].groove, groove)
        self.assertEqual(self.restore(result)['status'], 'restored')
        self.assertEqual(self.song.groove_pool.grooves, [groove])
        self.assertEqual(groove.timing_amount, 100.)
        self.assertEqual(self.song.groove_amount, 0.)
        self.assertEqual(result['baselineGrooveContext'], self.native.handle('native_test_status', {'operationId': result['operationId']})['restoredGrooveContext'])

    def test_groove_change_caused_by_delete_is_not_claimed_restored(self):
        self.install_groove()
        result = self.create()
        self.delete_changes_groove = True
        uncertain = self.restore(result)
        self.assertEqual(uncertain['status'], 'unknown_completion')
        self.assertEqual(uncertain['error']['code'], 'RESTORE_CONTEXT_CHANGED')
        self.assertEqual(uncertain['restoredGrooveContext']['globalAmount'], .1)
        self.assertEqual(self.track.arrangement_clips, [])
        self.assertEqual(self.delete_calls, 1)

    def test_changed_groove_parameter_prevents_restore(self):
        groove = self.install_groove()
        result = self.create()
        groove.timing_amount = 99.
        self.assert_refused('GROOVE_CONTEXT_CHANGED', lambda: self.restore(result))
        self.assertEqual(self.delete_calls, 0)
        groove.timing_amount = 100.
        self.assertEqual(self.restore(result)['status'], 'restored')

    def test_changed_global_amount_prevents_restore(self):
        self.install_groove()
        result = self.create()
        self.song.groove_amount = .1
        self.assert_refused('GROOVE_CONTEXT_CHANGED', lambda: self.restore(result))
        self.assertEqual(self.delete_calls, 0)

    def test_nonzero_global_amount_is_refused_before_creation(self):
        self.song.groove_amount = .1
        self.assert_refused('UNSUPPORTED_GROOVE_AMOUNT', self.create)
        self.assertEqual(self.create_calls, 0)

    def test_unreadable_or_incomplete_groove_pool_is_refused_before_creation(self):
        del self.song.groove_pool
        self.assert_refused('NATIVE_READ_UNAVAILABLE', self.create)
        self.song.groove_pool = SimpleNamespace(grooves=[SimpleNamespace(_live_ptr=404, name='Incomplete')])
        self.assert_refused('NATIVE_READ_UNAVAILABLE', self.create)
        self.install_groove()
        self.song.groove_pool.grooves *= 33
        self.assert_refused('NATIVE_READ_UNAVAILABLE', self.create)
        self.assertEqual(self.create_calls, 0)

    def test_pool_change_during_creation_stops_before_name_or_notes(self):
        groove = self.install_groove()
        original = self.track.create_midi_clip
        def changed_context(start, duration):
            clip = original(start, duration)
            groove.random_amount = 1.
            return clip
        self.track.create_midi_clip = changed_context
        result = self.create()
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['error']['code'], 'GROOVE_CONTEXT_CHANGED')
        self.assertEqual(result['readback']['name'], '')
        self.assertEqual(result['readback']['notes'], [])
        self.assert_refused('GROOVE_CONTEXT_CHANGED', lambda: self.restore(result))
        self.assertEqual(self.groove_clear_calls, 0)

    def test_association_outside_observed_pool_is_unsupported(self):
        self.install_groove()
        self.song.groove_pool.grooves = []
        result = self.create()
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['error']['code'], 'GROOVE_ASSOCIATION_UNSUPPORTED')
        self.assertFalse(result['readback']['grooveAssociationValid'])
        self.assertEqual(result['readback']['notes'], [])
        self.assert_refused('UNSUPPORTED_RECOVERY', lambda: self.restore(result))

    def test_clip_with_no_inherited_groove_is_observed_as_absent(self):
        result = self.create()
        self.assertEqual(result['status'], 'verified')
        self.assertTrue(result['readback']['grooveNone'])
        self.assertTrue(result['readback']['grooveAssociationValid'])
        self.assertIsNone(result['inheritedGrooveAssociation'])
        self.assertEqual(self.groove_clear_calls, 0)

    def test_duplicate_operation_returns_same_result_and_never_repeats_native_call(self):
        params = self.params()
        first = self.create(params)
        repeated = self.create(params)
        self.assertEqual(first['readback'], repeated['readback'])
        self.assertEqual(self.create_calls, 1)
        restored = self.restore(first)
        self.assertEqual(self.restore(restored)['status'], 'restored')
        self.assertEqual(self.create(params)['status'], 'restored')
        self.assertEqual(self.create_calls, 1)
        self.assertEqual(self.delete_calls, 1)

    def test_duplicate_operation_for_different_track_conflicts(self):
        params = self.params()
        self.create(params)
        self.assert_refused('OPERATION_CONFLICT', lambda: self.create({**params, 'trackId': 'different'}))
        self.assertEqual(self.create_calls, 1)

    def test_stale_revision_or_session_has_no_mutation(self):
        params = self.params()
        self.track.name = 'Changed track name'
        self.assert_refused('STALE_REVISION', lambda: self.create(params))
        self.assert_refused('STALE_SESSION', lambda: self.create({**self.params(), 'sessionId': 'old-session'}))
        self.assertEqual(self.create_calls, 0)

    def test_actual_saved_set_path_change_is_refused(self):
        params = self.params()
        self.song.file_path = str(self.directory / 'different.als')
        self.assert_refused('STALE_SESSION', lambda: self.create(params))
        self.assertEqual(self.create_calls, 0)

    def test_saved_baseline_hash_change_is_refused(self):
        self.saved.write_bytes(b'saved set changed')
        self.assert_refused('BASELINE_CHANGED', self.create)
        self.assertEqual(self.create_calls, 0)

    def test_existing_arrangement_or_session_clip_is_refused(self):
        self.track.arrangement_clips = [SimpleNamespace()]
        self.assert_refused('SET_NOT_EMPTY', self.create)
        self.track.arrangement_clips = []
        self.track.clip_slots = [SimpleNamespace(has_clip=True)]
        self.assert_refused('SET_NOT_EMPTY', self.create)
        self.assertEqual(self.create_calls, 0)

    def test_recording_playback_and_frozen_track_are_refused(self):
        for field in ('is_playing', 'record_mode', 'session_record'):
            setattr(self.song, field, True)
            self.assert_refused('TRANSPORT_ACTIVE', self.create)
            setattr(self.song, field, False)
        self.track.is_frozen = True
        self.assert_refused('UNSUPPORTED_TRACK', self.create)
        self.assertEqual(self.create_calls, 0)

    def test_changed_clip_name_notes_envelopes_or_groove_block_restore(self):
        result = self.create()
        clip = self.track.arrangement_clips[0]
        baseline_name = clip.name
        clip.name = 'Human renamed clip'
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore(result))
        clip.name = baseline_name
        clip.notes[0].duration = .75
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore(result))
        clip.notes[0].duration = .5
        for field in ('has_envelopes', 'has_groove'):
            setattr(clip, field, True)
            self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore(result))
            setattr(clip, field, False)
        self.assertEqual(self.delete_calls, 0)
        self.assertEqual(self.restore(result)['status'], 'restored')

    def test_unrelated_new_clip_is_preserved_during_targeted_restore(self):
        result = self.create()
        unrelated = SimpleNamespace(_live_ptr=909, name='Unrelated')
        self.track.arrangement_clips.append(unrelated)
        self.assertEqual(self.restore(result)['status'], 'restored')
        self.assertEqual(self.track.arrangement_clips, [unrelated])

    def test_new_instance_refuses_lost_native_ownership(self):
        result = self.create()
        self.native = NativeTest(self.reader, self.grant, self.journals)
        self.assert_refused('OWNERSHIP_LOST', lambda: self.restore(result))
        self.assertFalse(self.native.handle('native_test_status', {'operationId': result['operationId']})['retainedNativeReference'])
        self.assertEqual(self.delete_calls, 0)

    def test_connection_or_song_changed_before_restore_is_refused(self):
        result = self.create()
        self.reader.connection_id = 'another_connection'
        self.assert_refused('STALE_CONNECTION', lambda: self.restore(result))
        self.reader.connection_id = 'live_test'
        self.song._live_ptr = 2
        self.assert_refused('STALE_SESSION', lambda: self.restore(result))
        self.assertEqual(self.delete_calls, 0)

    def test_failed_create_without_returned_object_is_unknown_and_not_retried(self):
        self.raise_after_creation = True
        params = self.params()
        result = self.create(params)
        self.assertEqual(result['status'], 'unknown_completion')
        self.assertFalse(result['retainedNativeReference'])
        self.assertEqual(self.create(params)['status'], 'unknown_completion')
        self.assert_refused('OWNERSHIP_LOST', lambda: self.restore(result))
        self.assertEqual(self.create_calls, 1)
        self.assertEqual(len(self.track.arrangement_clips), 1)

    def test_partial_note_exception_keeps_actual_checkpoint_for_targeted_restore(self):
        self.raise_after_notes = True
        result = self.create()
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(len(result['readback']['notes']), 4)
        self.assertNotIn('private material', json.dumps(result))
        self.assertEqual(self.restore(result)['status'], 'restored')

    def test_delete_exception_is_unknown_and_not_retried(self):
        result = self.create()
        self.raise_after_delete = True
        uncertain = self.restore(result)
        self.assertEqual(uncertain['status'], 'unknown_completion')
        self.assertEqual(uncertain['phase'], 'restore_pending')
        self.assert_refused('UNKNOWN_COMPLETION', lambda: self.restore(result))
        self.assertEqual(self.delete_calls, 1)

    def test_untrusted_grant_permissions_symlink_or_extra_fields_are_refused(self):
        self.grant.chmod(0o644)
        self.assert_refused('INVALID_TEST_FILE', self.create)
        self.grant.chmod(0o600)
        grant = json.loads(self.grant.read_text())
        self.grant.write_text(json.dumps({**grant, 'allowAnything': True}))
        self.assert_refused('INVALID_GRANT', self.create)
        self.grant.write_text(json.dumps(grant))
        actual_grant = self.directory / 'actual-grant.json'
        self.grant.rename(actual_grant)
        self.grant.symlink_to(actual_grant)
        self.assert_refused('INVALID_TEST_PATH', self.create)
        self.assertEqual(self.create_calls, 0)

    def test_grant_revocation_after_creation_prevents_later_mutations(self):
        original = self.track.create_midi_clip
        def revoke(start, duration):
            clip = original(start, duration)
            self.grant.unlink()
            return clip
        self.track.create_midi_clip = revoke
        result = self.create()
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['readback']['notes'], [])
        self.assertEqual(result['readback']['name'], '')
        self.assert_refused('INVALID_GRANT', lambda: self.restore(result))
        self.assertEqual(self.delete_calls, 0)

    def test_unknown_method_extra_keys_and_path_operation_id_are_refused(self):
        self.assert_refused('UNSUPPORTED_METHOD', lambda: self.native.handle('eval', {}))
        self.assert_refused('INVALID_REQUEST', lambda: self.native.handle('native_test_status', {'operationId': '../../outside'}))
        self.assert_refused('INVALID_REQUEST', lambda: self.create({**self.params(), 'pitch': 1}))
        self.assertEqual(self.create_calls, 0)

    def test_missing_operation_status_is_read_only_and_needs_no_grant(self):
        self.grant.unlink()
        result = self.native.handle('native_test_status', {'operationId': 'unknown'})
        self.assertEqual(result['status'], 'not_found')
        self.assertFalse(self.journals.exists())


if __name__ == '__main__':
    unittest.main()
