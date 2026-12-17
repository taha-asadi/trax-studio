"""Production native boundary tests against a mutable fake Live host.

These validate control logic, not real Ableton compatibility or musical quality.
"""
import copy
import gzip
import json
import pathlib
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from TRAX_Companion_v1.native_passage import NativePassage, validate_params
from TRAX_Companion_v1.native_test import digest, saved_file_hash
from TRAX_Companion_v1.protocol import ProtocolError, validate_request
import test_native_test as proof_tests


class NativePassageTests(proof_tests.NativeTestTests):
    """Reuse fake native objects, with independent production test methods below."""
    def setUp(self):
        super().setUp()
        self.source = self.track.create_midi_clip(0., 4.)
        import Live
        self.source.add_new_notes(tuple(Live.Clip.MidiNoteSpecification(pitch, float(index), .5, 80., False, 1., 0., 64.) for index, pitch in enumerate((60, 64, 67, 72))))
        self.source.name = "Source"
        self.source.color = 123456
        self.install_listeners(self.source)
        self.duplicate_calls = 0
        self.duplicate_raises_after_creation = False
        self.duplicate_changes_notes = False
        owner = self
        def duplicate(source, destination):
            owner.duplicate_calls += 1
            owner.intent_precedes_mutation = (owner.journals / "production_operation.json").exists()
            clip = copy.copy(source)
            clip._live_ptr = 300 + owner.duplicate_calls
            clip.start_time, clip.end_time = destination, destination + source.end_time - source.start_time
            clip.notes = copy.deepcopy(source.notes)
            for note in clip.notes:
                note.note_id += owner.duplicate_calls * 100
            owner.install_listeners(clip)
            owner.track.arrangement_clips.append(clip)
            if owner.duplicate_changes_notes:
                clip.notes[0].velocity -= 1
            if owner.duplicate_raises_after_creation:
                raise RuntimeError("Uncertain post-mutation native failure")
            return clip
        self.track.duplicate_clip_to_arrangement = duplicate
        self.song.loop, self.song.current_song_time = True, 0.
        self.song.back_to_arranger = False
        self.song.start_playing = lambda: setattr(self.song, 'is_playing', True)
        self.song.stop_playing = lambda: setattr(self.song, 'is_playing', False)
        self.grant_dir = self.directory / 'native-passage-grants'
        self.grant_dir.mkdir(mode=0o700)
        self.native = NativePassage(self.reader, self.grant_dir, self.journals)
        self.save_xml()

    def install_listeners(self, clip):
        clip.listeners = {}
        for field in ('notes', 'name', 'start_marker', 'end_marker', 'loop_start', 'loop_end', 'looping', 'muted', 'has_envelopes', 'groove'):
            clip.listeners[field] = []
            setattr(clip, 'add_' + field + '_listener', lambda callback, field=field: clip.listeners[field].append(callback))
            setattr(clip, 'remove_' + field + '_listener', lambda callback, field=field: clip.listeners[field].remove(callback))

    def save_xml(self, expression='', envelopes='', groove='-1', automation=''):
        notes = ''.join('<KeyTrack><MidiKey Value="%s"/><Notes><MidiNoteEvent Time="%s" Duration=".5" Velocity="80" VelocityDeviation="0" OffVelocity="64" Probability="1" IsEnabled="true" NoteId="%s"/></Notes></KeyTrack>' % (note.pitch, note.start_time, note.note_id) for note in self.source.notes)
        document = '<Ableton><LiveSet><Tracks><MidiTrack><Name><EffectiveName Value="MIDI"/></Name><AutomationEnvelopes>%s</AutomationEnvelopes><DeviceChain><MainSequencer><ClipTimeable><ArrangerAutomation><Events><MidiClip><CurrentStart Value="0"/><CurrentEnd Value="4"/><Loop><LoopStart Value="0"/><LoopEnd Value="4"/></Loop><GrooveSettings><GrooveId Value="%s"/></GrooveSettings><Envelopes><Envelopes>%s</Envelopes></Envelopes><Notes><KeyTracks>%s</KeyTracks><PerNoteEventStore><EventLists>%s</EventLists></PerNoteEventStore></Notes></MidiClip></Events></ArrangerAutomation></ClipTimeable></MainSequencer></DeviceChain></MidiTrack></Tracks><MasterTrack><DeviceChain><Mixer><Tempo><Manual Value="126"/><AutomationTarget Id="8"/></Tempo><TimeSignature><Manual Value="201"/><AutomationTarget Id="10"/></TimeSignature></Mixer></DeviceChain><AutomationEnvelopes/></MasterTrack></LiveSet></Ableton>' % (automation, groove, envelopes, notes, expression)
        self.saved.write_bytes(gzip.compress(document.encode()))

    def approval(self, operation='production_operation', destination=8., task='production_task'):
        snapshot = self.native.observe()
        source = snapshot['tracks'][0]['clips'][0]
        params = {'operationId': operation, 'taskId': task, 'grantId': 'production_grant', 'sessionId': snapshot['sessionId'], 'expectedRevision': snapshot['observedRevision'], 'trackId': snapshot['tracks'][0]['id'], 'sourceClipId': source['id'], 'destinationBeat': destination}
        grant = {'version': 1, 'grantId': params['grantId'], 'taskId': task, 'connectionId': self.reader.connection_id, 'sessionId': params['sessionId'], 'savedPath': str(self.saved), 'baselineSha256': saved_file_hash(self.saved), 'sourceRevision': params['expectedRevision'], 'expiresAt': time.time() + 600, 'sourceRange': {'start': 0., 'end': 4., 'unit': 'beats'}, 'destinationRange': {'start': destination, 'end': destination + 4., 'unit': 'beats'}, 'operations': [{'operationId': operation, 'trackId': params['trackId'], 'sourceClipId': params['sourceClipId'], 'destinationBeat': destination, 'sourceFingerprint': source['nativeFingerprint']}]}
        path = self.grant_dir / 'production_grant.json'
        path.write_text(json.dumps(grant))
        path.chmod(0o600)
        return params

    def apply_passage(self, params=None):
        return self.native.handle('native_passage_apply', params or self.approval())

    def restore_passage(self, record):
        return self.native.handle('native_passage_restore', {'operationId': record['operationId'], 'sessionId': record['sessionId']})

    def test_production_transport_cursor_is_observed_read_only_without_revision_change(self):
        before = self.native.observe()
        self.assertEqual(before['transport']['currentSongBeat'], 0.)
        self.song.current_song_time = 104.25
        after = self.native.observe()
        self.assertEqual(after['transport']['currentSongBeat'], 104.25)
        self.assertEqual(self.song.current_song_time, 104.25)
        self.assertFalse(self.song.is_playing)
        self.assertEqual(before['observedRevision'], after['observedRevision'])
        del self.song.current_song_time
        self.assertIsNone(self.native.observe()['transport']['currentSongBeat'])
        self.song.current_song_time = float('nan')
        self.assertIsNone(self.native.observe()['transport']['currentSongBeat'])

    def test_production_durable_mapping_and_desktop_restart_round_trip(self):
        before = self.native.observe()
        params = self.approval()
        result = self.apply_passage(params)
        self.assertEqual(result['status'], 'applied')
        self.assertTrue(self.intent_precedes_mutation)
        self.assertEqual(result['readback']['start_time'], 8.)
        self.assertNotEqual(result['readback']['nativePointer'], result['sourceReadback']['nativePointer'])
        self.assertEqual(len(self.track.arrangement_clips), 2)
        self.assertEqual(self.apply_passage(params)['status'], 'applied')
        self.assertEqual(self.duplicate_calls, 1)
        # A new desktop client only reissues status; the Live bridge remains loaded.
        restarted_client_record = self.native.handle('native_passage_status', {'operationId': params['operationId']})
        self.assertEqual(restarted_client_record['status'], 'applied')
        self.assertEqual(self.restore_passage(restarted_client_record)['status'], 'restored')
        self.assertEqual(self.native.observe()['observedRevision'], before['observedRevision'])
        self.assertEqual(len(self.track.arrangement_clips), 1)
        self.assertEqual(self.restore_passage(result)['status'], 'restored')
        self.assertEqual(self.delete_calls, 1)

    def test_production_token_or_revoked_test_grant_never_authorizes_mutation(self):
        params = self.approval()
        (self.grant_dir / 'production_grant.json').unlink()
        self.assert_refused('INVALID_GRANT', lambda: self.apply_passage(params))
        self.assertEqual(self.duplicate_calls, 0)

    def test_production_expired_grant_refused(self):
        params = self.approval()
        path = self.grant_dir / 'production_grant.json'
        grant = json.loads(path.read_text()); grant['expiresAt'] = time.time() - 1
        path.write_text(json.dumps(grant)); path.chmod(0o600)
        self.assert_refused('GRANT_EXPIRED', lambda: self.apply_passage(params))

    def test_production_scoped_operation_cannot_change_destination(self):
        params = self.approval(); params['destinationBeat'] = 12.
        self.assert_refused('OUTSIDE_GRANT', lambda: self.apply_passage(params))
        self.assertEqual(self.duplicate_calls, 0)

    def test_production_changed_source_prevents_write(self):
        params = self.approval(); self.source.notes[0].velocity = 79.
        self.assert_refused('STALE_REVISION', lambda: self.apply_passage(params))
        self.assertEqual(self.duplicate_calls, 0)

    def test_production_saved_variable_tempo_or_unknown_meter_blocks_source(self):
        data = gzip.decompress(self.saved.read_bytes()).decode()
        envelope = '<AutomationEnvelopes><AutomationEnvelope><EnvelopeTarget><PointeeId Value="8"/></EnvelopeTarget><Automation><Events><FloatEvent Time="16" Value="130"/></Events></Automation></AutomationEnvelope></AutomationEnvelopes>'
        self.saved.write_bytes(gzip.compress(data.replace('<AutomationEnvelopes/>', envelope).encode()))
        observed = self.native.observe()
        self.assertTrue(observed['tempoChanges'])
        self.assertFalse(observed['tracks'][0]['clips'][0]['duplicationSupported'])
        self.saved.write_bytes(gzip.compress(data.replace('<Manual Value="201"/>', '<Manual Value="199"/>').encode()))
        self.assertTrue(self.native.observe()['tempoChanges'])

    def test_production_missing_master_timing_never_defaults_to_constant(self):
        import re
        data = gzip.decompress(self.saved.read_bytes()).decode()
        self.saved.write_bytes(gzip.compress(re.sub(r'<MasterTrack>.*?</MasterTrack>', '', data).encode()))
        self.assertTrue(self.native.observe()['tempoChanges'])
        self.assert_refused('UNSUPPORTED_SEMANTICS', self.apply_passage)

    def test_production_opaque_saved_expression_never_flattened(self):
        self.save_xml(expression='<EventList><Events><FloatEvent/></Events></EventList>')
        observed = self.native.observe()['tracks'][0]['clips'][0]
        self.assertFalse(observed['duplicationSupported'])
        self.assertIn('per-note expression', ' '.join(observed['unsupportedSemantics']))
        self.assert_refused('UNSUPPORTED_SEMANTICS', self.apply_passage)
        self.assertEqual(self.duplicate_calls, 0)

    def test_production_saved_groove_and_envelopes_and_automation_refused(self):
        for fields in ({'groove': '1'}, {'envelopes': '<ClipEnvelope/>'}, {'automation': '<AutomationEnvelope/>'}):
            self.save_xml(**fields)
            self.assertFalse(self.native.observe()['tracks'][0]['clips'][0]['duplicationSupported'])

    def test_production_mutate_then_raise_resolves_only_synchronous_unique_matching_delta(self):
        params = self.approval(); self.duplicate_raises_after_creation = True
        result = self.apply_passage(params)
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['nativeCallDiagnostics']['errorClass'], 'RuntimeError')
        self.assertEqual(result['nativeCallDiagnostics']['ownershipResolution'], 'synchronous_unique_native_delta')
        self.assertEqual(self.apply_passage(params)['status'], 'partial')
        self.assertEqual(self.duplicate_calls, 1)
        self.assertEqual(self.restore_passage(result)['status'], 'restored')
        self.assertEqual(self.delete_calls, 1)

    def test_production_void_return_recovers_exact_unique_native_delta(self):
        duplicate = self.track.duplicate_clip_to_arrangement
        def returns_void(source, destination):
            duplicate(source, destination)
            return None
        self.track.duplicate_clip_to_arrangement = returns_void
        result = self.apply_passage()
        self.assertEqual(result['status'], 'applied')
        self.assertEqual(result['nativeCallDiagnostics']['returnType'], 'NoneType')
        self.assertEqual(result['nativeCallDiagnostics']['ownershipResolution'], 'synchronous_unique_native_delta')
        self.assertEqual(self.restore_passage(result)['status'], 'restored')

    def test_production_sequence_return_recovers_exact_unique_native_delta(self):
        duplicate = self.track.duplicate_clip_to_arrangement
        self.track.duplicate_clip_to_arrangement = lambda source, destination: (duplicate(source, destination),)
        result = self.apply_passage()
        self.assertEqual(result['status'], 'applied')
        self.assertEqual(result['nativeCallDiagnostics']['returnType'], 'tuple')
        self.assertEqual(self.restore_passage(result)['status'], 'restored')

    def test_production_ambiguous_delta_is_unowned_and_never_replayed(self):
        params = self.approval()
        duplicate = self.track.duplicate_clip_to_arrangement
        def creates_two(source, destination):
            duplicate(source, destination)
            duplicate(source, destination + 4.)
            return None
        self.track.duplicate_clip_to_arrangement = creates_two
        result = self.apply_passage(params)
        self.assertEqual(result['status'], 'unknown_completion')
        self.assertEqual(result['error']['code'], 'AMBIGUOUS_NATIVE_DELTA')
        self.assertFalse(result['retainedNativeReference'])
        self.assertEqual(self.apply_passage(params)['status'], 'unknown_completion')
        self.assertEqual(self.duplicate_calls, 2)
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore_passage(result))

    def test_production_preexisting_replacement_during_call_prevents_delta_ownership(self):
        duplicate = self.track.duplicate_clip_to_arrangement
        def replaces_original(source, destination):
            candidate = duplicate(source, destination)
            self.track.arrangement_clips[0] = copy.copy(source)
            return candidate
        self.track.duplicate_clip_to_arrangement = replaces_original
        result = self.apply_passage()
        self.assertEqual(result['status'], 'unknown_completion')
        self.assertFalse(result['retainedNativeReference'])
        self.assertEqual(result['error']['code'], 'AMBIGUOUS_NATIVE_DELTA')
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore_passage(result))

    def test_production_nonmatching_void_delta_is_never_claimed(self):
        self.duplicate_changes_notes = True
        duplicate = self.track.duplicate_clip_to_arrangement
        def mismatched(source, destination):
            duplicate(source, destination)
            return None
        self.track.duplicate_clip_to_arrangement = mismatched
        result = self.apply_passage()
        self.assertEqual(result['status'], 'unknown_completion')
        self.assertFalse(result['retainedNativeReference'])
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore_passage(result))

    def test_production_optional_listener_rejection_keeps_exact_fingerprint_protection(self):
        duplicate = self.track.duplicate_clip_to_arrangement
        def unsupported_optional_listener(source, destination):
            clip = duplicate(source, destination)
            def unsupported(callback):
                raise RuntimeError('Native property does not support event observation')
            clip.add_start_time_listener = unsupported
            clip.remove_start_time_listener = lambda callback: None
            clip.add_name_listener = unsupported
            return clip
        self.track.duplicate_clip_to_arrangement = unsupported_optional_listener
        result = self.apply_passage()
        self.assertEqual(result['status'], 'applied')
        self.assertIn('notes', result['listenerCoverage'])
        self.assertEqual({entry['field'] for entry in result['listenerFailures']}, {'start_time', 'name'})
        self.assertEqual({entry['errorClass'] for entry in result['listenerFailures']}, {'RuntimeError'})
        self.track.arrangement_clips[-1].name = 'Later human name'
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore_passage(result))
        self.assertEqual(self.delete_calls, 0)

    def test_production_postwrite_failure_obtains_actual_revision_for_partial_restore(self):
        params = self.approval()
        save = self.native._save
        raised = [False]
        def fail_once_after_duplicate(record):
            if record['phase'] == 'duplicate_returned' and not raised[0]:
                raised[0] = True
                raise OSError('Postwrite persistence interrupted before normal observe')
            save(record)
        with patch.object(self.native, '_save', side_effect=fail_once_after_duplicate):
            partial = self.apply_passage(params)
        self.assertEqual(partial['status'], 'partial')
        self.assertTrue(partial['partialRecoveryCheckpoint'])
        self.assertEqual(partial['revision'], self.native.observe()['observedRevision'])
        self.assertEqual(partial['observedRevision'], partial['revision'])
        self.assertEqual(self.duplicate_calls, 1)
        self.assertEqual(self.restore_passage(partial)['status'], 'restored')

    def test_production_partial_observation_failure_stays_unknown_until_fresh_certification(self):
        params = self.approval()
        observe = self.native.observe
        def unavailable_after_write():
            if self.duplicate_calls:
                raise ProtocolError('HOST_READ_FAILED', 'Fresh observation unavailable')
            return observe()
        with patch.object(self.native, 'observe', side_effect=unavailable_after_write), patch.object(self.native, '_observe_for_operation', side_effect=lambda track_id: unavailable_after_write()):
            uncertain = self.apply_passage(params)
            self.assertEqual(uncertain['status'], 'unknown_completion')
            self.assertNotIn('revision', uncertain)
            self.assertEqual(self.native.status(params['operationId'])['status'], 'unknown_completion')
        partial = self.native.status(params['operationId'])
        self.assertEqual(partial['status'], 'partial')
        self.assertEqual(partial['revision'], self.native.observe()['observedRevision'])
        self.assertEqual(self.apply_passage(params)['status'], 'partial')
        self.assertEqual(self.duplicate_calls, 1)
        self.assertEqual(self.restore_passage(partial)['status'], 'restored')

    def test_production_incomplete_listener_registration_cannot_certify_partial_revision(self):
        params = self.approval()
        duplicate = self.track.duplicate_clip_to_arrangement
        def missing_listener(source, destination):
            clip = duplicate(source, destination)
            def cannot_register(callback):
                raise RuntimeError('Native listener unavailable after creation')
            clip.add_notes_listener = cannot_register
            return clip
        self.track.duplicate_clip_to_arrangement = missing_listener
        uncertain = self.apply_passage(params)
        self.assertEqual(uncertain['status'], 'unknown_completion')
        self.assertNotIn('revision', uncertain)
        self.assertEqual(self.native.status(params['operationId'])['status'], 'unknown_completion')
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore_passage(uncertain))
        self.assertEqual(self.duplicate_calls, 1)
        self.assertEqual(self.delete_calls, 0)

    def test_production_missing_attempt_journal_never_becomes_not_found_or_replays(self):
        params = self.approval()
        result = self.apply_passage(params)
        (self.journals / (params['operationId'] + '.json')).unlink()
        self.assertEqual(self.native.status(params['operationId'])['status'], 'unknown_completion')
        self.assertEqual(self.apply_passage(params)['status'], 'unknown_completion')
        self.assertEqual(self.duplicate_calls, 1)
        self.assertEqual(self.delete_calls, 0)

    def test_production_missing_journal_after_unknown_native_return_also_refuses_replay(self):
        params = self.approval()
        original = self.track.duplicate_clip_to_arrangement
        def ambiguous_then_raise(source, destination):
            original(source, destination)
            original(source, destination + 4.)
            raise RuntimeError('Ambiguous multiple created objects')
        self.track.duplicate_clip_to_arrangement = ambiguous_then_raise
        self.assertEqual(self.apply_passage(params)['status'], 'unknown_completion')
        (self.journals / (params['operationId'] + '.json')).unlink()
        self.assertNotIn(params['operationId'], self.native._owned)
        self.assertEqual(self.native.status(params['operationId'])['status'], 'unknown_completion')
        self.assertEqual(self.apply_passage(params)['status'], 'unknown_completion')
        self.assertEqual(self.duplicate_calls, 2)

    def test_production_partial_readback_is_honest_and_targeted_restore_available(self):
        self.duplicate_changes_notes = True
        result = self.apply_passage()
        self.assertEqual(result['status'], 'partial')
        self.assertFalse(result['readbackMatched'])
        self.assertEqual(result['readback']['notes'][0]['velocity'], 79.)
        self.assertEqual(self.restore_passage(result)['status'], 'restored')

    def test_production_edited_owned_clip_preserved(self):
        result = self.apply_passage()
        self.track.arrangement_clips[-1].notes[0].velocity = 90.
        self.assertEqual(self.native.status(result['operationId'])['status'], 'conflict')
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore_passage(result))
        self.assertEqual(self.delete_calls, 0)

    def test_production_later_human_color_change_is_preserved(self):
        result = self.apply_passage()
        self.assertEqual(result['readback']['observedExtras']['color'], 123456)
        self.track.arrangement_clips[-1].color = 333333
        self.assertEqual(self.native.status(result['operationId'])['status'], 'conflict')
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore_passage(result))
        self.assertEqual(self.delete_calls, 0)
        self.assertEqual(self.track.arrangement_clips[-1].color, 333333)

    def test_production_listener_event_stays_conflicted_after_reverting_note(self):
        result = self.apply_passage()
        owned = self.track.arrangement_clips[-1]
        # A notification with unchanged content (Live re-emits them on fresh clips) is recorded,
        # not treated as a human edit.
        for callback in owned.listeners['notes']:
            callback()
        status = self.native.status(result['operationId'])
        self.assertEqual(status['status'], 'applied')
        self.assertEqual(status['spuriousEvents'], ['notes'])
        # An actual edit event is sticky: reverting the note afterwards does not clear the conflict.
        original = owned.notes[0].velocity
        owned.notes[0].velocity = original - 1
        for callback in owned.listeners['notes']:
            callback()
        owned.notes[0].velocity = original
        for callback in owned.listeners['notes']:
            callback()
        self.assertEqual(self.native.status(result['operationId'])['status'], 'conflict')
        self.assertTrue(self.native.observe()['tracks'][0]['clips'][-1]['humanChanged'])
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore_passage(result))

    def test_production_unrelated_human_edit_is_preserved_during_restore(self):
        result = self.apply_passage()
        self.source.notes[0].velocity = 90.
        self.track.name = 'Human renamed track'
        self.assertEqual(self.restore_passage(result)['status'], 'restored')
        self.assertEqual(self.track.name, 'Human renamed track')
        self.assertEqual(self.source.notes[0].velocity, 90.)

    def test_production_same_pointer_replacement_is_not_treated_as_owned(self):
        result = self.apply_passage()
        previous = self.track.arrangement_clips[-1]
        replacement = copy.copy(previous)
        self.track.arrangement_clips[-1] = replacement
        self.assertEqual(self.native.status(result['operationId'])['status'], 'conflict')
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore_passage(result))
        self.assertEqual(self.delete_calls, 0)

    def test_production_removed_track_refuses_targeted_restoration(self):
        result = self.apply_passage()
        self.song.tracks = []
        self.assertEqual(self.native.status(result['operationId'])['status'], 'conflict')
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore_passage(result))
        self.assertEqual(self.delete_calls, 0)

    def test_production_bridge_restart_refuses_rebinding(self):
        result = self.apply_passage()
        self.native = NativePassage(self.reader, self.grant_dir, self.journals)
        self.assertEqual(self.native.status(result['operationId'])['status'], 'unknown_completion')
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.restore_passage(result))
        self.assertEqual(self.delete_calls, 0)

    def test_production_save_as_conflicts_without_touching_new_session(self):
        result = self.apply_passage()
        self.song.file_path = str(self.directory / 'human.als')
        self.assertEqual(self.native.status(result['operationId'])['status'], 'conflict')
        self.assert_refused('STALE_SESSION', lambda: self.restore_passage(result))
        self.assertEqual(self.delete_calls, 0)

    def test_production_uncertain_removal_reconciles_without_second_delete(self):
        result = self.apply_passage(); self.raise_after_delete = True
        uncertain = self.restore_passage(result)
        self.assertEqual(uncertain['status'], 'unknown_completion')
        status = self.native.status(result['operationId'])
        self.assertEqual(status['status'], 'restored')
        self.assertTrue(status['reconciledAfterUncertainRemoval'])
        self.assertEqual(self.restore_passage(result)['status'], 'restored')
        self.assertEqual(self.delete_calls, 1)

    def test_production_saved_copy_hash_changed_after_grant_refused(self):
        params = self.approval(); self.save_xml(expression='<EventList/>')
        self.assert_refused('BASELINE_CHANGED', lambda: self.apply_passage(params))

    def test_production_wrapper_churn_is_stable_but_values_stay_protected(self):
        from types import SimpleNamespace
        owner = self
        class Rack:
            name = 'Rack'
            class_name = 'AudioEffectGroupDevice'
            can_have_chains = True
            _live_ptr = 800
            parameters = []
            @property
            def chains(self):
                # Fresh Python objects model Live chain/parameter wrappers that
                # expose no durable native pointer. The actual structure is same.
                parameter = SimpleNamespace(name='Gain', value=owner.dynamic_value, min=0., max=1., automation_state=0)
                device = SimpleNamespace(name='Utility', class_name='StereoGain', parameters=[parameter], can_have_chains=False)
                return [SimpleNamespace(name='Chain', devices=[device])]
        self.dynamic_value = .5
        self.track.devices = [Rack()]
        before = self.native.observe()
        after = self.native.observe()
        self.assertEqual(before['observedRevision'], after['observedRevision'])
        self.assertEqual(before['nativeProtection'], after['nativeProtection'])
        self.assertTrue(after['nativeContextDiagnostics']['identityFallbacks'])
        self.assertEqual(after['nativeContextDiagnostics']['fieldChanges'], [])
        self.dynamic_value = .6
        changed = self.native.observe()
        self.assertNotEqual(changed['observedRevision'], after['observedRevision'])
        self.assertNotEqual(changed['nativeProtection'], after['nativeProtection'])
        delta = changed['nativeContextDiagnostics']['fieldChanges']
        self.assertEqual(len(delta), 1)
        self.assertTrue(delta[0]['field'].endswith('/parameters/0/value'))
        self.assertEqual((delta[0]['before'], delta[0]['after']), (.5, .6))
        # The diagnostic now has no change, but semantic revision stays same.
        fresh = self.native.observe()
        self.assertEqual(fresh['observedRevision'], changed['observedRevision'])
        self.assertEqual(fresh['nativeContextDiagnostics']['fieldChanges'], [])

    def test_production_master_without_mute_is_not_falsely_truncated(self):
        from types import SimpleNamespace
        self.song.master_track = SimpleNamespace(_live_ptr=900, name='Master', devices=[])
        observation = self.native.observe()
        self.assertFalse(observation['truncated'])
        self.assertEqual(observation['nativeContextErrors'], [])
        self.assertEqual(self.native._track_context(self.song.master_track, master=True)['muteCoverage'], 'not_applicable_master_track')
        # A missing normal or return-track mute remains an actual coverage failure.
        self.song.return_tracks = [SimpleNamespace(_live_ptr=901, name='Return', devices=[])]
        observation = self.native.observe()
        self.assertTrue(observation['truncated'])
        self.assertEqual(observation['nativeContextErrors'][0]['scope'], 'return')
        self.assertIn("'mute'", observation['nativeContextErrors'][0]['message'])

    def test_production_actual_transport_is_bounded_and_never_means_listened(self):
        result = self.apply_passage()
        params = {'taskId': result['taskId'], 'sessionId': result['sessionId'], 'startBeat': 8., 'endBeat': 12.}
        playing = self.native.handle('native_passage_audition', params)
        self.assertTrue(playing['playing']); self.assertFalse(playing['completed'])
        self.assertTrue(self.song.is_playing); self.assertFalse(self.song.loop)
        self.song.current_song_time = 12.
        self.native.tick()
        stopped = self.native.handle('native_passage_playback_status', {'taskId': result['taskId'], 'sessionId': result['sessionId']})
        self.assertFalse(stopped['playing']); self.assertTrue(stopped['completed'])
        self.assertEqual(stopped['producerAcceptance'], 'pending')
        self.assertFalse(stopped['nativeAudioCapture'])
        self.assertFalse(self.song.is_playing); self.assertTrue(self.song.loop)

    def test_production_delayed_native_start_waits_truthfully_then_completes(self):
        result = self.apply_passage()
        params = {'taskId': result['taskId'], 'sessionId': result['sessionId'], 'startBeat': 8., 'endBeat': 12.}
        self.song.start_playing = lambda: None
        starting = self.native.handle('native_passage_audition', params)
        self.assertTrue(starting['starting'])
        self.assertFalse(starting['playing']); self.assertFalse(starting['transportPlaying'])
        self.native.tick()
        self.assertTrue(self.native.playback_status(params)['starting'])
        self.assertIsNotNone(self.native._audition)
        self.song.is_playing = True
        self.native.tick()
        playing = self.native.playback_status(params)
        self.assertFalse(playing['starting']); self.assertTrue(playing['playing'])
        self.assertTrue(playing['transportPlaying']); self.assertFalse(playing['completed'])
        self.song.current_song_time = 12.
        self.native.tick()
        finished = self.native.playback_status(params)
        self.assertTrue(finished['completed']); self.assertFalse(finished['starting'])
        self.assertEqual(finished['producerAcceptance'], 'pending')

    def test_production_never_started_native_transport_fails_after_bounded_grace(self):
        result = self.apply_passage()
        params = {'taskId': result['taskId'], 'sessionId': result['sessionId'], 'startBeat': 8., 'endBeat': 12.}
        self.song.start_playing = lambda: None
        self.native.handle('native_passage_audition', params)
        self.song.current_song_time = 12.  # Cursor alone never proves playback.
        self.native._audition['startDeadlineMonotonic'] = 0.
        self.native.tick()
        failed = self.native.playback_status(params)
        self.assertTrue(failed['startupFailed'])
        self.assertFalse(failed['starting']); self.assertFalse(failed['playing'])
        self.assertFalse(failed['completed']); self.assertFalse(failed['transportPlaying'])
        self.assertIsNone(self.native._audition)
        self.assertTrue(self.song.loop)
        self.assertEqual(failed['producerAcceptance'], 'pending')

    def test_production_explicit_stop_during_startup_cancels_without_completion(self):
        result = self.apply_passage()
        params = {'taskId': result['taskId'], 'sessionId': result['sessionId'], 'startBeat': 8., 'endBeat': 12.}
        self.song.start_playing = lambda: None
        self.native.handle('native_passage_audition', params)
        stopped = self.native.handle('native_passage_stop', {'taskId': result['taskId'], 'sessionId': result['sessionId']})
        self.assertFalse(stopped['starting']); self.assertFalse(stopped['playing'])
        self.assertFalse(stopped['completed']); self.assertIsNone(self.native._audition)
        self.assertTrue(self.song.loop)

    def test_production_manual_stop_after_observed_start_never_reenters_grace(self):
        result = self.apply_passage()
        params = {'taskId': result['taskId'], 'sessionId': result['sessionId'], 'startBeat': 8., 'endBeat': 12.}
        self.native.handle('native_passage_audition', params)
        self.song.is_playing = False
        self.native.tick()
        stopped = self.native.playback_status(params)
        self.assertFalse(stopped['starting']); self.assertFalse(stopped['completed'])
        self.assertIsNone(self.native._audition)

    def test_production_session_override_or_unknown_arrangement_blocks_audition(self):
        result = self.apply_passage()
        params = {'taskId': result['taskId'], 'sessionId': result['sessionId'], 'startBeat': 8., 'endBeat': 12.}
        self.song.back_to_arranger = True
        self.assert_refused('ARRANGEMENT_OVERRIDE', lambda: self.native.handle('native_passage_audition', params))
        del self.song.back_to_arranger
        self.assert_refused('ARRANGEMENT_OVERRIDE', lambda: self.native.handle('native_passage_audition', params))
        self.assertFalse(self.song.is_playing)

    def test_production_human_session_launch_relinquishes_without_stopping_human_playback(self):
        result = self.apply_passage()
        params = {'taskId': result['taskId'], 'sessionId': result['sessionId'], 'startBeat': 8., 'endBeat': 12.}
        self.native.handle('native_passage_audition', params)
        self.song.back_to_arranger = True
        self.native.tick()
        state = self.native.playback_status(params)
        self.assertFalse(state['completed']); self.assertTrue(state['interruptedBySessionOverride'])
        self.assertFalse(state['playing']); self.assertTrue(self.song.is_playing)
        self.assertEqual(state['producerAcceptance'], 'pending')

    def test_production_interrupted_playback_does_not_claim_completion(self):
        result = self.apply_passage()
        params = {'taskId': result['taskId'], 'sessionId': result['sessionId'], 'startBeat': 8., 'endBeat': 12.}
        self.native.handle('native_passage_audition', params)
        self.song.current_song_time = 9.; self.song.is_playing = False
        self.native.tick()
        self.assertFalse(self.native.playback_status(params)['completed'])

    def test_production_validation_rejects_extra_parameters_and_oversized_audition(self):
        self.assert_refused('INVALID_REQUEST', lambda: validate_params('native_passage_observe', {'path': '/tmp'}))
        self.assert_refused('INVALID_REQUEST', lambda: validate_params('native_passage_audition', {'taskId': 'task', 'sessionId': 'session', 'startBeat': 0., 'endBeat': 257.}))


    # Transport ownership (source preview and task audition share one begin/finish path).

    def live_like_transport(self, baseline_cursor=32.):
        """Fake Live transport: stop returns the cursor to where playback started, as Live does."""
        self.start_calls = 0
        self.stop_calls = 0
        self.song.current_song_time = baseline_cursor
        self.song.loop, self.song.loop_start, self.song.loop_length = True, 0., 4.
        def start():
            self.start_calls += 1
            self.song.is_playing = True
            self.song.play_started_at = self.song.current_song_time
        def stop():
            self.stop_calls += 1
            if self.song.is_playing:
                self.song.is_playing = False
                self.song.current_song_time = self.song.play_started_at
        self.song.start_playing, self.song.stop_playing = start, stop

    def source_params(self, start=0., end=4., scope='source-scope'):
        return {'scopeId': scope, 'sessionId': self.reader.snapshot()['sessionId'], 'startBeat': start, 'endBeat': end}

    def status_params(self, params):
        return {'taskId': params.get('scopeId', params.get('taskId')), 'sessionId': params['sessionId']}

    def start_source_preview(self, **overrides):
        self.live_like_transport()
        params = self.source_params(**overrides)
        return params, self.native.handle('native_passage_source_audition', params)

    def test_source_preview_restores_loop_and_cursor_on_completion(self):
        params, started = self.start_source_preview()
        self.assertEqual(started['kind'], 'source-preview'); self.assertEqual(started['taskId'], 'source-scope')
        self.assertTrue(started['playing']); self.assertFalse(started['completed'])
        self.assertEqual(started['transportRestore'], {'loop': 'pending', 'cursor': 'pending', 'loopBrace': 'unchanged', 'baselineCursorBeat': 32., 'baselineLoopEnabled': True})
        self.assertFalse(started['humanTransportChange']); self.assertEqual(started['producerAcceptance'], 'pending')
        self.assertFalse(self.song.loop); self.assertEqual(self.song.current_song_time, 0.); self.assertTrue(self.song.is_playing)
        self.song.current_song_time = 4.
        self.native.tick()
        finished = self.native.handle('native_passage_playback_status', self.status_params(params))
        self.assertTrue(finished['completed']); self.assertFalse(finished['playing'])
        self.assertEqual(finished['transportRestore']['loop'], 'restored')
        self.assertEqual(finished['transportRestore']['cursor'], 'restored')
        self.assertEqual(finished['transportRestore']['loopBrace'], 'unchanged')
        self.assertFalse(finished['humanTransportChange'])
        self.assertTrue(self.song.loop); self.assertEqual(self.song.current_song_time, 32.); self.assertFalse(self.song.is_playing)
        self.assertEqual((self.start_calls, self.stop_calls), (1, 1))
        self.assertIsNone(self.native._audition)
        self.assertIn('does not establish', finished['message'])
        json.dumps(finished, allow_nan=False)

    def test_source_preview_explicit_stop_restores_cursor_and_loop(self):
        params, _ = self.start_source_preview()
        self.song.current_song_time = 2.5
        self.song.play_started_at = 0.
        stopped = self.native.handle('native_passage_stop', self.status_params(params))
        self.assertFalse(stopped['completed']); self.assertFalse(stopped['playing']); self.assertFalse(stopped['starting'])
        self.assertEqual(stopped['transportRestore']['loop'], 'restored')
        self.assertEqual(stopped['transportRestore']['cursor'], 'restored')
        self.assertTrue(self.song.loop); self.assertEqual(self.song.current_song_time, 32.); self.assertFalse(self.song.is_playing)
        self.assertEqual(self.start_calls, 1)
        self.assertIsNone(self.native._audition)

    def test_source_preview_human_stop_leaves_cursor_but_restores_loop_flag(self):
        params, _ = self.start_source_preview()
        # The producer pressed stop: Live returned the cursor to the start on its own.
        self.song.is_playing = False; self.song.current_song_time = 0.
        self.native.tick()
        state = self.native.playback_status(self.status_params(params))
        self.assertFalse(state['completed']); self.assertFalse(state['playing'])
        self.assertEqual(state['transportRestore']['cursor'], 'human_changed')
        self.assertEqual(state['transportRestore']['loop'], 'restored')
        self.assertTrue(state['humanTransportChange'])
        self.assertEqual(self.song.current_song_time, 0.); self.assertTrue(self.song.loop)
        self.assertEqual(self.stop_calls, 0); self.assertEqual(self.start_calls, 1)
        self.assertIsNone(self.native._audition)

    def test_explicit_stop_after_human_stop_in_same_slot_leaves_cursor(self):
        params, _ = self.start_source_preview()
        self.native.tick()
        self.assertTrue(self.native._audition['observedPlaying'])
        # The producer pressed stop in Live; Live rewound to the play start before our request landed.
        self.song.is_playing = False
        self.song.current_song_time = params['startBeat']
        stopped = self.native.handle('native_passage_stop', self.status_params(params))
        self.assertEqual(self.stop_calls, 0)
        self.assertEqual(stopped['transportRestore']['cursor'], 'human_changed')
        self.assertEqual(stopped['transportRestore']['loop'], 'restored')
        self.assertTrue(stopped['humanTransportChange'])
        self.assertEqual(self.song.current_song_time, params['startBeat'])
        self.assertIn('left where the producer put it', stopped['message'])
        self.assertIsNone(self.native._audition)

    def test_cursor_left_at_stop_position_by_live_is_restored(self):
        # Observed on Live 12.4.6: stop leaves the playhead where playback stopped instead of rewinding.
        params, _ = self.start_source_preview()
        self.song.stop_playing = lambda: setattr(self.song, 'is_playing', False)
        self.song.current_song_time = 4.1
        self.native.tick()
        final = self.native.playback_status(self.status_params(params))
        self.assertTrue(final['completed'])
        self.assertEqual(final['transportRestore']['cursor'], 'restored')
        self.assertEqual(final['transportRestore']['loop'], 'restored')
        self.assertFalse(final['humanTransportChange'])
        self.assertEqual(self.song.current_song_time, 32.)

    def test_cursor_far_from_trax_playback_after_stop_is_left_alone_without_blame(self):
        params, _ = self.start_source_preview()
        def stop():
            self.song.is_playing = False
            self.song.current_song_time = 200.
        self.song.stop_playing = stop
        self.song.current_song_time = 4.
        self.native.tick()
        final = self.native.playback_status(self.status_params(params))
        self.assertEqual(final['transportRestore']['cursor'], 'unavailable')
        self.assertFalse(final['humanTransportChange'])
        self.assertIn('left alone', final['message'])
        self.assertEqual(self.song.current_song_time, 200.)

    def test_start_failure_undoes_only_written_transport_state_without_blame(self):
        from types import SimpleNamespace
        self.live_like_transport()
        params = self.source_params()
        class RefusingCursor(SimpleNamespace):
            @property
            def current_song_time(self):
                return self._cursor
            @current_song_time.setter
            def current_song_time(self, value):
                raise RuntimeError('cursor refused')
        replacement = RefusingCursor(**{k: v for k, v in vars(self.song).items() if k != 'current_song_time'})
        replacement._cursor = 32.
        self.song = replacement
        with self.assertRaises(RuntimeError):
            self.native.handle('native_passage_source_audition', params)
        state = self.native.playback_status(self.status_params(params))
        self.assertEqual(state['transportRestore']['loop'], 'restored')
        self.assertEqual(state['transportRestore']['cursor'], 'unchanged')
        self.assertFalse(state['humanTransportChange']); self.assertFalse(state['completed'])
        self.assertIn('did not accept', state['message'])
        self.assertEqual((self.start_calls, self.stop_calls), (0, 0))
        self.assertTrue(self.song.loop); self.assertIsNone(self.native._audition)

    def test_unreadable_is_playing_ends_trax_audition_without_blame(self):
        params, _ = self.start_source_preview()
        self.native.tick()
        del self.song.is_playing
        self.song.current_song_time = 2.
        self.native.tick()
        final = self.native.playback_status(self.status_params(params))
        self.assertEqual(self.stop_calls, 1)
        self.assertEqual(final['transportRestore']['cursor'], 'unavailable')
        self.assertFalse(final['completed']); self.assertFalse(final['humanTransportChange'])
        self.assertIsNone(self.native._audition)

    def test_startup_grace_does_not_inflate_relocation_slack(self):
        self.live_like_transport()
        params = self.source_params(start=0., end=4.)
        self.song.start_playing = lambda: None  # Live never applies TRAX's start request.
        self.native.handle('native_passage_source_audition', params)
        self.native._audition['lastTickMonotonic'] -= 1.5
        self.native.tick()  # still within the start-up grace; the tick clock is refreshed
        self.song.is_playing = True  # the producer starts their own playback elsewhere
        self.song.current_song_time = 9.
        self.native.tick()
        state = self.native.playback_status(self.status_params(params))
        self.assertFalse(state['completed']); self.assertTrue(state.get('interruptedByHumanTransport'))
        self.assertEqual(self.stop_calls, 0); self.assertTrue(self.song.is_playing)
        self.assertIsNone(self.native._audition)

    def test_source_preview_human_loop_on_during_audition_is_left_alone(self):
        params, _ = self.start_source_preview()
        self.song.loop = True
        self.song.current_song_time = 4.
        self.native.tick()
        state = self.native.playback_status(self.status_params(params))
        self.assertTrue(state['completed'])
        self.assertEqual(state['transportRestore']['loop'], 'human_changed')
        self.assertEqual(state['transportRestore']['cursor'], 'restored')
        self.assertTrue(state['humanTransportChange']); self.assertTrue(self.song.loop)

    def test_source_preview_moved_loop_brace_is_reported_and_never_written(self):
        params, _ = self.start_source_preview()
        self.song.loop_start, self.song.loop_length = 8., 16.
        self.song.current_song_time = 4.
        self.native.tick()
        state = self.native.playback_status(self.status_params(params))
        self.assertEqual(state['transportRestore']['loopBrace'], 'human_changed')
        self.assertEqual(state['transportRestore']['loop'], 'restored')
        self.assertTrue(state['humanTransportChange'])
        self.assertEqual((self.song.loop_start, self.song.loop_length), (8., 16.))

    def test_source_preview_record_armed_relinquishes_without_stop_or_writes(self):
        for field in ('record_mode', 'session_record'):
            with self.subTest(field=field):
                params, _ = self.start_source_preview(scope='scope-' + field.replace('_', '-'))
                self.song.current_song_time = 1.5
                setattr(self.song, field, True)
                self.native.tick()
                state = self.native.playback_status(self.status_params(params))
                self.assertIsNone(self.native._audition)
                self.assertFalse(state['playing']); self.assertFalse(state['completed'])
                self.assertEqual(state['transportRestore']['loop'], 'human_changed')
                self.assertEqual(state['transportRestore']['cursor'], 'human_changed')
                self.assertTrue(state['humanTransportChange']); self.assertTrue(state['interruptedByRecording'])
                self.assertIn('recording', state['message'])
                self.assertEqual(self.stop_calls, 0); self.assertTrue(self.song.is_playing)
                self.assertFalse(self.song.loop); self.assertEqual(self.song.current_song_time, 1.5)
                setattr(self.song, field, False); self.song.is_playing = False

    def test_source_preview_explicit_stop_while_record_armed_relinquishes_without_stop(self):
        params, _ = self.start_source_preview()
        self.song.record_mode = True
        stopped = self.native.handle('native_passage_stop', self.status_params(params))
        self.assertEqual(stopped['transportRestore']['cursor'], 'human_changed')
        self.assertEqual(self.stop_calls, 0); self.assertTrue(self.song.is_playing); self.assertFalse(self.song.loop)
        self.assertIsNone(self.native._audition)

    def test_source_preview_session_override_relinquishes_with_cursor_human_changed(self):
        params, _ = self.start_source_preview()
        self.song.back_to_arranger = True
        self.native.tick()
        state = self.native.playback_status(self.status_params(params))
        self.assertTrue(state['interruptedBySessionOverride'])
        self.assertEqual(state['transportRestore']['loop'], 'restored')
        self.assertEqual(state['transportRestore']['cursor'], 'human_changed')
        self.assertTrue(state['humanTransportChange'])
        self.assertTrue(self.song.is_playing); self.assertTrue(self.song.loop); self.assertEqual(self.stop_calls, 0)

    def test_source_preview_refused_while_transport_or_recording_active(self):
        self.live_like_transport()
        params = self.source_params()
        self.song.is_playing = True
        self.assert_refused('TRANSPORT_ACTIVE', lambda: self.native.handle('native_passage_source_audition', params))
        self.song.is_playing = False
        for field in ('record_mode', 'session_record'):
            setattr(self.song, field, True)
            self.assert_refused('TRANSPORT_ACTIVE', lambda: self.native.handle('native_passage_source_audition', params))
            setattr(self.song, field, False)
        self.assertEqual(self.start_calls, 0); self.assertTrue(self.song.loop); self.assertEqual(self.song.current_song_time, 32.)

    def test_source_preview_refused_when_unsaved_or_session_overridden(self):
        self.live_like_transport()
        self.song.file_path = ''
        self.assert_refused('UNSAVED_SET', lambda: self.native.handle('native_passage_source_audition', self.source_params()))
        self.song.file_path = str(self.saved)
        self.song.back_to_arranger = True
        self.assert_refused('ARRANGEMENT_OVERRIDE', lambda: self.native.handle('native_passage_source_audition', self.source_params()))
        del self.song.back_to_arranger
        self.assert_refused('ARRANGEMENT_OVERRIDE', lambda: self.native.handle('native_passage_source_audition', self.source_params()))
        self.song.back_to_arranger = False
        stale = dict(self.source_params(), sessionId='session_other')
        self.assert_refused('STALE_SESSION', lambda: self.native.handle('native_passage_source_audition', stale))
        self.assertEqual(self.start_calls, 0); self.assertFalse(self.song.is_playing); self.assertTrue(self.song.loop)

    def test_source_preview_refused_while_another_audition_is_active(self):
        result = self.apply_passage()
        self.live_like_transport()
        task = {'taskId': result['taskId'], 'sessionId': result['sessionId'], 'startBeat': 8., 'endBeat': 12.}
        self.native.handle('native_passage_audition', task)
        # The transport is playing under the task audition: never interrupt it.
        self.assert_refused('TRANSPORT_ACTIVE', lambda: self.native.handle('native_passage_source_audition', self.source_params()))
        self.native.handle('native_passage_stop', {'taskId': task['taskId'], 'sessionId': task['sessionId']})
        # Ownership is taken as soon as a start is requested, even before Live reports playback.
        self.song.start_playing = lambda: None
        params = self.source_params()
        self.native.handle('native_passage_source_audition', params)
        self.assertFalse(self.song.is_playing)
        self.assert_refused('AUDITION_ACTIVE', lambda: self.native.handle('native_passage_audition', task))
        self.assert_refused('AUDITION_ACTIVE', lambda: self.native.handle('native_passage_source_audition', self.source_params(scope='second')))
        self.assert_refused('AUDITION_SCOPE', lambda: self.native.handle('native_passage_stop', {'taskId': 'second', 'sessionId': params['sessionId']}))
        self.assertIsNotNone(self.native._audition)

    def test_source_preview_without_transport_methods_is_refused_before_writes(self):
        self.live_like_transport()
        del self.song.stop_playing
        self.assert_refused('UNSUPPORTED_TRANSPORT', lambda: self.native.handle('native_passage_source_audition', self.source_params()))
        self.assertTrue(self.song.loop); self.assertEqual(self.song.current_song_time, 32.)

    def test_source_preview_validation_bounds(self):
        valid = {'scopeId': 'scope', 'sessionId': 'session', 'startBeat': 0., 'endBeat': 256.}
        validate_params('native_passage_source_audition', valid)
        self.assertEqual(validate_request({'version': 1, 'id': 'r', 'clientId': 'c', 'connectionId': 'live_test', 'method': 'native_passage_source_audition', 'params': valid}, 'live_test')['method'], 'native_passage_source_audition')
        invalid = [
            {**valid, 'endBeat': 257.}, {**valid, 'startBeat': 4., 'endBeat': 4.}, {**valid, 'startBeat': 8., 'endBeat': 4.},
            {**valid, 'startBeat': -1.}, {**valid, 'startBeat': 999999., 'endBeat': 1000001.}, {**valid, 'endBeat': float('nan')},
            {**valid, 'endBeat': float('inf')}, {**valid, 'endBeat': True}, {**valid, 'endBeat': '4'},
            {**valid, 'scopeId': 'bad scope'}, {**valid, 'scopeId': 'x' * 101}, {**valid, 'scopeId': ''}, {**valid, 'sessionId': 7},
            {**valid, 'taskId': 'task'}, {k: v for k, v in valid.items() if k != 'endBeat'}, {**valid, 'grantId': 'grant'}, [], None,
        ]
        for params in invalid:
            with self.subTest(params=params):
                self.assert_refused('INVALID_REQUEST', lambda: validate_params('native_passage_source_audition', params))
        self.assert_refused('INVALID_REQUEST', lambda: validate_params('native_passage_audition', {**valid, 'endBeat': 257.}))

    def test_task_audition_restores_cursor_and_reports_kind(self):
        result = self.apply_passage()
        self.live_like_transport()
        params = {'taskId': result['taskId'], 'sessionId': result['sessionId'], 'startBeat': 8., 'endBeat': 12.}
        started = self.native.handle('native_passage_audition', params)
        self.assertEqual(started['kind'], 'task-audition')
        self.assertEqual(started['transportRestore']['cursor'], 'pending'); self.assertEqual(started['transportRestore']['loop'], 'pending')
        self.assertEqual(self.song.current_song_time, 8.)
        self.song.current_song_time = 12.
        self.native.tick()
        finished = self.native.playback_status(params)
        self.assertTrue(finished['completed']); self.assertEqual(finished['kind'], 'task-audition')
        self.assertEqual(finished['transportRestore']['loop'], 'restored')
        self.assertEqual(finished['transportRestore']['cursor'], 'restored')
        self.assertFalse(finished['humanTransportChange'])
        self.assertEqual(self.song.current_song_time, 32.); self.assertTrue(self.song.loop)
        self.assertEqual(self.start_calls, 1)

    def test_task_audition_still_requires_owned_record_and_exact_range(self):
        self.live_like_transport()
        session = self.reader.snapshot()['sessionId']
        self.assert_refused('AUDITION_SCOPE', lambda: self.native.handle('native_passage_audition', {'taskId': 'production_task', 'sessionId': session, 'startBeat': 0., 'endBeat': 4.}))
        result = self.apply_passage()
        self.assert_refused('AUDITION_SCOPE', lambda: self.native.handle('native_passage_audition', {'taskId': result['taskId'], 'sessionId': result['sessionId'], 'startBeat': 8., 'endBeat': 16.}))
        self.assertEqual(self.start_calls, 0)

    def test_cursor_restoration_never_starts_playback(self):
        params, _ = self.start_source_preview()
        self.song.start_playing = lambda: self.fail('Cursor restoration started playback')
        self.song.current_song_time = 4.
        self.native.tick()
        completed = self.native.playback_status(self.status_params(params))
        self.assertEqual(completed['transportRestore']['cursor'], 'restored')
        self.assertEqual(self.song.current_song_time, 32.); self.assertFalse(self.song.is_playing)
        params, _ = self.start_source_preview(scope='second')
        self.song.start_playing = lambda: self.fail('Cursor restoration started playback')
        stopped = self.native.handle('native_passage_stop', self.status_params(params))
        self.assertEqual(stopped['transportRestore']['cursor'], 'restored')
        self.assertEqual(self.song.current_song_time, 32.); self.assertFalse(self.song.is_playing)

    def test_cursor_relocated_by_human_before_trax_stop_relinquishes_without_stopping(self):
        params, _ = self.start_source_preview()
        self.song.play_started_at = 20.  # The producer relocated the playhead during the preview.
        self.song.current_song_time = 24.
        self.native._audition['startedMonotonic'] -= 100000.
        self.native.tick()
        state = self.native.playback_status(self.status_params(params))
        self.assertEqual(state['transportRestore']['cursor'], 'human_changed')
        self.assertEqual(state['transportRestore']['loop'], 'restored')
        self.assertTrue(state['humanTransportChange']); self.assertFalse(state['completed'])
        self.assertTrue(state['interruptedByHumanTransport'])
        # The time bound never stops a transport the producer visibly took over.
        self.assertEqual(self.stop_calls, 0); self.assertTrue(self.song.is_playing)
        self.assertEqual(self.song.current_song_time, 24.); self.assertTrue(self.song.loop)
        self.assertIsNone(self.native._audition)

    # Human playhead relocation during an audition is a takeover, never a completion.

    def test_forward_jump_past_end_is_takeover_not_completion(self):
        params, _ = self.start_source_preview(start=0., end=32.)
        self.song.current_song_time = 236.  # The producer clicked far ahead in the arrangement.
        self.native.tick()
        state = self.native.playback_status(self.status_params(params))
        self.assertFalse(state['completed']); self.assertFalse(state['playing'])
        self.assertTrue(state['interruptedByHumanTransport']); self.assertIn('relinquished', state['message'])
        self.assertEqual(state['transportRestore']['cursor'], 'human_changed')
        self.assertEqual(state['transportRestore']['loop'], 'restored')
        self.assertTrue(state['humanTransportChange'])
        self.assertEqual(self.stop_calls, 0); self.assertTrue(self.song.is_playing)
        self.assertEqual(self.song.current_song_time, 236.); self.assertTrue(self.song.loop)
        self.assertIsNone(self.native._audition)
        json.dumps(state, allow_nan=False)

    def test_backward_relocation_is_takeover_without_stop(self):
        params, _ = self.start_source_preview(start=8., end=16.)
        self.song.current_song_time = 10.
        self.native.tick()
        self.assertIsNotNone(self.native._audition); self.assertTrue(self.native.playback_status(self.status_params(params))['playing'])
        self.song.current_song_time = 9.  # Moved behind the last observed position.
        self.native.tick()
        state = self.native.playback_status(self.status_params(params))
        self.assertFalse(state['completed']); self.assertTrue(state['interruptedByHumanTransport'])
        self.assertEqual(state['transportRestore']['cursor'], 'human_changed'); self.assertTrue(state['humanTransportChange'])
        self.assertEqual(self.stop_calls, 0); self.assertTrue(self.song.is_playing); self.assertEqual(self.song.current_song_time, 9.)
        self.assertIsNone(self.native._audition)

    def test_plausible_tick_advance_is_never_mistaken_for_relocation(self):
        params, _ = self.start_source_preview(start=0., end=64.)
        for cursor in (2., 4.5, 8., 12.):
            self.song.current_song_time = cursor
            self.native.tick()
            self.assertIsNotNone(self.native._audition, cursor)
        self.assertEqual(self.native._audition['lastCursor'], 12.)
        self.song.current_song_time = 64.  # A large gap between ticks is allowed when that much wall time passed.
        self.native._audition['lastTickMonotonic'] -= 60.
        self.native.tick()
        state = self.native.playback_status(self.status_params(params))
        self.assertTrue(state['completed']); self.assertFalse(state['humanTransportChange'])
        self.assertEqual(self.stop_calls, 1)

    def test_first_observed_playback_far_from_start_is_not_owned(self):
        self.live_like_transport()
        real_start = self.song.start_playing
        self.song.start_playing = lambda: None  # Live never reports the TRAX start.
        params = self.source_params(start=0., end=4.)
        self.native.handle('native_passage_source_audition', params)
        self.native.tick()
        self.assertTrue(self.native.playback_status(self.status_params(params))['starting'])
        self.song.current_song_time = 100.  # The producer pressed play elsewhere.
        real_start()
        self.native.tick()
        state = self.native.playback_status(self.status_params(params))
        self.assertFalse(state['completed']); self.assertFalse(state['playing']); self.assertTrue(state['interruptedByHumanTransport'])
        self.assertEqual(state['transportRestore']['cursor'], 'human_changed'); self.assertTrue(state['humanTransportChange'])
        self.assertEqual(self.stop_calls, 0); self.assertTrue(self.song.is_playing); self.assertEqual(self.song.current_song_time, 100.)
        self.assertIsNone(self.native._audition)

    def test_time_bound_with_human_loop_on_relinquishes_instead_of_stopping(self):
        params, _ = self.start_source_preview()
        self.song.loop = True  # The producer switched Loop on to keep listening to the brace.
        self.song.current_song_time = 2.
        self.native._audition['startedMonotonic'] -= 100000.
        self.native.tick()
        state = self.native.playback_status(self.status_params(params))
        self.assertFalse(state['completed']); self.assertTrue(state['interruptedByHumanTransport'])
        self.assertEqual(state['transportRestore']['loop'], 'human_changed')
        self.assertEqual(state['transportRestore']['cursor'], 'human_changed'); self.assertTrue(state['humanTransportChange'])
        self.assertEqual(self.stop_calls, 0); self.assertTrue(self.song.is_playing); self.assertTrue(self.song.loop)
        self.assertEqual(self.song.current_song_time, 2.); self.assertIsNone(self.native._audition)

    def test_time_bound_without_human_change_still_stops_and_restores(self):
        params, _ = self.start_source_preview()
        self.song.current_song_time = 2.
        self.native._audition['startedMonotonic'] -= 100000.
        self.native.tick()
        state = self.native.playback_status(self.status_params(params))
        self.assertFalse(state['completed']); self.assertNotIn('interruptedByHumanTransport', state)
        self.assertEqual(state['transportRestore']['cursor'], 'restored'); self.assertFalse(state['humanTransportChange'])
        self.assertEqual(self.stop_calls, 1); self.assertFalse(self.song.is_playing); self.assertEqual(self.song.current_song_time, 32.)

    # Live applies stop_playing asynchronously: the cursor decision waits for is_playing to read False.

    def async_stop_transport(self):
        """Fake Live whose stop only takes effect when the test later calls settle_stop(), as on a real host."""
        self.live_like_transport()
        self.stop_requested = False
        def stop():
            self.stop_calls += 1
            self.stop_requested = True
        def settle_stop():
            if self.stop_requested and self.song.is_playing:
                self.song.is_playing = False
                self.song.current_song_time = self.song.play_started_at
        self.song.stop_playing = stop
        self.settle_stop = settle_stop

    def test_deferred_cursor_restore_after_async_stop_is_restored_not_human_changed(self):
        self.async_stop_transport()
        params = self.source_params()
        self.native.handle('native_passage_source_audition', params)
        self.song.start_playing = lambda: self.fail('Cursor restoration started playback')
        self.song.current_song_time = 4.
        self.native.tick()
        pending = self.native.playback_status(self.status_params(params))
        self.assertTrue(pending['completed']); self.assertFalse(pending['playing']); self.assertTrue(pending['transportPlaying'])
        self.assertEqual(pending['transportRestore']['cursor'], 'pending')
        self.assertEqual(pending['transportRestore']['loop'], 'restored')
        self.assertFalse(pending['humanTransportChange'])
        self.assertEqual(self.stop_calls, 1); self.assertIsNone(self.native._audition); self.assertIsNotNone(self.native._restoring)
        self.assertEqual(self.song.current_song_time, 4.)  # Nothing is written while Live still reports playing.
        self.native.tick()
        self.assertEqual(self.native.playback_status(self.status_params(params))['transportRestore']['cursor'], 'pending')
        self.settle_stop()
        self.native.tick()
        final = self.native.playback_status(self.status_params(params))
        self.assertEqual(final['transportRestore']['cursor'], 'restored')
        self.assertEqual(final['transportRestore']['loop'], 'restored')
        self.assertFalse(final['humanTransportChange']); self.assertTrue(final['completed']); self.assertFalse(final['transportPlaying'])
        self.assertEqual(self.song.current_song_time, 32.); self.assertFalse(self.song.is_playing); self.assertTrue(self.song.loop)
        self.assertIsNone(self.native._restoring); self.assertEqual(self.stop_calls, 1)
        self.assertIn('does not establish', final['message'])
        json.dumps(final, allow_nan=False)

    def test_deferred_cursor_restore_on_explicit_stop(self):
        self.async_stop_transport()
        params = self.source_params()
        self.native.handle('native_passage_source_audition', params)
        self.song.current_song_time = 2.5
        stopped = self.native.handle('native_passage_stop', self.status_params(params))
        self.assertEqual(stopped['transportRestore']['cursor'], 'pending'); self.assertFalse(stopped['humanTransportChange'])
        self.assertFalse(stopped['completed']); self.assertFalse(stopped['playing'])
        self.settle_stop()
        self.native.tick()
        final = self.native.playback_status(self.status_params(params))
        self.assertEqual(final['transportRestore']['cursor'], 'restored'); self.assertFalse(final['humanTransportChange'])
        self.assertEqual(self.song.current_song_time, 32.)

    def test_deferred_cursor_restore_deadline_reports_unavailable_not_human_changed(self):
        self.async_stop_transport()
        params = self.source_params()
        self.native.handle('native_passage_source_audition', params)
        self.song.current_song_time = 4.
        self.native.tick()
        self.assertEqual(self.native.playback_status(self.status_params(params))['transportRestore']['cursor'], 'pending')
        self.native._restoring['deadlineMonotonic'] = 0.
        self.native.tick()
        final = self.native.playback_status(self.status_params(params))
        self.assertEqual(final['transportRestore']['cursor'], 'unavailable')
        self.assertFalse(final['humanTransportChange']); self.assertIn('no human change is claimed', final['message'])
        self.assertEqual(self.song.current_song_time, 4.); self.assertIsNone(self.native._restoring)

    def test_deferred_cursor_restore_respects_human_relocation_after_stop(self):
        self.async_stop_transport()
        params = self.source_params()
        self.native.handle('native_passage_source_audition', params)
        self.song.current_song_time = 4.
        self.native.tick()
        self.settle_stop()
        # The producer moved the stopped playhead far outside TRAX's playback window before TRAX could
        # decide: the cursor is left alone, and no human change is claimed without evidence.
        self.song.current_song_time = 40.
        self.native.tick()
        final = self.native.playback_status(self.status_params(params))
        self.assertEqual(final['transportRestore']['cursor'], 'unavailable'); self.assertFalse(final['humanTransportChange'])
        self.assertEqual(self.song.current_song_time, 40.)

    def test_deferred_cursor_restore_never_writes_while_recording_is_armed(self):
        self.async_stop_transport()
        params = self.source_params()
        self.native.handle('native_passage_source_audition', params)
        self.song.current_song_time = 4.
        self.native.tick()
        self.settle_stop()
        self.song.record_mode = True
        self.native.tick()
        final = self.native.playback_status(self.status_params(params))
        self.assertEqual(final['transportRestore']['cursor'], 'human_changed'); self.assertIn('recording', final['message'])
        self.assertEqual(self.song.current_song_time, 0.); self.assertIsNone(self.native._restoring)
        self.song.record_mode = False

    def test_deferred_cursor_restore_settles_before_a_new_baseline_is_captured(self):
        self.async_stop_transport()
        params = self.source_params()
        self.native.handle('native_passage_source_audition', params)
        self.song.current_song_time = 4.
        self.native.tick()
        # Live still reports playing: a new preview is refused rather than capturing a stale baseline.
        self.assert_refused('TRANSPORT_ACTIVE', lambda: self.native.handle('native_passage_source_audition', self.source_params(scope='second')))
        self.settle_stop()
        first = self.native._restoring['record']  # Only the latest audition is served by status; keep the first record.
        second = self.source_params(scope='second')
        started = self.native.handle('native_passage_source_audition', second)
        self.assertIsNone(self.native._restoring)
        self.assertEqual(started['transportRestore']['baselineCursorBeat'], 32.)  # The first preview's cursor was returned first.
        self.assertEqual(first['transportRestore']['cursor'], 'restored'); self.assertFalse(first['humanTransportChange'])
        self.assertEqual(self.native.playback_status(self.status_params(second))['transportRestore']['cursor'], 'pending')
        self.assertEqual(self.song.current_song_time, 0.); self.assertEqual(self.start_calls, 2)

    def test_close_settles_a_deferred_cursor_restore_as_unavailable(self):
        self.async_stop_transport()
        params = self.source_params()
        self.native.handle('native_passage_source_audition', params)
        self.song.current_song_time = 4.
        self.native.close()
        state = self.native.playback_status(self.status_params(params))
        self.assertEqual(state['transportRestore']['cursor'], 'unavailable'); self.assertFalse(state['humanTransportChange'])
        self.assertIsNone(self.native._restoring); self.assertEqual(self.stop_calls, 1)

    def test_unknown_audition_status_reports_unavailable_restore(self):
        session = self.reader.snapshot()['sessionId']
        state = self.native.handle('native_passage_playback_status', {'taskId': 'never-started', 'sessionId': session})
        self.assertEqual(state['transportRestore'], {'loop': 'unavailable', 'cursor': 'unavailable', 'loopBrace': 'unavailable', 'baselineCursorBeat': None, 'baselineLoopEnabled': None})
        self.assertFalse(state['humanTransportChange']); self.assertFalse(state['playing'])
        self.assertNotIn('kind', state)

    def test_source_preview_needs_no_grant_or_journal(self):
        self.live_like_transport()
        (self.grant_dir / 'production_grant.json').unlink(missing_ok=True)
        params = self.source_params()
        started = self.native.handle('native_passage_source_audition', params)
        self.assertTrue(started['playing']); self.assertEqual(self.duplicate_calls, 0)
        self.assertFalse(any(self.journals.glob('*.json')))
        self.native.close()
        self.assertIsNone(self.native._audition); self.assertFalse(self.song.is_playing)
        self.assertTrue(self.song.loop); self.assertEqual(self.song.current_song_time, 32.)


# Inherited proof tests target a different API; do not rerun them on production.
for name in tuple(dir(proof_tests.NativeTestTests)):
    if name.startswith('test_'):
        setattr(NativePassageTests, name, None)

if __name__ == '__main__':
    unittest.main()


class SimpleNamespaceView:
    def __init__(self, track):
        self.selected_track = track


class NativePassageAudioTests(unittest.TestCase):
    """Audio clip duplication and operation-relevant staleness against the fake host.

    The fake host fixture is composed, not inherited, so the MIDI proof tests do not rerun here.
    """
    def assert_refused(self, code, function):
        with self.assertRaises(ProtocolError) as raised:
            function()
        self.assertEqual(raised.exception.code, code)
    def audio_clip(self, start=0., duration=4., ptr=402):
        from types import SimpleNamespace
        clip = SimpleNamespace(_live_ptr=ptr, name='Loop', start_time=start, end_time=start + duration, start_marker=0., end_marker=duration,
                               loop_start=0., loop_end=duration, looping=True, muted=False, is_midi_clip=False, is_arrangement_clip=True,
                               has_envelopes=False, has_groove=False, groove=None, file_path='/private/samples/kick loop.wav', warping=True, warp_mode=4,
                               gain=0.4, pitch_coarse=0, pitch_fine=0., sample_length=88200,
                               warp_markers=[SimpleNamespace(beat_time=0., sample_time=0.), SimpleNamespace(beat_time=4., sample_time=88200.)])
        clip.listeners = {}
        for field in ('file_path', 'warping', 'warp_mode', 'gain', 'pitch_coarse', 'pitch_fine', 'warp_markers', 'name', 'start_marker', 'end_marker', 'loop_start', 'loop_end', 'looping', 'muted', 'has_envelopes', 'groove'):
            clip.listeners[field] = []
            setattr(clip, 'add_' + field + '_listener', lambda callback, field=field: clip.listeners[field].append(callback))
            setattr(clip, 'remove_' + field + '_listener', lambda callback, field=field: clip.listeners[field].remove(callback))
        return clip

    def audio_track(self):
        owner = self
        class AudioTrack:
            def __init__(self):
                self._live_ptr = 401
                self.name = 'Audio'
                self.has_midi_input, self.has_audio_input, self.is_frozen = False, True, False
                self.mute = False
                self.arrangement_clips, self.clip_slots, self.devices = [], [], []
                self.duplicates = 0
            def duplicate_clip_to_arrangement(self, source, destination):
                self.duplicates += 1
                clip = owner.audio_clip(destination, source.end_time - source.start_time, ptr=500 + self.duplicates)
                clip.name = source.name
                self.arrangement_clips.append(clip)
                return clip
            def delete_clip(self, clip):
                self.arrangement_clips.remove(clip)
        return AudioTrack()

    def save_audio_xml(self, envelopes='', groove='-1'):
        document = ('<Ableton><LiveSet><Tracks><AudioTrack><Name><EffectiveName Value="Audio"/></Name><AutomationEnvelopes></AutomationEnvelopes><DeviceChain><MainSequencer><Sample><ArrangerAutomation><Events>'
                    '<AudioClip><CurrentStart Value="0"/><CurrentEnd Value="4"/><Loop><LoopStart Value="0"/><LoopEnd Value="4"/></Loop><GrooveSettings><GrooveId Value="%s"/></GrooveSettings><Envelopes><Envelopes>%s</Envelopes></Envelopes></AudioClip>'
                    '</Events></ArrangerAutomation></Sample></MainSequencer></DeviceChain></AudioTrack></Tracks><MasterTrack><DeviceChain><Mixer><Tempo><Manual Value="126"/><AutomationTarget Id="8"/></Tempo><TimeSignature><Manual Value="201"/><AutomationTarget Id="10"/></TimeSignature></Mixer></DeviceChain><AutomationEnvelopes/></MasterTrack></LiveSet></Ableton>' % (groove, envelopes))
        self.saved.write_bytes(gzip.compress(document.encode()))

    def setUp(self):
        self.base = proof_tests.NativeTestTests('setUp')
        self.base.setUp()
        for name in ('temporary', 'directory', 'saved', 'journals', 'song', 'reader', 'application', 'live_patch'):
            setattr(self, name, getattr(self.base, name))
        self.audio = self.audio_track()
        self.audio.arrangement_clips.append(self.audio_clip())
        self.song.tracks = [self.audio]
        self.song.view = SimpleNamespaceView(self.audio)
        self.song.loop, self.song.current_song_time = True, 0.
        self.song.back_to_arranger = False
        self.grant_dir = self.directory / 'native-passage-grants'
        self.grant_dir.mkdir(mode=0o700)
        self.native = NativePassage(self.reader, self.grant_dir, self.journals)
        self.save_audio_xml()

    def tearDown(self):
        self.base.tearDown()

    def audio_approval(self, destination=8.):
        snapshot = self.native.observe()
        source = snapshot['tracks'][0]['clips'][0]
        params = {'operationId': 'audio_operation', 'taskId': 'audio_task', 'grantId': 'audio_grant', 'sessionId': snapshot['sessionId'], 'expectedRevision': snapshot['observedRevision'], 'trackId': snapshot['tracks'][0]['id'], 'sourceClipId': source['id'], 'destinationBeat': destination}
        grant = {'version': 1, 'grantId': 'audio_grant', 'taskId': 'audio_task', 'connectionId': self.reader.connection_id, 'sessionId': params['sessionId'], 'savedPath': str(self.saved), 'baselineSha256': saved_file_hash(self.saved), 'sourceRevision': params['expectedRevision'], 'expiresAt': time.time() + 600, 'sourceRange': {'start': 0., 'end': 4., 'unit': 'beats'}, 'destinationRange': {'start': destination, 'end': destination + 4., 'unit': 'beats'}, 'operations': [{'operationId': 'audio_operation', 'trackId': params['trackId'], 'sourceClipId': params['sourceClipId'], 'destinationBeat': destination, 'sourceFingerprint': source['nativeFingerprint']}]}
        path = self.grant_dir / 'audio_grant.json'
        path.write_text(json.dumps(grant))
        path.chmod(0o600)
        return params

    def two_track_grant(self, destinations=(8., 12.), track_indexes=(0, 0), expected_revision=None, prefix='scoped'):
        snapshot = self.native.observe()
        operations = []
        for i, (destination, track_index) in enumerate(zip(destinations, track_indexes)):
            source = snapshot['tracks'][track_index]['clips'][0]
            operations.append({'operationId': '%s_op_%d' % (prefix, i), 'trackId': snapshot['tracks'][track_index]['id'], 'sourceClipId': source['id'], 'destinationBeat': destination, 'sourceFingerprint': source['nativeFingerprint']})
        grant = {'version': 1, 'grantId': prefix + '_grant', 'taskId': prefix + '_task', 'connectionId': self.reader.connection_id, 'sessionId': snapshot['sessionId'], 'savedPath': str(self.saved), 'baselineSha256': saved_file_hash(self.saved), 'sourceRevision': expected_revision or snapshot['observedRevision'], 'expiresAt': time.time() + 600, 'sourceRange': {'start': 0., 'end': 4., 'unit': 'beats'}, 'destinationRange': {'start': 8., 'end': 16., 'unit': 'beats'}, 'operations': operations}
        path = self.grant_dir / (prefix + '_grant.json')
        path.write_text(json.dumps(grant))
        path.chmod(0o600)
        return snapshot, [{'operationId': op['operationId'], 'taskId': prefix + '_task', 'grantId': prefix + '_grant', 'sessionId': snapshot['sessionId'], 'expectedRevision': snapshot['observedRevision'], 'trackId': op['trackId'], 'sourceClipId': op['sourceClipId'], 'destinationBeat': op['destinationBeat']} for op in operations]

    def test_scoped_observation_matches_a_full_observation_and_chains_revisions(self):
        snapshot, params = self.two_track_grant()
        first = self.native.handle('native_passage_apply', params[0])
        self.assertEqual(first['status'], 'applied')
        self.assertEqual(first['observationScope']['before']['scope'], 'track')
        self.assertEqual(first['observationScope']['after']['scope'], 'track')
        # The merged picture is exactly what a complete observation produces.
        full = self.native.observe()
        self.assertEqual(full['observedRevision'], first['observedRevision'])
        self.assertEqual(full['nativeProtection']['fingerprint'], self.native._current['snapshot']['nativeProtection']['fingerprint'])
        # The next operation continues from the previous result's revision without a full read.
        params[1]['expectedRevision'] = first['observedRevision']
        second = self.native.handle('native_passage_apply', params[1])
        self.assertEqual(second['status'], 'applied')
        self.assertEqual(second['observationScope']['before']['scope'], 'track')
        self.assertEqual(second['observationScope']['after']['operationsSinceFullObservation'], 1)
        self.assertEqual(self.native.observe()['observedRevision'], second['observedRevision'])
        restored = self.native.handle('native_passage_restore', {'operationId': 'scoped_op_1', 'sessionId': params[1]['sessionId']})
        self.assertEqual(restored['status'], 'restored')
        self.assertEqual(restored['observationScope']['restore']['scope'], 'track')
        self.assertEqual(self.native.observe()['observedRevision'], restored['observedRevision'])

    def test_scoped_observation_detects_changes_on_the_touched_track_and_falls_back_on_others(self):
        from types import SimpleNamespace
        import TRAX_Companion_v1.native_passage as module
        snapshot, params = self.two_track_grant()
        first = self.native.handle('native_passage_apply', params[0])
        # A human change on the track being written is seen by the scoped read itself.
        self.audio.mixer_device = SimpleNamespace(volume=SimpleNamespace(value=0.3, automation_state=0, is_enabled=True), panning=SimpleNamespace(value=0., automation_state=0, is_enabled=True), sends=[])
        params[1]['expectedRevision'] = first['observedRevision']
        self.assert_refused('STALE_REVISION', lambda: self.native.handle('native_passage_apply', params[1]))
        self.assertEqual(self.audio.duplicates, 1)
        # Full checkpoints bound how long a change elsewhere can stay unseen.
        del self.audio.mixer_device
        self.assertEqual(self.native.handle('native_passage_restore', {'operationId': 'scoped_op_0', 'sessionId': params[0]['sessionId']})['status'], 'restored')
        snapshot, params = self.two_track_grant(prefix='tempo')
        self.native.handle('native_passage_apply', params[0])
        self.song.tempo = 127.5  # a session-level change the scoped read re-reads every time
        params[1]['expectedRevision'] = self.native._current['snapshot']['observedRevision']
        self.assert_refused('STALE_REVISION', lambda: self.native.handle('native_passage_apply', params[1]))
        self.song.tempo = 126.
        self.assertEqual(self.native.handle('native_passage_restore', {'operationId': 'tempo_op_0', 'sessionId': params[0]['sessionId']})['status'], 'restored')
        original = module.FULL_OBSERVATION_EVERY_OPERATIONS
        module.FULL_OBSERVATION_EVERY_OPERATIONS = 1
        try:
            snapshot, params = self.two_track_grant(prefix='checkpoint')
            result = self.native.handle('native_passage_apply', params[0])
            self.assertEqual(result['observationScope']['before']['scope'], 'track')
            self.assertEqual(result['observationScope']['after']['scope'], 'full')
        finally:
            module.FULL_OBSERVATION_EVERY_OPERATIONS = original

    def test_duplicate_comparison_is_exact_except_for_audio_timing(self):
        original = self.audio.duplicate_clip_to_arrangement
        def gain_off(src, destination):
            clip = original(src, destination)
            clip.gain = 0.4 + 1e-7
            return clip
        self.audio.duplicate_clip_to_arrangement = gain_off
        params = self.audio_approval()
        result = self.native.handle('native_passage_apply', params)
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['error']['code'], 'READBACK_MISMATCH')

    def test_audio_clip_is_observed_with_sample_identity_and_no_raw_path(self):
        snapshot = self.native.observe()
        clip = snapshot['tracks'][0]['clips'][0]
        self.assertTrue(snapshot['audioEditing'])
        self.assertEqual(clip['unsupportedSemantics'], [])
        readback = clip['nativeReadback']
        self.assertFalse(readback['is_midi_clip'])
        self.assertEqual(readback['notes'], [])
        self.assertEqual(readback['sample']['name'], 'kick loop.wav')
        self.assertEqual(readback['audio']['warp_markers'][1], {'beat_time': 4., 'sample_time': 88200.})
        self.assertNotIn('/private/samples', json.dumps(snapshot))

    def test_audio_duplicate_readback_restore_round_trip(self):
        params = self.audio_approval()
        result = self.native.handle('native_passage_apply', params)
        self.assertEqual(result['status'], 'applied')
        self.assertEqual(result['readback']['start_time'], 8.)
        self.assertEqual(result['readback']['sample'], result['sourceReadback']['sample'])
        self.assertEqual(len(self.audio.arrangement_clips), 2)
        self.assertEqual(self.native.handle('native_passage_status', {'operationId': 'audio_operation'})['status'], 'applied')
        restored = self.native.handle('native_passage_restore', {'operationId': 'audio_operation', 'sessionId': params['sessionId']})
        self.assertEqual(restored['status'], 'restored')
        self.assertEqual(len(self.audio.arrangement_clips), 1)

    def fractional_audio_approval(self, start, end, destination, padding=0.):
        """Recorded Live bounds in an exact or wider approved destination."""
        import xml.etree.ElementTree as ET
        source = self.audio_clip(start, end - start)
        source.end_time = end
        self.audio.arrangement_clips = [source]
        document = ET.fromstring(gzip.decompress(self.saved.read_bytes()))
        clip = document.find('.//AudioClip')
        clip.find('CurrentStart').set('Value', str(start))
        clip.find('CurrentEnd').set('Value', str(end))
        clip.find('Loop/LoopEnd').set('Value', str(end - start))
        self.saved.write_bytes(gzip.compress(ET.tostring(document)))
        params = self.audio_approval(destination)
        path = self.grant_dir / 'audio_grant.json'
        grant = json.loads(path.read_text())
        grant['sourceRange'] = {'start': start, 'end': end, 'unit': 'beats'}
        grant['destinationRange'] = {'start': destination, 'end': destination + (end - start) + padding, 'unit': 'beats'}
        path.write_text(json.dumps(grant))
        return params

    def test_fractional_audio_bounds_crossing_binades_apply_once_and_restore(self):
        # Recorded Andromeda op 204: (422 + 90.9626...) - 90 is one ulp too high.
        # Earlier passes and the separately recorded snare exercise both failure cases.
        cases = [(90., 90.96261212745588, destination, 0.) for destination in (358., 390., 422., 958.)]
        cases.append((232., 259.99997580544454, 336., 0.))
        # A wider grant reproduces the recorded post-write READBACK_MISMATCH,
        # while exact grants catch the same arithmetic error before mutation.
        cases.append((90., 90.96261212745588, 422., 1.))
        for index, (start, end, destination, padding) in enumerate(cases):
            with self.subTest(start=start, end=end, destination=destination, padding=padding):
                if index:
                    self.tearDown()
                    self.setUp()
                params = self.fractional_audio_approval(start, end, destination, padding)
                baseline = self.native.observe()['observedRevision']
                result = self.native.handle('native_passage_apply', params)
                self.assertEqual(result['status'], 'applied')
                self.assertTrue(result['readbackMatched'])
                self.assertEqual(result['readback']['end_time'], destination + (end - start))
                self.assertEqual(self.native.handle('native_passage_apply', params)['status'], 'applied')
                self.assertEqual(self.audio.duplicates, 1)
                restored = self.native.handle('native_passage_restore', {'operationId': params['operationId'], 'sessionId': params['sessionId']})
                self.assertEqual(restored['status'], 'restored')
                self.assertEqual(self.native.observe()['observedRevision'], baseline)

    def test_end_roundoff_does_not_relax_start_or_accept_a_changed_length(self):
        cases = [('end_time', 5e-10, 'applied'), ('end_time', 1e-6, 'partial'), ('start_time', 5e-10, 'partial')]
        for index, (field, offset, expected) in enumerate(cases):
            with self.subTest(field=field, offset=offset):
                if index:
                    self.tearDown()
                    self.setUp()
                original = self.audio.duplicate_clip_to_arrangement
                def shifted(source, destination):
                    clip = original(source, destination)
                    setattr(clip, field, getattr(clip, field) + offset)
                    return clip
                self.audio.duplicate_clip_to_arrangement = shifted
                params = self.fractional_audio_approval(90., 90.96261212745588, 422.)
                result = self.native.handle('native_passage_apply', params)
                self.assertEqual(result['status'], expected)
                if expected == 'partial':
                    self.assertEqual(result['error']['code'], 'READBACK_MISMATCH')
                self.assertEqual(self.native.handle('native_passage_restore', {'operationId': params['operationId'], 'sessionId': params['sessionId']})['status'], 'restored')

    def test_fractional_clip_exceeding_grant_is_refused_before_mutation(self):
        params = self.fractional_audio_approval(90., 90.96261212745588, 422.)
        path = self.grant_dir / 'audio_grant.json'
        grant = json.loads(path.read_text())
        grant['destinationRange']['end'] -= 1e-6
        path.write_text(json.dumps(grant))
        self.assert_refused('OUTSIDE_GRANT', lambda: self.native.handle('native_passage_apply', params))
        self.assertEqual(self.audio.duplicates, 0)

    def test_audio_clip_edits_after_apply_are_conflicts_not_restorable(self):
        params = self.audio_approval()
        self.native.handle('native_passage_apply', params)
        owned = self.audio.arrangement_clips[1]
        owned.gain = 0.9
        for callback in owned.listeners['gain']:
            callback()
        status = self.native.handle('native_passage_status', {'operationId': 'audio_operation'})
        self.assertEqual(status['status'], 'conflict')
        self.assert_refused('RECOVERY_CONFLICT', lambda: self.native.handle('native_passage_restore', {'operationId': 'audio_operation', 'sessionId': params['sessionId']}))
        self.assertEqual(len(self.audio.arrangement_clips), 2)

    def test_float32_rounding_of_duplicate_audio_timing_is_not_a_mismatch(self):
        # Live 12.4.6 returned loop_end 0.45122443474494567 for a duplicate whose source read
        # 0.4512244897959184 (andromeda-v3-04, operation 29). Within tolerance is the same clip.
        original = self.audio.duplicate_clip_to_arrangement
        def rounded(src, destination):
            clip = original(src, destination)
            clip.loop_end = 4.0 - 5.5e-8
            clip.end_marker = 4.0 - 5.5e-8
            clip.warp_markers[1].beat_time = 4.0 + 4e-8
            return clip
        self.audio.duplicate_clip_to_arrangement = rounded
        params = self.audio_approval()
        result = self.native.handle('native_passage_apply', params)
        self.assertEqual(result['status'], 'applied')
        self.assertTrue(result['readbackMatched'])
        # A difference of a whole sample or more is still a mismatch.
        self.audio.arrangement_clips = self.audio.arrangement_clips[:1]
        def shifted(src, destination):
            clip = original(src, destination)
            clip.loop_end = 4.0 - 0.001
            return clip
        self.audio.duplicate_clip_to_arrangement = shifted
        params = self.audio_approval()
        params.update({'operationId': 'audio_operation_2', 'taskId': 'audio_task_2', 'grantId': 'audio_grant_2'})
        grant = json.loads((self.grant_dir / 'audio_grant.json').read_text())
        grant.update({'grantId': 'audio_grant_2', 'taskId': 'audio_task_2', 'sourceRevision': params['expectedRevision']})
        grant['operations'][0]['operationId'] = 'audio_operation_2'
        (self.grant_dir / 'audio_grant_2.json').write_text(json.dumps(grant))
        (self.grant_dir / 'audio_grant_2.json').chmod(0o600)
        result = self.native.handle('native_passage_apply', params)
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['error']['code'], 'READBACK_MISMATCH')

    def test_spurious_property_notification_without_change_is_not_a_conflict(self):
        params = self.audio_approval()
        self.native.handle('native_passage_apply', params)
        owned = self.audio.arrangement_clips[1]
        # Live re-emits notifications on freshly duplicated clips; the content is unchanged.
        for field in ('warp_markers', 'file_path', 'gain'):
            for callback in owned.listeners[field]:
                callback()
        status = self.native.handle('native_passage_status', {'operationId': 'audio_operation'})
        self.assertEqual(status['status'], 'applied')
        self.assertFalse(status['humanChanged'])
        self.assertEqual(status['spuriousEvents'], ['warp_markers', 'file_path', 'gain'])
        # A real change after the spurious events is still a conflict.
        owned.pitch_coarse = 3
        for callback in owned.listeners['pitch_coarse']:
            callback()
        self.assertEqual(self.native.handle('native_passage_status', {'operationId': 'audio_operation'})['status'], 'conflict')

    def test_audio_clip_without_warp_markers_or_sample_listener_is_unsupported(self):
        clip = self.audio.arrangement_clips[0]
        del clip.warp_markers
        observed = self.native.observe()['tracks'][0]['clips'][0]
        self.assertIsNone(observed['nativeReadback'])
        self.assertIn('audio clip readback', ' '.join(observed['unsupportedSemantics']))
        self.audio.arrangement_clips[0] = self.audio_clip()
        del self.audio.arrangement_clips[0].add_file_path_listener
        observed = self.native.observe()['tracks'][0]['clips'][0]
        self.assertIn('file path edit conflict listener', ' '.join(observed['unsupportedSemantics']))

    def test_audio_clip_on_frozen_or_midi_track_is_unsupported(self):
        self.audio.is_frozen = True
        observed = self.native.observe()['tracks'][0]['clips'][0]
        self.assertIn('Only unfrozen audio tracks', ' '.join(observed['unsupportedSemantics']))

    def test_audio_source_that_changed_after_approval_is_refused(self):
        params = self.audio_approval()
        self.audio.arrangement_clips[0].pitch_coarse = 2
        self.assert_refused('STALE_REVISION', lambda: self.native.handle('native_passage_apply', params))
        self.assertEqual(self.audio.duplicates, 0)

    def test_externally_controlled_values_do_not_make_work_stale_but_stay_reported(self):
        from types import SimpleNamespace
        owner = self
        class Device:
            name = 'Macro Synth'
            class_name = 'InstrumentGroupDevice'
            can_have_chains = False
            _live_ptr = 700
            @property
            def parameters(self):
                return [SimpleNamespace(_live_ptr=701, name='Cutoff', value=owner.modulated, min=0., max=1., automation_state=0, is_enabled=False, state=2),
                        SimpleNamespace(_live_ptr=702, name='Resonance', value=owner.direct, min=0., max=1., automation_state=0, is_enabled=True, state=0),
                        SimpleNamespace(_live_ptr=703, name='Drive', value=owner.automated, min=0., max=1., automation_state=1, is_enabled=True, state=0)]
        self.modulated, self.direct, self.automated = .2, .5, .7
        self.audio.devices = [Device()]
        before = self.native.observe()
        self.assertEqual(before['nativeContextDiagnostics']['externallyControlledParameters'], 2)
        self.modulated, self.automated = .3, .8
        drifted = self.native.observe()
        self.assertEqual(drifted['observedRevision'], before['observedRevision'])
        self.assertEqual(drifted['nativeProtection']['fingerprint'], before['nativeProtection']['fingerprint'])
        fields = sorted(change['field'].rsplit('/', 1)[-1] + ':' + change['parameter']['name'] for change in drifted['nativeContextDiagnostics']['fieldChanges'])
        self.assertEqual(fields, ['value:Cutoff', 'value:Drive'])
        self.direct = .6
        changed = self.native.observe()
        self.assertNotEqual(changed['observedRevision'], drifted['observedRevision'])
        self.assertNotEqual(changed['nativeProtection']['fingerprint'], drifted['nativeProtection']['fingerprint'])
        # Identity and control state of an externally controlled parameter remain protected.
        params = self.audio_approval()
        Device.parameters = property(lambda self: [SimpleNamespace(_live_ptr=701, name='Cutoff', value=owner.modulated, min=0., max=1., automation_state=0, is_enabled=True, state=0)])
        self.assert_refused('STALE_REVISION', lambda: self.native.handle('native_passage_apply', params))

    def test_mixer_values_follow_the_same_rule(self):
        from types import SimpleNamespace
        owner = self
        self.level = .85
        class Mixer:
            @property
            def volume(self):
                return SimpleNamespace(value=owner.level, automation_state=1, is_enabled=True)
            panning = SimpleNamespace(value=0., automation_state=0, is_enabled=True)
            sends = []
        self.audio.mixer_device = Mixer()
        before = self.native.observe()
        self.level = .5
        after = self.native.observe()
        self.assertEqual(after['observedRevision'], before['observedRevision'])
        self.assertEqual(after['tracks'][0]['nativeContext']['mixer']['volume']['valueExcluded'], 'externally_controlled')
        Mixer.panning = SimpleNamespace(value=.3, automation_state=0, is_enabled=True)
        self.assertNotEqual(self.native.observe()['observedRevision'], before['observedRevision'])
