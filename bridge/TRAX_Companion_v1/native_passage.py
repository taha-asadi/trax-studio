"""Scoped production passage duplication on Live's scheduler.

The durable journal is intentionally separate from the disposable native proof.
Native references remain owned by this bridge instance. Restarting the desktop
is supported; restarting Live/the bridge never reconstructs ownership by name.
"""
import hashlib
import json
import gzip
import xml.etree.ElementTree as ET
import math
import os
import re
import stat
import time
from pathlib import Path

from .native_test import NativeTest, digest, fail, no_symlinks, pointer, read_private_json, saved_file_hash, scalar
from .protocol import ProtocolError
from .reader import attr, number, MAX_CLIPS_PER_TRACK

IDENTIFIER = re.compile(r"^[A-Za-z0-9_-]{1,100}$")
HASH = re.compile(r"^[a-f0-9]{64}$")
MAX_NOTES = 8192
# Audio clip semantics read back after native duplication. The sample path itself never leaves
# the readback as text: only its hash and file name are recorded.
AUDIO_CLIP_FIELDS = (("warping", "bool"), ("warp_mode", "number"), ("gain", "number"), ("pitch_coarse", "number"), ("pitch_fine", "number"))
AUDIO_LISTENER_FIELDS = ("file_path", "warping", "warp_mode", "gain", "pitch_coarse", "pitch_fine", "warp_markers")
MAX_WARP_MARKERS = 4096
# Scoped observation: between full observations of the whole set, an operation re-reads only the
# track it touches and merges it into the last complete picture. A full observation runs again
# after this many operations or seconds, on every desktop read, and whenever the track list, the
# session or the saved identity changed. Other tracks' devices are therefore re-checked at those
# checkpoints and at the final verification, never later than this window.
FULL_OBSERVATION_EVERY_OPERATIONS = 16
FULL_OBSERVATION_MAX_AGE_SECONDS = 60.0
# Arrangement end arithmetic is float64, not sample-time marker quantization.
# A fixed bound avoids tolerance growing with distance into the song. Start stays exact.
ARRANGEMENT_END_TOLERANCE = 1e-9
# Timing fields of audio clip readbacks are compared within float32 precision at their magnitude
# (Live re-derives sample-time markers as float32); at most a few ulps, always below one sample.
AUDIO_TIMING_FIELDS = ("start_marker", "end_marker", "loop_start", "loop_end")
EXTRA_CLIP_FIELDS = ("color", "color_index", "signature_numerator", "signature_denominator", "launch_mode", "launch_quantization", "legato", "ram_mode", "bank_select_coarse", "bank_select_fine", "program_change", "velocity_amount")
FIELDS = {
    "native_passage_observe": set(),
    "native_passage_apply": {"taskId", "operationId", "grantId", "sessionId", "expectedRevision", "trackId", "sourceClipId", "destinationBeat"},
    "native_passage_status": {"operationId"},
    "native_passage_restore": {"operationId", "sessionId"},
    "native_passage_audition": {"taskId", "sessionId", "startBeat", "endBeat"},
    "native_passage_source_audition": {"scopeId", "sessionId", "startBeat", "endBeat"},
    "native_passage_stop": {"taskId", "sessionId"},
    "native_passage_playback_status": {"taskId", "sessionId"},
}
TRANSPORT_METHODS = ("native_passage_audition", "native_passage_source_audition")
MAX_AUDITION_BEATS = 256
CURSOR_TOLERANCE_BEATS = 0.01
# A playhead advance beyond one plausible tick (plus tempo slack) or any move backwards is a human relocation.
HUMAN_JUMP_SLACK_BEATS = 4.0
# Live applies stop_playing asynchronously; the cursor decision waits this long for is_playing to read False.
CURSOR_RESTORE_DEADLINE_SECONDS = 2.0
UNAVAILABLE_RESTORE ={"loop": "unavailable", "cursor": "unavailable", "loopBrace": "unavailable", "baselineCursorBeat": None, "baselineLoopEnabled": None}
LIMITATIONS = [
    "Complete MIDI clips are duplicated by Live on their original tracks; no notes, groove, routing or clip semantics are reconstructed.",
    "Standard note fields, clip bounds, loop markers and exposed groove properties are read back. Per-note expression and groove content are preserved opaquely, not measured.",
    "Complete audio clips are duplicated by Live with their sample reference, warp markers, gain and pitch read back; sample content is not analysed.",
    "Clips with envelopes, frozen tracks and parameter automation edits are unsupported.",
    "Parameter values controlled by macros, modulation or automation are excluded from staleness checks; their identity, enabled state and automation state stay protected and their drift is reported.",
    "Between operations of one task the bridge re-reads only the track it writes to and merges it into the last complete observation; the whole set is re-observed at least every 16 operations or 60 seconds, on every desktop read and at final verification.",
    "Targeted recovery requires this same Live connection, saved identity, retained object reference, unchanged readback and no observed note/property edit event.",
    "Desktop restart recovery is supported while the bridge remains loaded. Bridge/Live restart and unobservable native edits require manual reconciliation.",
    "Live transport audition is not native audio capture, evidence of listening or producer acceptance.",
    "Source preview plays an unedited arrangement range through Live's transport before any Apply; it edits nothing and proves nothing about a task.",
    "Transport restoration (loop flag, cursor) was verified on Live 12.4.6 in a packaged run; human-takeover detection is tested against fakes only.",
]


def finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def validate_params(method, params):
    if method not in FIELDS or not isinstance(params, dict) or set(params) != FIELDS[method]:
        fail("INVALID_REQUEST", "Native passage parameters are invalid.")
    for key, value in params.items():
        if key in ("destinationBeat", "startBeat", "endBeat"):
            if not finite(value) or not 0 <= value <= 1000000:
                fail("INVALID_REQUEST", "Native passage beat is invalid.")
        elif not isinstance(value, str) or not IDENTIFIER.fullmatch(value):
            fail("INVALID_REQUEST", "Native passage identity is invalid.")
    if "expectedRevision" in params and not HASH.fullmatch(params["expectedRevision"]):
        fail("INVALID_REQUEST", "Native passage revision is invalid.")
    if method in TRANSPORT_METHODS and not 0 < params["endBeat"] - params["startBeat"] <= MAX_AUDITION_BEATS:
        fail("INVALID_REQUEST", "Audition must span more than zero and at most 256 beats.")


class NativePassage(NativeTest):
    def __init__(self, reader, grant_dir, journal_dir):
        super().__init__(reader, Path(grant_dir) / "unused-proof-grant.json", journal_dir)
        self.grant_dir = Path(grant_dir)
        self._audition = None
        self._last_audition = None
        self._restoring = None
        self._task_scopes = {}
        self._saved_cache = None
        self._context_frame = None
        self._attempted = set()
        self._current = None

    def _journal_path(self, operation_id):
        if not isinstance(operation_id, str) or not IDENTIFIER.fullmatch(operation_id):
            fail("INVALID_REQUEST", "Native passage operation identity is invalid.")
        return self.journal_dir / (operation_id + ".json")

    def _load(self, operation_id):
        path = self._journal_path(operation_id)
        no_symlinks(path)
        if not path.exists():
            return None
        record = read_private_json(path, 8388608)
        if record.get("operationId") != operation_id or type(record.get("version")) is not int or record["version"] != 1:
            fail("INVALID_JOURNAL", "Production passage receipt identity is invalid.")
        return record

    def _context(self, session_id, record=None, stopped=True):
        song = self.reader.song()
        if session_id != self.reader._session_id:
            fail("STALE_SESSION", "The active Live session changed. Reconcile the original task.")
        if record and (record["connectionId"] != self.reader.connection_id or record["sessionId"] != session_id or record["savedPath"] != self.reader.saved_path(song)):
            fail("OWNERSHIP_LOST", "This operation belongs to a different Live connection or saved set.")
        if attr(song, "record_mode", None) is not False or attr(song, "session_record", None) is not False:
            fail("TRANSPORT_ACTIVE", "Stop all recording before a native passage operation.")
        if stopped and attr(song, "is_playing", None) is not False:
            fail("TRANSPORT_ACTIVE", "Stop Live playback before applying or restoring a passage.")
        if self.reader.saved_path(song) is None:
            fail("UNSAVED_SET", "Save the authorized working copy before native passage operations.")
        return song

    def _grant(self, params):
        try:
            no_symlinks(self.grant_dir)
            info = self.grant_dir.stat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
                fail("INVALID_GRANT", "Passage authorization directory must be owned and private.")
            grant = read_private_json(self.grant_dir / (params["grantId"] + ".json"), 131072)
            expected = {"version", "grantId", "taskId", "connectionId", "sessionId", "savedPath", "baselineSha256", "sourceRevision", "operations", "expiresAt", "sourceRange", "destinationRange"}
            if set(grant) != expected or type(grant["version"]) is not int or grant["version"] != 1:
                fail("INVALID_GRANT", "Passage authorization fields are invalid.")
            for name in ("grantId", "taskId", "sessionId"):
                if grant.get(name) != params.get(name):
                    fail("INVALID_GRANT", "Passage authorization belongs to another task.")
            if grant["connectionId"] != self.reader.connection_id or grant["savedPath"] != self.reader.saved_path(self.reader.song()):
                fail("INVALID_GRANT", "Passage authorization belongs to another Live connection or saved set.")
            if not finite(grant["expiresAt"]) or not time.time() < grant["expiresAt"] <= time.time() + 86401:
                fail("GRANT_EXPIRED", "This passage authorization expired. Preview and approve a fresh task.")
            if not isinstance(grant["baselineSha256"], str) or not HASH.fullmatch(grant["baselineSha256"]) or saved_file_hash(grant["savedPath"]) != grant["baselineSha256"]:
                fail("BASELINE_CHANGED", "The saved working copy changed after approval.")
            if not isinstance(grant["sourceRevision"], str) or not HASH.fullmatch(grant["sourceRevision"]):
                fail("INVALID_GRANT", "The approved observation revision is invalid.")
            for range_name in ("sourceRange", "destinationRange"):
                value = grant[range_name]
                if not isinstance(value, dict) or set(value) != {"start", "end", "unit"} or value["unit"] != "beats" or not finite(value["start"]) or not finite(value["end"]) or not 0 <= value["start"] < value["end"] <= 1000000 or value["end"] - value["start"] > 256:
                    fail("INVALID_GRANT", "Approved passage ranges must be bounded quarter-note beats.")
            operations = grant["operations"]
            if not isinstance(operations, list) or not 1 <= len(operations) <= 256:
                fail("INVALID_GRANT", "Passage operation scope is invalid.")
            seen = set()
            for operation in operations:
                if not isinstance(operation, dict) or set(operation) != {"operationId", "trackId", "sourceClipId", "destinationBeat", "sourceFingerprint"}:
                    fail("INVALID_GRANT", "Passage operation fields are invalid.")
                if any(not isinstance(operation[name], str) or not IDENTIFIER.fullmatch(operation[name]) for name in ("operationId", "trackId", "sourceClipId")) or not finite(operation["destinationBeat"]) or not 0 <= operation["destinationBeat"] <= 1000000 or not isinstance(operation["sourceFingerprint"], str) or not HASH.fullmatch(operation["sourceFingerprint"]):
                    fail("INVALID_GRANT", "Passage operation identity is invalid.")
                if operation["operationId"] in seen:
                    fail("INVALID_GRANT", "Passage operation identities must be unique.")
                seen.add(operation["operationId"])
            operation = next((operation for operation in operations if operation["operationId"] == params["operationId"]), None)
            if operation is None or any(operation[name] != params[name] for name in ("trackId", "sourceClipId", "destinationBeat")):
                fail("OUTSIDE_GRANT", "This operation is outside the explicitly approved passage.")
            return grant, operation
        except ProtocolError:
            raise
        except (OSError, ValueError, TypeError):
            fail("INVALID_GRANT", "A fresh private passage authorization could not be verified.")

    def _readback(self, clip, groove_context=None):
        if attr(clip, "is_midi_clip", None) is False:
            return self._audio_readback(clip, groove_context)
        return self._midi_readback(clip, groove_context)

    def _audio_readback(self, clip, groove_context=None):
        """Bounded audio clip readback: bounds, markers, sample identity, warp, gain and pitch."""
        result = {"clipId": self.reader.identifier(clip, "clip"), "nativePointer": pointer(clip), "name": scalar(clip, "name", "string"), "notes": []}
        if result["nativePointer"].startswith("python-object"):
            fail("NATIVE_READ_UNAVAILABLE", "Native clip pointer is unavailable.")
        for field in ("start_time", "end_time", "start_marker", "end_marker", "loop_start", "loop_end"):
            result[field] = scalar(clip, field, "number")
        for field in ("looping", "muted", "is_midi_clip", "is_arrangement_clip", "has_envelopes", "has_groove"):
            result[field] = scalar(clip, field, "bool")
        if result["is_midi_clip"]:
            fail("NATIVE_READ_UNAVAILABLE", "Audio readback was requested for a MIDI clip.")
        path = attr(clip, "file_path", None)
        if not isinstance(path, str) or not path:
            fail("NATIVE_READ_UNAVAILABLE", "The audio clip sample reference is unavailable.")
        result["sample"] = {"sha256": hashlib.sha256(path.encode("utf-8")).hexdigest(), "name": os.path.basename(path)[:256]}
        audio = {}
        for field, kind in AUDIO_CLIP_FIELDS:
            audio[field] = scalar(clip, field, kind)
        length = attr(clip, "sample_length", None)
        audio["sample_length"] = length if finite(length) else None
        markers = attr(clip, "warp_markers", None)
        if markers is None:
            fail("NATIVE_READ_UNAVAILABLE", "Audio warp markers are unavailable.")
        markers = list(markers)
        if len(markers) > MAX_WARP_MARKERS:
            fail("READ_LIMIT", "Audio clip exceeds the bounded warp marker read.")
        audio["warp_markers"] = [{"beat_time": scalar(marker, "beat_time", "number"), "sample_time": scalar(marker, "sample_time", "number")} for marker in markers]
        result["audio"] = audio
        result["observedExtras"] = {}
        for field in EXTRA_CLIP_FIELDS:
            value = attr(clip, field, None)
            if isinstance(value, bool) or finite(value):
                result["observedExtras"][field] = value
        result["grooveContext"] = groove_context if groove_context is not None else self._groove_context(self.reader.song())
        result["grooveAssociation"], result["grooveAssociationValid"] = self._groove_association(clip, result["grooveContext"])
        return result

    def _midi_readback(self, clip, groove_context=None):
        read = attr(clip, "get_all_notes_extended", None)
        if not callable(read):
            fail("NATIVE_READ_UNAVAILABLE", "Extended native MIDI readback is unavailable.")
        native_notes = read()
        if len(native_notes) > MAX_NOTES:
            fail("READ_LIMIT", "MIDI clip exceeds the bounded native note read.")
        notes = []
        for note in native_notes:
            note_id = attr(note, "note_id", None)
            if not isinstance(note_id, int) or isinstance(note_id, bool) or note_id < 0:
                fail("NATIVE_READ_UNAVAILABLE", "Native note identity is unavailable.")
            value = {"noteId": str(note_id)}
            for field in ("pitch", "start_time", "duration", "velocity", "probability", "velocity_deviation", "release_velocity"):
                value[field] = scalar(note, field, "number")
            value["mute"] = scalar(note, "mute", "bool")
            notes.append(value)
        if len({note["noteId"] for note in notes}) != len(notes):
            fail("NATIVE_READ_UNAVAILABLE", "Native note identities are not unique.")
        notes.sort(key=lambda value: (value["start_time"], value["pitch"], value["noteId"]))
        result = {"clipId": self.reader.identifier(clip, "clip"), "nativePointer": pointer(clip), "name": scalar(clip, "name", "string"), "notes": notes}
        if result["nativePointer"].startswith("python-object"):
            fail("NATIVE_READ_UNAVAILABLE", "Native clip pointer is unavailable.")
        for field in ("start_time", "end_time", "start_marker", "end_marker", "loop_start", "loop_end"):
            result[field] = scalar(clip, field, "number")
        for field in ("looping", "muted", "is_midi_clip", "is_arrangement_clip", "has_envelopes", "has_groove"):
            result[field] = scalar(clip, field, "bool")
        result["observedExtras"] = {}
        for field in EXTRA_CLIP_FIELDS:
            value = attr(clip, field, None)
            if isinstance(value, bool) or finite(value):
                result["observedExtras"][field] = value
        result["grooveContext"] = groove_context if groove_context is not None else self._groove_context(self.reader.song())
        result["grooveAssociation"], result["grooveAssociationValid"] = self._groove_association(clip, result["grooveContext"])
        return result

    @staticmethod
    def _externally_controlled(parameter):
        """A value set by a macro, modulation or automation is not producer state to protect."""
        return parameter.get("isEnabled") is False or (parameter.get("automationState") or 0) != 0

    def _protection_view(self, context):
        """The context as protected: structure, identity, enabled/automation state and every
        directly set value. Externally controlled values are replaced by a marker so runtime
        modulation cannot make an unrelated task stale; their drift is still reported."""
        excluded = [0]
        def visit(value):
            if isinstance(value, dict):
                if "value" in value and ("isEnabled" in value or "automationState" in value) and self._externally_controlled(value):
                    excluded[0] += 1
                    return {**{key: visit(child) for key, child in value.items() if key != "value"}, "valueExcluded": "externally_controlled"}
                return {key: visit(child) for key, child in value.items()}
            if isinstance(value, list):
                return [visit(child) for child in value]
            return value
        view = visit(context)
        return view, excluded[0]

    def _track_context(self, track, master=False):
        """Expose measured protection context, never infer sidechains from names.

        Live's actual master object has no mute control. This explicit host role
        is the only exemption; missing mute on regular/return tracks still fails.
        """
        def read(obj, name, kind):
            try:
                return scalar(obj, name, kind)
            except ProtocolError:
                fail("NATIVE_READ_UNAVAILABLE", "Required native protection field '" + name + "' (" + kind + ") is unavailable.")
        data = {"pointer": pointer(track), "name": read(track, "name", "string"), "mute": None if master else read(track, "mute", "bool"), "muteCoverage": "not_applicable_master_track" if master else "observed"}
        for field in ("solo", "arm", "is_frozen", "is_foldable"):
            value = attr(track, field, None)
            data[field] = value if isinstance(value, bool) else None
        for field in ("input_routing_type", "input_routing_channel", "output_routing_type", "output_routing_channel"):
            value = attr(track, field, None)
            data[field] = {"displayName": attr(value, "display_name", None), "identifier": str(attr(value, "identifier", "unavailable"))} if value is not None else None
        budget = [0, 0]
        def read_identity(obj, path):
            native = attr(obj, "_live_ptr", None)
            if isinstance(native, int) and not isinstance(native, bool) and native > 0:
                return {"id": "native:" + str(native), "identityBasis": "native_pointer"}
            # Context observations are not object ownership. Python wrappers can
            # be recreated for the same chain/parameter on every read. Preserve
            # ordered structure and values under their parent path instead.
            return {"id": "path:" + path, "identityBasis": "structural_read_only"}
        def devices(owner, depth=0, parent_path="track"):

            native = attr(owner, "devices", None)
            if native is None or depth > 8:
                fail("NATIVE_READ_UNAVAILABLE", "Device chain context cannot be completely observed.")
            results = []
            for device_index, device in enumerate(native):
                device_path = parent_path + "/device/" + str(device_index)
                budget[0] += 1
                if budget[0] > 256:
                    fail("READ_LIMIT", "Device chain context exceeds the protection bound.")
                value = {**read_identity(device, device_path), "name": read(device, "name", "string"), "className": attr(device, "class_name", "unknown"), "parameters": []}
                parameters = attr(device, "parameters", None)
                if parameters is None:
                    fail("NATIVE_READ_UNAVAILABLE", "Device parameter context is unavailable.")
                for parameter_index, parameter in enumerate(parameters):
                    budget[1] += 1
                    if budget[1] > 8192:
                        fail("READ_LIMIT", "Device parameter context exceeds the protection bound.")
                    parameter_value = {**read_identity(parameter, device_path + "/parameter/" + str(parameter_index)), "name": read(parameter, "name", "string"), "value": read(parameter, "value", "number"), "min": read(parameter, "min", "number"), "max": read(parameter, "max", "number"), "automationState": int(attr(parameter, "automation_state", 0))}
                    for native_field, output_field in (("is_enabled", "isEnabled"), ("is_quantized", "isQuantized")):
                        observed = attr(parameter, native_field, None)
                        parameter_value[output_field] = observed if isinstance(observed, bool) else None
                    state = attr(parameter, "state", None)
                    parameter_value["state"] = int(state) if finite(state) else None
                    value["parameters"].append(parameter_value)
                if attr(device, "can_have_chains", False):
                    chains = attr(device, "chains", None)
                    if chains is None:
                        fail("NATIVE_READ_UNAVAILABLE", "Nested device chains are unavailable.")
                    value["chains"] = []
                    for chain_index, chain in enumerate(chains):
                        chain_path = device_path + "/chain/" + str(chain_index)
                        value["chains"].append({**read_identity(chain, chain_path), "name": str(attr(chain, "name", ""))[:256], "devices": devices(chain, depth + 1, chain_path)})
                results.append(value)
            return results
        data["devices"] = devices(track, parent_path="track/" + pointer(track))
        mixer = attr(track, "mixer_device", None)
        data["mixer"] = {}
        def mixer_parameter(parameter):
            value = {"value": read(parameter, "value", "number"), "automationState": int(attr(parameter, "automation_state", 0))}
            enabled = attr(parameter, "is_enabled", None)
            value["isEnabled"] = enabled if isinstance(enabled, bool) else None
            return value
        if mixer is not None:
            for field in ("volume", "panning"):
                parameter = attr(mixer, field, None)
                data["mixer"][field] = mixer_parameter(parameter) if parameter is not None else None
            data["mixer"]["sends"] = [mixer_parameter(parameter) for parameter in attr(mixer, "sends", [])]
        return data

    def _saved_semantics(self):
        """Read-only qualification evidence. Never modifies or opens a source set.

        Position/name matching is only for conservative eligibility, never object
        ownership or deletion. Native reference identity controls every mutation.
        """
        path = self.reader.saved_path(self.reader.song())
        if path is None:
            return {"error": "The active session has no saved identity.", "tracks": []}
        try:
            saved = no_symlinks(path)
            info = saved.stat()
            identity = (path, info.st_ino, info.st_size, info.st_mtime_ns)
            if self._saved_cache and self._saved_cache[0] == identity:
                return self._saved_cache[1]
            if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 67108864:
                raise ValueError("Saved set file exceeds the read bound.")
            with gzip.open(saved, "rb") as handle:
                data = handle.read(134217729)
            if len(data) > 134217728 or b"<!DOCTYPE" in data.upper() or b"<!ENTITY" in data.upper():
                raise ValueError("Saved XML exceeds the safe parse boundary.")
            root = ET.fromstring(data)
            tracks = []
            def field(node, path, default=None):
                child = node.find(path)
                return child.get("Value", default) if child is not None else default
            def number(node, path):
                value = float(field(node, path))
                if not math.isfinite(value):
                    raise ValueError("Non-finite saved musical value")
                return value
            for track in root.findall("./LiveSet/Tracks/*"):
                if track.tag == "ReturnTrack":
                    continue
                entry = {"name": field(track, "Name/EffectiveName", ""), "clips": [], "audioClips": [], "arrangementAutomation": bool(track.findall("./AutomationEnvelopes//AutomationEnvelope"))}
                for clip in track.findall("./DeviceChain/MainSequencer/Sample/ArrangerAutomation/Events/AudioClip"):
                    envelopes = clip.find("./Envelopes/Envelopes")
                    entry["audioClips"].append({"start_time": number(clip, "CurrentStart"), "end_time": number(clip, "CurrentEnd"), "loop_start": number(clip, "Loop/LoopStart"), "loop_end": number(clip, "Loop/LoopEnd"),
                        "envelopesAbsentInSavedSource": envelopes is not None and len(envelopes) == 0,
                        "grooveAbsentInSavedSource": field(clip, "GrooveSettings/GrooveId") == "-1"})
                for clip in track.findall("./DeviceChain/MainSequencer/ClipTimeable/ArrangerAutomation/Events/MidiClip"):
                    notes = []
                    for keys in clip.findall("./Notes/KeyTracks/KeyTrack"):
                        pitch = number(keys, "MidiKey")
                        for note in keys.findall("./Notes/MidiNoteEvent"):
                            notes.append({"pitch": pitch, "start_time": float(note.get("Time")), "duration": float(note.get("Duration")), "velocity": float(note.get("Velocity")), "mute": note.get("IsEnabled") == "false", "probability": float(note.get("Probability", "1")), "velocity_deviation": float(note.get("VelocityDeviation", "0")), "release_velocity": float(note.get("OffVelocity", "64"))})
                    notes.sort(key=lambda value: (value["start_time"], value["pitch"], json.dumps(value, sort_keys=True)))
                    events = clip.find("./Notes/PerNoteEventStore/EventLists")
                    envelopes = clip.find("./Envelopes/Envelopes")
                    entry["clips"].append({"start_time": number(clip, "CurrentStart"), "end_time": number(clip, "CurrentEnd"), "loop_start": number(clip, "Loop/LoopStart"), "loop_end": number(clip, "Loop/LoopEnd"), "notes": notes,
                        "expressionAbsentInSavedSource": events is not None and len(events) == 0,
                        "envelopesAbsentInSavedSource": envelopes is not None and len(envelopes) == 0,
                        "grooveAbsentInSavedSource": field(clip, "GrooveSettings/GrooveId") == "-1",
                        "programChangesAbsentInSavedSource": all(field(clip, name, "-1") == "-1" for name in ("BankSelectCoarse", "BankSelectFine", "ProgramChange"))})
                tracks.append(entry)
            master = root.find("./LiveSet/MasterTrack")
            if master is None:
                master = root.find("./LiveSet/MainTrack")
            timing = {"verified": False, "tempoChanges": True, "meterChanges": True, "reason": "Saved master tempo and meter context is unavailable."}
            if master is not None:
                tempo = master.find("./DeviceChain/Mixer/Tempo")
                meter = master.find("./DeviceChain/Mixer/TimeSignature")
                if tempo is not None and meter is not None and tempo.find("AutomationTarget") is not None and meter.find("AutomationTarget") is not None:
                    tempo_value = number(tempo, "Manual")
                    meter_code = number(meter, "Manual")
                    def timing_events(parameter):
                        target = parameter.find("AutomationTarget").get("Id")
                        events = []
                        for envelope in master.findall("./AutomationEnvelopes//AutomationEnvelope"):
                            if field(envelope, "EnvelopeTarget/PointeeId") == target:
                                for event in envelope.findall("./Automation/Events/*"):
                                    value, beat = float(event.get("Value")), float(event.get("Time"))
                                    if not math.isfinite(value) or not math.isfinite(beat):
                                        raise ValueError("Invalid saved timing event")
                                    events.append({"value": value, "beat": beat})
                        return events
                    tempo_events, meter_events = timing_events(tempo), timing_events(meter)
                    # 201 is the observed 4/4 code in this supported saved format.
                    # Unknown encodings are blocked, never guessed as a meter.
                    tempo_changes = any(event["value"] != tempo_value or event["beat"] >= 0 for event in tempo_events)
                    meter_changes = any(event["value"] != meter_code or event["beat"] >= 0 for event in meter_events)
                    verified = 20 <= tempo_value <= 999 and meter_code == 201 and not tempo_changes and not meter_changes
                    timing = {"verified": verified, "tempo": tempo_value, "savedMeterCode": meter_code, "tempoChanges": tempo_changes, "meterChanges": meter_changes, "reason": "Saved constant tempo and observed 4/4 encoding qualified." if verified else "Saved tempo or meter automation, or unsupported meter encoding, is outside this increment."}
            result = {"savedSha256": saved_file_hash(path), "tracks": tracks, "timing": timing, "coverage": "saved XML eligibility plus matching live standard notes; unsaved opaque expression is not independently read"}
            after = saved.stat()
            if identity != (path, after.st_ino, after.st_size, after.st_mtime_ns):
                raise ValueError("Saved file changed during inspection")
            self._saved_cache = (identity, result)
            return result
        except (OSError, ValueError, ET.ParseError, TypeError, ProtocolError):
            return {"error": "Saved source semantics could not be qualified safely.", "tracks": []}

    def _saved_clip_support(self, track_index, track, readback, saved):
        if readback is None:
            return None, []
        if saved.get("error") or track_index >= len(saved["tracks"]):
            return None, [saved.get("error", "The saved track context is incomplete.")]
        entry = saved["tracks"][track_index]
        if entry["name"] != attr(track, "name", None):
            return None, ["Saved and live track contexts differ; save the authorized copy and refresh."]
        if readback.get("is_midi_clip") is False:
            candidates = [clip for clip in entry.get("audioClips", []) if all(clip[name] == readback[name] for name in ("start_time", "end_time", "loop_start", "loop_end"))]
            if len(candidates) != 1:
                return None, ["This live audio clip has no unique matching saved baseline. Save the authorized copy and refresh."]
            evidence = {key: value for key, value in candidates[0].items() if key.endswith("InSavedSource")}
            reasons = []
            if not evidence["envelopesAbsentInSavedSource"]:
                reasons.append("Saved source contains clip envelopes or absence is unverified.")
            if not evidence["grooveAbsentInSavedSource"]:
                reasons.append("Saved source has a groove association; this increment requires a source without groove.")
            if entry["arrangementAutomation"]:
                reasons.append("The selected saved track contains arrangement automation; complete context is unsupported.")
            evidence["savedSha256"] = saved.get("savedSha256")
            return evidence, reasons
        actual_notes = [{key: value for key, value in note.items() if key != "noteId"} for note in readback["notes"]]
        actual_notes.sort(key=lambda value: (value["start_time"], value["pitch"], json.dumps(value, sort_keys=True)))
        candidates = [clip for clip in entry["clips"] if all(clip[name] == readback[name] for name in ("start_time", "end_time", "loop_start", "loop_end")) and clip["notes"] == actual_notes]
        if len(candidates) != 1:
            return None, ["This live clip has no unique matching saved standard-note baseline. Save the authorized copy and refresh."]
        evidence = {key: value for key, value in candidates[0].items() if key.endswith("InSavedSource")}
        reasons = []
        for key, message in (("expressionAbsentInSavedSource", "Saved source contains per-note expression or absence is unverified."), ("envelopesAbsentInSavedSource", "Saved source contains clip envelopes or absence is unverified."), ("grooveAbsentInSavedSource", "Saved source has a groove association; this increment requires a source without groove."), ("programChangesAbsentInSavedSource", "Saved source contains bank/program changes that are not supported.")):
            if not evidence[key]:
                reasons.append(message)
        if entry["arrangementAutomation"]:
            reasons.append("The selected saved track contains arrangement automation; complete context is unsupported.")
        evidence["savedSha256"] = saved.get("savedSha256")
        evidence["currentExpressionReadback"] = "unavailable"
        return evidence, reasons

    def _support(self, track, clip, readback):
        reasons = []
        audio = attr(clip, "is_midi_clip", None) is False
        if audio:
            if attr(track, "is_frozen", None) is not False or attr(track, "has_audio_input", None) is not True:
                reasons.append("Only unfrozen audio tracks support native audio clip duplication.")
        elif attr(track, "is_frozen", None) is not False or attr(track, "has_midi_input", None) is not True:
            reasons.append("Only unfrozen MIDI tracks support native passage duplication.")
        if not callable(attr(track, "duplicate_clip_to_arrangement", None)) or not callable(attr(track, "delete_clip", None)):
            reasons.append("Native complete-clip duplication or targeted removal is unavailable.")
        if readback is None:
            reasons.append("Complete bounded audio clip readback (sample reference, warp markers, gain and pitch) is unavailable." if audio else "Complete bounded MIDI readback is unavailable.")
        else:
            if readback["has_envelopes"]:
                reasons.append("This clip contains envelopes whose complete context cannot be verified.")
            if not readback["grooveAssociationValid"]:
                reasons.append("The clip groove association is not in the observed groove pool.")
            if not readback["is_arrangement_clip"] or readback["is_midi_clip"] == audio:
                reasons.append("Only complete arrangement clips are supported.")
            for field in (AUDIO_LISTENER_FIELDS[:2] if audio else ("notes",)):
                if not callable(attr(clip, "add_" + field + "_listener", None)) or not callable(attr(clip, "remove_" + field + "_listener", None)):
                    reasons.append("The native " + field.replace("_", " ") + " edit conflict listener is unavailable.")
        return reasons

    def _context_diagnostics(self, contexts):
        """Bounded scalar diagnostics outside every preservation/revision hash."""
        frame = {context["pointer"]: context for context in contexts}
        previous = self._context_frame
        changes, fallbacks, disabled = [], [], []
        def inspect(value, path, track_name):
            if isinstance(value, dict):
                if value.get("isEnabled") is False and "value" in value and len(disabled) < 128:
                    disabled.append({"track": track_name, "path": path, **{key: value.get(key) for key in ("name", "value", "min", "max", "isEnabled", "isQuantized", "state", "automationState")}})
                if value.get("identityBasis") == "structural_read_only" and len(fallbacks) < 64:
                    fallbacks.append({"track": track_name, "path": value["id"], "basis": "structural_read_only", "nativePointerAvailable": False})
                for key, child in value.items():
                    inspect(child, path + "/" + key, track_name)
            elif isinstance(value, list):
                for index, child in enumerate(value):
                    inspect(child, path + "/" + str(index), track_name)
        def compare(before, after, path, track_name, parameter=None):
            if before == after or len(changes) >= 64:
                return
            if isinstance(before, dict) and isinstance(after, dict):
                if "value" in after and "isEnabled" in after:
                    parameter = {key: after.get(key) for key in ("name", "min", "max", "isEnabled", "isQuantized", "state", "automationState")}
                for key in sorted(set(before) | set(after)):
                    compare(before.get(key), after.get(key), path + "/" + key, track_name, parameter)
            elif isinstance(before, list) and isinstance(after, list) and len(before) == len(after):
                for index, (old, new) in enumerate(zip(before, after)):
                    compare(old, new, path + "/" + str(index), track_name, parameter)
            else:
                def brief(value):
                    return value if value is None or isinstance(value, (bool, int, float)) else str(value)[:160]
                changes.append({"track": track_name, "field": path, "before": brief(before), "after": brief(after), "parameter": parameter})
        for identity, context in frame.items():
            inspect(context, identity, context["name"])
            if previous and previous["sessionId"] == self.reader._session_id and identity in previous["contexts"]:
                compare(previous["contexts"][identity], context, identity, context["name"])
        self._context_frame = {"sessionId": self.reader._session_id, "contexts": frame}
        return {"identityFallbacks": fallbacks, "fieldChanges": changes, "disabledParameters": disabled, "changeLimit": 64, "coverage": "Read-only context identities; structural fallback never authorizes clip ownership, lookup or deletion."}

    def observe(self):
        snapshot = self.reader.snapshot()
        song = self.reader.song()
        tracks = self._tracks(song)
        override = attr(song, "back_to_arranger", None)
        snapshot["transport"]["backToArrangement"] = override if isinstance(override, bool) else None
        current_beat = attr(song, "current_song_time", None)
        snapshot["transport"]["currentSongBeat"] = current_beat if finite(current_beat) else None
        snapshot["nativeContextErrors"] = []
        saved = self._saved_semantics()
        snapshot["savedSemanticCoverage"] = saved.get("coverage", saved.get("error"))
        timing = saved.get("timing", {"verified": False, "tempoChanges": True, "meterChanges": True, "reason": "Saved timing could not be qualified."})
        timing_matches_live = timing.get("verified") is True and timing.get("tempo") == snapshot["tempo"] and snapshot["timeSignature"] == {"numerator": 4, "denominator": 4}
        snapshot["savedTiming"] = timing
        snapshot["tempoChanges"] = not timing_matches_live
        raw_contexts = []
        track_views = []
        notes_box = [0]
        for track_index, (target, native) in enumerate(zip(snapshot["tracks"], tracks)):
            view, context = self._observe_track(track_index, target, native, saved, timing, timing_matches_live, notes_box, snapshot)
            track_views.append(view)
            if context is not None:
                raw_contexts.append(context)
        context_tracks = [("return", track) for track in list(attr(song, "return_tracks", []))]
        actual_master = attr(song, "master_track", None)
        if actual_master is not None:
            context_tracks.append(("master", actual_master))
        extra_views = []
        for scope, track in context_tracks:
            try:
                context = self._track_context(track, master=scope == "master" and track == actual_master)
                view, excluded = self._protection_view(context)
                extra_views.append(view)
                raw_contexts.append(context)
            except ProtocolError as error:
                snapshot["nativeContextErrors"].append({"scope": scope, "name": str(attr(track, "name", ""))[:256], "code": error.code, "message": str(error)})
                snapshot["truncated"] = True
        try:
            groove = self._groove_context(song)
        except ProtocolError as error:
            groove = None
            snapshot["nativeContextErrors"].append({"scope": "groove", "code": error.code, "message": str(error)})
            snapshot["truncated"] = True
        self._finish_snapshot(snapshot, track_views, extra_views, groove)
        snapshot["observationScope"] = {"scope": "full", "operationsSinceFullObservation": 0, "fullObservationAgeSeconds": 0.0}
        snapshot["nativeContextDiagnostics"] = self._context_diagnostics(raw_contexts)
        snapshot["nativeContextDiagnostics"]["externallyControlledParameters"] = snapshot["nativeProtection"]["externallyControlledParameters"]
        self._current = {"sessionId": self.reader._session_id, "connectionId": self.reader.connection_id, "snapshot": snapshot, "trackViews": track_views, "extraViews": extra_views, "groove": groove,
                         "baseTruncated": snapshot["truncated"], "trackIds": [target["id"] for target in snapshot["tracks"]], "fullAt": time.monotonic(), "operationsSinceFull": 0,
                         "diagnostics": snapshot["nativeContextDiagnostics"]}
        return snapshot

    def _observe_track(self, track_index, target, native, saved, timing, timing_matches_live, notes_box, snapshot):
        """Fill one track's protection context, clip readbacks and support reasons in place.

        Returns (protection view or None, raw context or None). Shared by the full observation
        and the scoped re-read of a track an operation touches, so both produce identical entries.
        """
        view = context = None
        try:
            context = self._track_context(native)
            view, excluded = self._protection_view(context)
            target["nativeContext"] = {key: value for key, value in view.items() if key != "devices"}
            target["nativeContext"]["deviceContextFingerprint"] = digest(view["devices"])
            target["nativeContext"]["deviceCount"] = len(view["devices"])
            target["nativeContext"]["externallyControlledParameters"] = excluded
            target["nativeTrackFingerprint"] = digest(view)
        except ProtocolError as error:
            target["nativeContextError"] = error.code
            snapshot["nativeContextErrors"].append({"scope": "track", "trackId": target["id"], "name": target["name"], "code": error.code, "message": str(error)})
            snapshot["truncated"] = True
        natives = {self.reader.identifier(clip, "clip"): clip for clip in attr(native, "arrangement_clips", [])}
        groove_context = None
        for observed in target["clips"]:
            clip = natives[observed["id"]]
            readback = None
            try:
                if groove_context is None and observed["isMidiClip"] is not None:
                    groove_context = self._groove_context(self.reader.song())
                if observed["isMidiClip"] is True:
                    readback = self._midi_readback(clip, groove_context)
                    notes_box[0] += len(readback["notes"])
                    if notes_box[0] > 32768:
                        fail("READ_LIMIT", "Native session exceeds its total note observation bound.")
                elif observed["isMidiClip"] is False:
                    readback = self._audio_readback(clip, groove_context)
            except ProtocolError as error:
                readback = None
                observed["nativeReadError"] = error.code
                if error.code == "READ_LIMIT":
                    snapshot["truncated"] = True
            observed["nativeReadback"] = readback
            observed["nativeFingerprint"] = digest(readback) if readback is not None else None
            reasons = self._support(native, clip, readback)
            evidence, saved_reasons = self._saved_clip_support(track_index, native, readback, saved)
            observed["savedSemanticEvidence"] = evidence
            reasons.extend(saved_reasons)
            if not timing_matches_live:
                reasons.append(timing["reason"] if not timing.get("verified") else "Saved and current Live tempo/meter differ. Refresh a saved qualified copy.")
            owned = next((item for item in self._owned.values() if item["pointer"] == pointer(clip)), None)
            observed["humanChanged"] = bool(owned and owned["changed"])
            if observed["humanChanged"]:
                reasons.append("An edit event occurred on the task-owned clip; human changes require reconciliation.")
            if "nativeContextError" in target:
                reasons.append("Complete exposed track protection context is unavailable.")
            observed["unsupportedSemantics"] = reasons
            observed["duplicationSupported"] = not reasons
        return view, context

    def _finish_snapshot(self, snapshot, track_views, extra_views, groove):
        protection = [view for view in track_views if view is not None] + list(extra_views)
        externally_controlled = sum(int(target.get("nativeContext", {}).get("externallyControlledParameters", 0)) for target in snapshot["tracks"])
        externally_controlled += sum(self._count_excluded(view) for view in extra_views)
        snapshot["nativeProtection"] = {"fingerprint": digest({"tracks": protection, "groove": groove, "tempo": snapshot["tempo"], "meter": snapshot["timeSignature"]}), "coverage": "exposed device parameters (directly set values; externally controlled values by identity and state only), mixer, routing labels/identifiers, track flags, tempo/meter and groove parameters; plugin internal state and envelope content unavailable", "externallyControlledParameters": externally_controlled}
        snapshot["protectionFingerprint"] = snapshot["nativeProtection"]["fingerprint"]
        snapshot["limitations"] = list(LIMITATIONS)
        snapshot["coverage"] = "complete MIDI and audio clip duplication with standard note/clip/sample readback and connection-retained object ownership; opaque expression preserved by native duplication"
        snapshot["nativeEditing"] = True
        snapshot["audioEditing"] = True
        material = {key: value for key, value in snapshot.items() if key not in ("transport", "selection", "observedRevision", "observationScope", "nativeContextDiagnostics")}
        snapshot["observedRevision"] = digest(material)

    @staticmethod
    def _count_excluded(view):
        count = 0
        def visit(value):
            nonlocal count
            if isinstance(value, dict):
                if value.get("valueExcluded") == "externally_controlled":
                    count += 1
                for child in value.values():
                    visit(child)
            elif isinstance(value, list):
                for child in value:
                    visit(child)
        visit(view)
        return count

    def _scoped_observe(self, track_id):
        """Re-observe one track and merge it into the last complete picture.

        Falls back to a full observation when there is no current picture, when it is older than
        FULL_OBSERVATION_MAX_AGE_SECONDS, after FULL_OBSERVATION_EVERY_OPERATIONS operations, or
        when the session, saved identity or track list changed. Tempo, meter, transport and the
        saved path are always re-read; the touched track's devices, mixer and clips are re-read;
        other tracks, returns, master and groove come from the last complete observation.
        """
        current = self._current
        song = self.reader.song()
        if current is None or current["sessionId"] != self.reader._session_id or current["connectionId"] != self.reader.connection_id:
            return self.observe()
        if time.monotonic() - current["fullAt"] > FULL_OBSERVATION_MAX_AGE_SECONDS or current["operationsSinceFull"] >= FULL_OBSERVATION_EVERY_OPERATIONS:
            return self.observe()
        tracks = self._tracks(song)
        ids = [self.reader.identifier(track, "track") for track in tracks]
        if ids != current["trackIds"] or track_id not in ids or self.reader.saved_path(song) != current["snapshot"]["identity"]["savedPath"]:
            return self.observe()
        index = ids.index(track_id)
        native = tracks[index]
        previous = current["snapshot"]
        snapshot = dict(previous)
        snapshot["tracks"] = list(previous["tracks"])
        snapshot["nativeContextErrors"] = [error for error in previous.get("nativeContextErrors", []) if error.get("trackId") != track_id]
        snapshot["truncated"] = bool(current["baseTruncated"])
        snapshot["tempo"] = number(attr(song, "tempo"))
        snapshot["timeSignature"] = {"numerator": number(attr(song, "signature_numerator")), "denominator": number(attr(song, "signature_denominator"))}
        snapshot["transport"] = self.reader.transport_state(song)
        override = attr(song, "back_to_arranger", None)
        snapshot["transport"]["backToArrangement"] = override if isinstance(override, bool) else None
        current_beat = attr(song, "current_song_time", None)
        snapshot["transport"]["currentSongBeat"] = current_beat if finite(current_beat) else None
        snapshot["selection"] = self.reader.selection_state(song)
        saved = self._saved_semantics()
        timing = saved.get("timing", {"verified": False, "tempoChanges": True, "meterChanges": True, "reason": "Saved timing could not be qualified."})
        timing_matches_live = timing.get("verified") is True and timing.get("tempo") == snapshot["tempo"] and snapshot["timeSignature"] == {"numerator": 4, "denominator": 4}
        snapshot["savedTiming"] = timing
        snapshot["tempoChanges"] = not timing_matches_live
        entry, _, track_truncated = self.reader.snapshot_track(index, native, MAX_CLIPS_PER_TRACK)
        if track_truncated:
            snapshot["truncated"] = True
        view, _ = self._observe_track(index, entry, native, saved, timing, timing_matches_live, [0], snapshot)
        snapshot["tracks"][index] = entry
        track_views = list(current["trackViews"])
        track_views[index] = view
        self._finish_snapshot(snapshot, track_views, current["extraViews"], current["groove"])
        age = time.monotonic() - current["fullAt"]
        snapshot["observationScope"] = {"scope": "track", "trackId": track_id, "operationsSinceFullObservation": current["operationsSinceFull"], "fullObservationAgeSeconds": round(age, 3)}
        snapshot["nativeContextDiagnostics"] = {"coverage": "Scoped observation: drift diagnostics are from the last full observation.", "fullObservationAgeSeconds": round(age, 3), "identityFallbacks": current["diagnostics"].get("identityFallbacks", []), "fieldChanges": [], "disabledParameters": current["diagnostics"].get("disabledParameters", []), "externallyControlledParameters": snapshot["nativeProtection"]["externallyControlledParameters"]}
        current["snapshot"] = snapshot
        current["trackViews"] = track_views
        return snapshot

    def _observe_for_operation(self, track_id):
        snapshot = self._scoped_observe(track_id)
        if self._current is not None and snapshot.get("observationScope", {}).get("scope") == "track":
            self._current["operationsSinceFull"] += 1
        return snapshot

    def _locate(self, song, track_id, clip_id):
        for track in self._tracks(song):
            if self.reader.identifier(track, "track") == track_id:
                for clip in attr(track, "arrangement_clips", []):
                    if self.reader.identifier(clip, "clip") == clip_id:
                        return track, clip
        fail("SOURCE_LOST", "The exact source track and clip no longer exist in this session.")

    def _public(self, record):
        result = dict(record)
        owned = self._owned.get(record["operationId"])
        result["retainedNativeReference"] = owned is not None
        result["observedEditEvent"] = bool(owned and owned.get("changed"))
        result["humanChanged"] = result["observedEditEvent"]
        result["spuriousEvents"] = list(owned.get("spuriousEvents", [])) if owned else []
        result["limitations"] = list(LIMITATIONS)
        return result

    def _register(self, operation_id, track, clip):
        owned = {"track": track, "clip": clip, "pointer": pointer(clip), "changed": False, "listeners": [], "listenerFailures": [], "listenersComplete": False, "spuriousEvents": []}
        self._owned[operation_id] = owned
        try:
            owned["digest"] = digest(self._readback(clip))
        except ProtocolError:
            owned["digest"] = None
        def changed(field):
            # Live re-emits property notifications on a freshly duplicated clip (observed for
            # audio clips on 12.4.6 after the readback had completed). A notification counts as
            # a human change only when the observed clip content differs from the registered
            # readback; an identical readback is recorded as a spurious event instead.
            if owned["changed"]:
                return
            try:
                current = digest(self._readback(owned["clip"]))
            except Exception:
                owned["changed"] = True
                return
            if owned["digest"] is None or current != owned["digest"]:
                owned["changed"] = True
            elif len(owned["spuriousEvents"]) < 64:
                owned["spuriousEvents"].append(field)
        # Notes covers standard note edits. Unsupported per-note event coverage is
        # disclosed separately and must not be presented as expression readback.
        audio = attr(clip, "is_midi_clip", None) is False
        mandatory = AUDIO_LISTENER_FIELDS[:2] if audio else ("notes",)
        fields = (AUDIO_LISTENER_FIELDS if audio else ("notes",)) + ("name", "start_time", "end_time", "start_marker", "end_marker", "loop_start", "loop_end", "looping", "muted", "has_envelopes", "groove") + EXTRA_CLIP_FIELDS
        def observer(field):
            def callback():
                changed(field)
            return callback
        for field in fields:
            add = attr(clip, "add_" + field + "_listener", None)
            remove = attr(clip, "remove_" + field + "_listener", None)
            if callable(add) and callable(remove):
                callback = observer(field)
                try:
                    add(callback)
                    owned["listeners"].append((field, callback))
                except Exception as error:
                    # Some Live properties expose generated listener methods but
                    # do not support observation at runtime. The mandatory fields
                    # (notes, or sample/warp for audio) must observe; other scalar
                    # fields retain their exact readback fence.
                    owned["listenerFailures"].append({"field": field, "errorClass": type(error).__name__[:80]})
                    if field in mandatory:
                        fail("UNSUPPORTED_RECOVERY", "The required native " + field.replace("_", " ") + " edit observer could not be registered.")
        for field in mandatory:
            if not any(name == field for name, _ in owned["listeners"]):
                fail("UNSUPPORTED_RECOVERY", "The owned clip does not support native " + field.replace("_", " ") + " conflict observation.")
        owned["listenersComplete"] = True
        return owned

    def _present(self, owned):
        tracks = self._tracks(self.reader.song())
        if not any(track == owned["track"] and pointer(track) == pointer(owned["track"]) for track in tracks):
            return False
        return any(clip == owned["clip"] and pointer(clip) == owned["pointer"] for clip in attr(owned["track"], "arrangement_clips", []))

    @staticmethod
    def _native_pointer(obj):
        value = attr(obj, "_live_ptr", None)
        if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
            fail("NATIVE_IDENTITY_UNAVAILABLE", "A required native object identity is unavailable.")
        return str(value)

    def _synchronous_duplicate(self, track, source, destination, end, source_readback, record):
        """Resolve only this synchronous call's exact object delta, never names.

        No later status request uses this inference. Ambiguous calls remain
        unowned and cannot be rebound by scanning the arrangement afterwards.
        """
        before = list(attr(track, "arrangement_clips", []))
        identities = {self._native_pointer(clip): clip for clip in before}
        if len(identities) != len(before) or len(before) > 256:
            fail("NATIVE_IDENTITY_UNAVAILABLE", "Complete unique pre-operation object identity is unavailable.")
        returned, native_error = None, None
        diagnostics = {"method": "duplicate_clip_to_arrangement", "returnType": None, "errorClass": None, "ownershipResolution": "unresolved"}
        record["nativeCallDiagnostics"] = diagnostics
        try:
            returned = track.duplicate_clip_to_arrangement(source, destination)
            diagnostics["returnType"] = type(returned).__name__[:80]
        except Exception as error:
            native_error = error
            diagnostics["errorClass"] = type(error).__name__[:80]
        after = list(attr(track, "arrangement_clips", []))
        diagnostics["preExistingCount"], diagnostics["postExistingCount"] = len(before), len(after)
        actual = {self._native_pointer(clip): clip for clip in after}
        if len(actual) != len(after) or any(identity not in actual or actual[identity] != clip for identity, clip in identities.items()):
            fail("AMBIGUOUS_NATIVE_DELTA", "A pre-existing object disappeared or was replaced during duplication. No ownership was inferred.")
        added = [clip for identity, clip in actual.items() if identity not in identities]
        if len(added) != 1:
            fail("AMBIGUOUS_NATIVE_DELTA", "Native duplication did not produce exactly one distinct new object. No ownership was inferred.")
        if digest(self._readback(source)) != digest(source_readback):
            fail("SOURCE_CHANGED", "The source changed during duplication. No new object ownership was inferred.")
        candidate = added[0]
        direct = returned is not None and not isinstance(returned, (tuple, list)) and attr(returned, "_live_ptr", None) == attr(candidate, "_live_ptr", None) and returned == candidate
        if not direct:
            observed = self._readback(candidate)
            if observed["start_time"] != destination or observed["end_time"] != end or not self._semantic_equal(observed, source_readback):
                fail("AMBIGUOUS_NATIVE_DELTA", "The sole new native object does not exactly match the approved complete copy. No ownership was inferred.")
        diagnostics["ownershipResolution"] = "direct_native_return" if direct else "synchronous_unique_native_delta"
        diagnostics["preExistingCount"] = len(before)
        diagnostics["postExistingCount"] = len(after)
        return candidate, native_error

    def _partial_revision(self, record, owned):
        """Certify a recovery checkpoint, never turn a partial write into success."""
        if not owned or not owned.get("listenersComplete") or owned["changed"] or not self._present(owned) or not record.get("fingerprint"):
            return False
        try:
            self._context(record["sessionId"], record)
            if digest(self._readback(owned["clip"])) != record["fingerprint"]:
                return False
            observed = self.observe()
            if observed["truncated"] or owned["changed"] or not self._present(owned) or digest(self._readback(owned["clip"])) != record["fingerprint"]:
                return False
            record["revision"] = record["observedRevision"] = observed["observedRevision"]
            record["status"] = "partial"
            record["partialRecoveryCheckpoint"] = True
            return True
        except Exception:
            return False

    @staticmethod
    def _semantic(readback):
        return {key: (sorted([{field: value for field, value in note.items() if field != "noteId"} for note in readback["notes"]], key=lambda note: json.dumps(note, sort_keys=True)) if key == "notes" else value) for key, value in readback.items() if key not in ("clipId", "nativePointer", "start_time", "end_time")}

    # Unwarped audio clips keep their markers in sample time; Live re-derives the beat values of a
    # duplicate from float32 storage, so loop_end can differ from the source by about 1e-7 beats.
    # Audio timing fields are therefore compared within a tolerance far below one sample; MIDI
    # clips and every non-numeric field stay exact.
    @staticmethod
    def timing_close(a, b):
        """Beat-time equality within float32 precision at the value's magnitude (a few ulps)."""
        if isinstance(a, bool) or isinstance(b, bool) or not (finite(a) and finite(b)):
            return a == b
        return abs(a - b) <= max(1e-6, 2.4e-7 * max(abs(a), abs(b)))

    @classmethod
    def _semantic_equal(cls, actual, expected):
        """Field-specific comparison of a duplicate against its source.

        Enumerations, flags, counts, names, notes, groove, gain and pitch are exact. Only the
        beat-time markers of an audio clip (start/end/loop markers, warp marker beat and sample
        times) may differ within float32 precision, because Live re-derives them from sample time.
        """
        a, b = cls._semantic(actual), cls._semantic(expected)
        if actual.get("is_midi_clip") is not False or expected.get("is_midi_clip") is not False:
            return a == b
        if set(a) != set(b):
            return False
        for key in a:
            if key in AUDIO_TIMING_FIELDS:
                if not cls.timing_close(a[key], b[key]):
                    return False
            elif key == "audio":
                left, right = a[key], b[key]
                if not isinstance(left, dict) or not isinstance(right, dict) or set(left) != set(right):
                    return False
                for field in left:
                    if field == "warp_markers":
                        if len(left[field]) != len(right[field]) or any(set(x) != set(y) or not all(cls.timing_close(x[k], y[k]) for k in x) for x, y in zip(left[field], right[field])):
                            return False
                    elif left[field] != right[field]:
                        return False
            elif a[key] != b[key]:
                return False
        return True

    def apply(self, params):
        existing = self._load(params["operationId"])
        if existing is not None:
            if any(existing.get(key) != params[key] for key in ("taskId", "sessionId", "trackId", "sourceClipId", "destinationBeat", "grantId")):
                fail("OPERATION_CONFLICT", "This operation identity belongs to different passage work.")
            return self.status(params["operationId"])
        if params["operationId"] in self._attempted or params["operationId"] in self._owned:
            return self.status(params["operationId"])
        song = self._context(params["sessionId"])
        grant, scope = self._grant(params)
        before = self._observe_for_operation(params["trackId"])
        if before["observedRevision"] != params["expectedRevision"] and before["observationScope"]["scope"] == "track":
            # A scoped read disagrees with the desktop's expectation: confirm with a full observation
            # before refusing, so a stale merged picture never blocks a valid operation.
            before = self.observe()
        if before["truncated"] or before["observedRevision"] != params["expectedRevision"]:
            fail("STALE_REVISION", "Refresh the actual complete Live state before applying this passage.")
        if params["taskId"] not in self._task_scopes:
            if before["observedRevision"] != grant["sourceRevision"]:
                fail("STALE_APPROVAL", "Live changed after this task was approved.")
            self._task_scopes[params["taskId"]] = digest(grant)
        elif self._task_scopes[params["taskId"]] != digest(grant):
            fail("GRANT_CHANGED", "The approved task scope changed during application.")
        track, source = self._locate(song, params["trackId"], params["sourceClipId"])
        readback = self._readback(source)
        observed_source = next(clip for item in before["tracks"] for clip in item["clips"] if clip["id"] == params["sourceClipId"])
        reasons = observed_source["unsupportedSemantics"]
        if reasons:
            fail("UNSUPPORTED_SEMANTICS", " ".join(reasons))
        if digest(readback) != scope["sourceFingerprint"]:
            fail("SOURCE_CHANGED", "The source clip changed after explicit approval.")
        length = readback["end_time"] - readback["start_time"]
        end = params["destinationBeat"] + length
        if not (grant["sourceRange"]["start"] <= readback["start_time"] < readback["end_time"] <= grant["sourceRange"]["end"] and grant["destinationRange"]["start"] <= params["destinationBeat"] < end <= grant["destinationRange"]["end"]):
            fail("OUTSIDE_GRANT", "The source or destination object exceeds its approved passage range.")
        if not params["destinationBeat"] < end <= 1000000:
            fail("INVALID_SCOPE", "Native destination bounds are invalid.")
        for clip in attr(track, "arrangement_clips", []):
            if scalar(clip, "start_time", "number") < end and scalar(clip, "end_time", "number") > params["destinationBeat"]:
                fail("DESTINATION_OCCUPIED", "The approved destination contains existing material.")
        record = {"version": 1, **params, "connectionId": self.reader.connection_id, "savedPath": grant["savedPath"], "baselineSha256": grant["baselineSha256"], "sourceFingerprint": scope["sourceFingerprint"], "sourceReadback": readback, "phase": "duplicate_pending", "status": "unknown_completion", "baselineProtection": before["nativeProtection"]["fingerprint"], "approvedGrantDigest": digest(grant), "createdAt": time.time(), "sourceRange": grant["sourceRange"], "destinationRange": grant["destinationRange"], "observationScope": {"before": before["observationScope"]}}
        self._save(record)  # Durable intent always precedes the first native mutation.
        self._attempted.add(params["operationId"])
        try:
            self._context(params["sessionId"], record)
            self._grant(params)
            duplicated, native_error = self._synchronous_duplicate(track, source, params["destinationBeat"], end, readback, record)
            # Retain identity before any further call that can fail.
            owned = self._register(params["operationId"], track, duplicated)
            owned["taskId"], owned["trackId"] = params["taskId"], params["trackId"]
            record.update({"nativePointer": owned["pointer"], "clipId": self.reader.identifier(duplicated, "clip"), "phase": "duplicate_returned", "listenerCoverage": [field for field, _ in owned["listeners"]], "listenerFailures": list(owned["listenerFailures"])})
            self._save(record)
            actual = self._readback(duplicated)
            record.update({"readback": actual, "fingerprint": digest(actual), "appliedAt": time.time()})
            match = actual["start_time"] == params["destinationBeat"] and math.isclose(actual["end_time"], end, rel_tol=0.0, abs_tol=ARRANGEMENT_END_TOLERANCE) and self._semantic_equal(actual, readback)
            after = self._observe_for_operation(params["trackId"])
            record["observationScope"]["after"] = after["observationScope"]
            record["revision"] = record["observedRevision"] = after["observedRevision"]
            record["status"] = "applied" if native_error is None and match and after["nativeProtection"]["fingerprint"] == record["baselineProtection"] else "partial"
            record["phase"] = "readback_complete"
            record["readbackMatched"] = match
            if record["status"] != "applied":
                record["error"] = {"code": "NATIVE_RETURN_UNCERTAIN" if native_error is not None else "READBACK_MISMATCH", "message": "The native API raised after creating a uniquely verified object; only targeted recovery is certified." if native_error is not None else "Native duplication differs from the approved semantics or exposed protection context."}
            self._save(record)
            return self._public(record)
        except Exception as error:
            record["error"] = {"code": error.code if isinstance(error, ProtocolError) else "NATIVE_OPERATION_FAILED", "message": str(error) if isinstance(error, ProtocolError) else "Native completion is uncertain. Reconcile this operation before any retry."}
            record["status"] = "unknown_completion"
            record["failureClass"] = type(error).__name__[:80]
            owned = self._owned.get(params["operationId"])
            if owned:
                record["listenerCoverage"] = [field for field, _ in owned["listeners"]]
                record["listenerFailures"] = list(owned["listenerFailures"])
            if owned and owned.get("listenersComplete") and not owned["changed"] and self._present(owned):
                try:
                    actual = self._readback(owned["clip"])
                    # Never replace an established checkpoint after a human edit.
                    if not record.get("fingerprint") or digest(actual) == record["fingerprint"]:
                        record.update({"readback": actual, "fingerprint": digest(actual)})
                        self._partial_revision(record, owned)
                except Exception:
                    pass
            try:
                self._save(record)
            except Exception:
                record["journalPersistenceFailure"] = True
            return self._public(record)

    def status(self, operation_id):
        record = self._load(operation_id)
        self.reader.song()
        if record is None:
            attempted = operation_id in self._attempted or operation_id in self._owned
            return {"operationId": operation_id, "status": "unknown_completion" if attempted else "not_found", "connectionId": self.reader.connection_id, "sessionId": self.reader._session_id,
                    **({"reconciliationReason": "A previously attempted operation lost its durable journal. Never replay or reconstruct ownership."} if attempted else {})}
        if record["connectionId"] != self.reader.connection_id or record["sessionId"] != self.reader._session_id or record["savedPath"] != self.reader.saved_path(self.reader.song()):
            return {**self._public(record), "status": "conflict", "reconciliationReason": "Live connection or saved identity changed; original mapping retained for manual reconciliation."}
        if record["status"] == "restored":
            return self._public(record)
        owned = self._owned.get(operation_id)
        if owned is None:
            return {**self._public(record), "status": "unknown_completion", "reconciliationReason": "No retained native object reference. Never replay or delete by name."}
        present = self._present(owned)
        if record["phase"] == "restore_pending" and not present:
            restored_revision = self.observe()["observedRevision"]
            record.update({"status": "restored", "phase": "restore_complete", "revision": restored_revision, "observedRevision": restored_revision, "reconciledAfterUncertainRemoval": True})
            self._save(record)
            self._release(operation_id)
            return self._public(record)
        if not present or owned["changed"]:
            return {**self._public(record), "status": "conflict", "reconciliationReason": "The owned object disappeared or emitted an edit event. Human changes are retained."}
        if not owned.get("listenersComplete"):
            return {**self._public(record), "status": "unknown_completion", "reconciliationReason": "The native ownership conflict listeners were not completely established."}
        try:
            actual = self._readback(owned["clip"])
        except ProtocolError:
            return {**self._public(record), "status": "unknown_completion", "reconciliationReason": "Owned object readback is unavailable."}
        if digest(actual) != record.get("fingerprint"):
            return {**self._public(record), "status": "conflict", "reconciliationReason": "The owned object changed. Human changes are retained."}
        if (record["status"] == "partial" and not (record.get("revision") and record.get("observedRevision"))) or record["status"] == "unknown_completion":
            if not self._partial_revision(record, owned):
                return {**self._public(record), "status": "unknown_completion", "reconciliationReason": "A complete fresh observation could not certify the partial recovery checkpoint."}
            self._save(record)
        return self._public(record)

    def _release(self, operation_id):
        owned = self._owned.pop(operation_id, None)
        if owned:
            for field, callback in owned["listeners"]:
                try:
                    getattr(owned["clip"], "remove_" + field + "_listener")(callback)
                except (AttributeError, RuntimeError):
                    pass

    def restore(self, params):
        record = self._load(params["operationId"])
        if record is None:
            fail("UNKNOWN_OPERATION", "No durable passage receipt exists for this operation.")
        self._context(params["sessionId"], record)
        reconciled = self.status(params["operationId"])
        if reconciled["status"] == "restored":
            return reconciled
        if reconciled["status"] not in ("applied", "partial"):
            fail("RECOVERY_CONFLICT", reconciled.get("reconciliationReason", "Native completion is ambiguous; restoration requires reconciliation."))
        owned = self._owned.get(params["operationId"])
        if owned is None or owned["changed"]:
            fail("RECOVERY_CONFLICT", "The exact unchanged owned clip cannot be established.")
        current = self._readback(owned["clip"])
        if digest(current) != record.get("fingerprint") or current["has_envelopes"]:
            fail("RECOVERY_CONFLICT", "The owned clip changed or contains unsupported envelopes.")
        # Explicit Restore uses durable narrowly scoped recovery authority, not an
        # expired Apply grant. It can only remove this exact retained object.
        record["phase"], record["status"] = "restore_pending", "unknown_completion"
        self._save(record)
        try:
            owned["track"].delete_clip(owned["clip"])
            if self._present(owned):
                fail("RESTORE_UNVERIFIED", "The exact owned native object is still present.")
            restored = self._observe_for_operation(record["trackId"])
            restored_revision = restored["observedRevision"]
            record.update({"status": "restored", "phase": "restore_complete", "revision": restored_revision, "observedRevision": restored_revision, "restoredAt": time.time(), "observationScope": {"restore": restored["observationScope"]}})
            self._save(record)
            self._release(params["operationId"])
            return self._public(record)
        except Exception as error:
            record["error"] = {"code": error.code if isinstance(error, ProtocolError) else "RESTORE_UNCERTAIN", "message": str(error) if isinstance(error, ProtocolError) else "Removal completion is uncertain. Reconcile before retrying."}
            self._save(record)
            return self._public(record)

    def _transport_preconditions(self, song):
        if attr(song, "back_to_arranger", None) is not False:
            fail("ARRANGEMENT_OVERRIDE", "Arrangement playback cannot be confirmed. Return overridden Session tracks to Arrangement in Live before auditioning this passage.")

    def _begin_transport(self, song, key, session_id, kind, start_beat, end_beat):
        """Shared bounded transport start for task auditions and source previews."""
        if self._audition is not None:
            fail("AUDITION_ACTIVE", "Stop the current TRAX audition before starting another.")
        if not callable(attr(song, "start_playing", None)) or not callable(attr(song, "stop_playing", None)):
            fail("UNSUPPORTED_TRANSPORT", "Native bounded transport playback is unavailable.")
        # A previous audition's cursor decision must settle before a new baseline is captured.
        self._settle_restore(song, final=True)
        baseline = {"loop": scalar(song, "loop", "bool"), "loop_start": scalar(song, "loop_start", "number"), "loop_length": scalar(song, "loop_length", "number"), "current_song_time": scalar(song, "current_song_time", "number")}
        beats_per_second = min(999., max(20., scalar(song, "tempo", "number"))) / 60
        state = {"taskId": key, "sessionId": session_id, "kind": kind, "baseline": baseline, "startBeat": start_beat, "endBeat": end_beat, "startedMonotonic": time.monotonic(), "startDeadlineMonotonic": time.monotonic() + 2.0, "observedPlaying": False, "maximumSeconds": (end_beat - start_beat) / beats_per_second + 10,
                 "beatsPerSecond": beats_per_second, "lastCursor": start_beat, "lastTickMonotonic": time.monotonic()}
        self._audition = state
        self._last_audition = {"taskId": key, "sessionId": session_id, "connectionId": self.reader.connection_id, "kind": kind, "playing": False, "starting": True, "transportPlaying": False, "completed": False, "range": {"start": start_beat, "end": end_beat, "unit": "beats"}, "route": "actual-live-transport", "nativeAudioCapture": False, "producerAcceptance": "pending",
                               "transportRestore": {"loop": "pending", "cursor": "pending", "loopBrace": "unchanged", "baselineCursorBeat": baseline["current_song_time"], "baselineLoopEnabled": baseline["loop"]}, "humanTransportChange": False}
        wrote = {"loop": False, "cursor": False, "started": False}
        try:
            song.loop = False
            wrote["loop"] = True
            song.current_song_time = start_beat
            wrote["cursor"] = True
            song.start_playing()
            wrote["started"] = True
        except Exception:
            self._abort_start(state, song, wrote)
            raise
        transport_playing = attr(song, "is_playing", None) is True
        state["observedPlaying"] = transport_playing
        self._last_audition.update({"playing": transport_playing, "starting": not transport_playing, "transportPlaying": transport_playing})
        return self.playback_status({"taskId": key, "sessionId": session_id})

    def _abort_start(self, state, song, wrote):
        """Undo only the writes that happened before Live refused the start. No human change is claimed."""
        self._audition = None
        baseline = state["baseline"]
        if wrote["started"]:
            try:
                song.stop_playing()
            except Exception:
                pass
        loop = self._restore_loop(song, baseline) if wrote["loop"] else "unchanged"
        cursor = "unchanged"
        if wrote["cursor"]:
            current = attr(song, "current_song_time", None)
            cursor = "unavailable"
            if finite(current) and finite(baseline["current_song_time"]) and abs(current - state["startBeat"]) <= CURSOR_TOLERANCE_BEATS and attr(song, "is_playing", None) is not True:
                try:
                    song.current_song_time = baseline["current_song_time"]
                    cursor = "restored"
                except Exception:
                    cursor = "unavailable"
        self._report({"playing": False, "starting": False, "transportPlaying": attr(song, "is_playing", None) is True, "completed": False, "message": "Live did not accept the transport request. No audition was started."})
        self._report_restore(loop, cursor, self._observe_loop_brace(song, baseline))

    @staticmethod
    def _restore_loop(song, baseline):
        """Only the loop flag TRAX switched off is restored, and only while it still has our value."""
        current = attr(song, "loop", None)
        if current is False:
            if baseline["loop"] is True:
                try:
                    song.loop = True
                except Exception:
                    return "unavailable"
                return "restored"
            return "unchanged"
        if current is True:
            return "human_changed"
        return "unavailable"

    @staticmethod
    def _observe_loop_brace(song, baseline):
        """TRAX never writes the loop brace; any difference from baseline is a human change."""
        start = attr(song, "loop_start", None)
        length = attr(song, "loop_length", None)
        if not finite(start) or not finite(length):
            return "unavailable"
        return "human_changed" if start != baseline["loop_start"] or length != baseline["loop_length"] else "unchanged"

    @staticmethod
    def _restore_cursor(song, state):
        """Cursor rule for a stopped transport: return it only where TRAX's own playback left it.

        On stop, Live either rewinds the playhead to the play start or leaves it where playback
        stopped (observed on Live 12.4.6); both positions are TRAX's doing. Anywhere else the cursor
        is left alone and reported 'unavailable': no human change is claimed without evidence.
        Callers verify is_playing reads False first; playback is never started here.
        """
        current = attr(song, "current_song_time", None)
        baseline = state["baseline"]["current_song_time"]
        if not finite(current) or not finite(baseline):
            return "unavailable"
        slack = HUMAN_JUMP_SLACK_BEATS + CURSOR_RESTORE_DEADLINE_SECONDS * state.get("beatsPerSecond", 0.)
        at_start = abs(current - state["startBeat"]) <= CURSOR_TOLERANCE_BEATS
        at_stop = state["startBeat"] - CURSOR_TOLERANCE_BEATS <= current <= state["endBeat"] + slack
        if not (at_start or at_stop):
            return "unavailable"
        try:
            song.current_song_time = baseline
        except Exception:
            return "unavailable"
        return "restored"

    def _settle_restore(self, song, final=False):
        """Decide a deferred cursor restore once Live reports the TRAX-initiated stop, within a bounded wait.

        Live applies stop_playing asynchronously, so the slot that issued it may still read is_playing True
        and a stale cursor. Claiming 'human_changed' there would blame the producer without evidence.
        """
        pending = self._restoring
        if pending is None:
            return
        state, record = pending["state"], pending["record"]
        cursor, message = None, None
        if state["sessionId"] != self.reader._session_id:
            cursor, message = "unavailable", "The Live session changed before the cursor could be returned. Nothing was touched."
        elif attr(song, "record_mode", None) is not False or attr(song, "session_record", None) is not False:
            cursor, message = "human_changed", "Live recording was armed before the cursor could be returned. The cursor was left alone."
        else:
            playing = attr(song, "is_playing", None)
            if playing is False:
                cursor = self._restore_cursor(song, state)
            elif playing is not True or final or time.monotonic() >= pending["deadlineMonotonic"]:
                cursor, message = "unavailable", "Live did not report the transport stopped within the restore bound. The cursor was left where it is; no human change is claimed."
        if cursor is None:
            return
        self._restoring = None
        restore = dict(record.get("transportRestore") or UNAVAILABLE_RESTORE)
        restore["cursor"] = cursor
        record["transportRestore"] = restore
        record["humanTransportChange"] = "human_changed" in (restore["loop"], cursor, restore["loopBrace"])
        record["transportPlaying"] = attr(song, "is_playing", None) is True
        if message is not None:
            record["message"] = message

    def _report(self, updates):
        if self._last_audition is not None:
            self._last_audition.update(updates)

    def _report_restore(self, loop, cursor, loop_brace, message=None):
        if self._last_audition is None:
            return
        restore = dict(self._last_audition.get("transportRestore") or UNAVAILABLE_RESTORE)
        restore.update({"loop": loop, "cursor": cursor, "loopBrace": loop_brace})
        self._last_audition["transportRestore"] = restore
        self._last_audition["humanTransportChange"] = "human_changed" in (loop, cursor, loop_brace)
        if message is not None:
            self._last_audition.setdefault("message", message)

    def _finish_transport(self, state, song, trax_stops, message=None):
        """End TRAX transport ownership. trax_stops is False when the human already stopped the transport."""
        baseline = state["baseline"]
        self._audition = None
        stop_failed = False
        if trax_stops:
            try:
                song.stop_playing()
            except Exception:
                stop_failed = True
        loop = self._restore_loop(song, baseline)
        loop_brace = self._observe_loop_brace(song, baseline)
        cursor = "human_changed"
        if trax_stops and not stop_failed:
            playing = attr(song, "is_playing", None)
            if playing is False:
                cursor = self._restore_cursor(song, state)
            elif playing is True and self._last_audition is not None:
                # Live has not applied the stop yet: decide on a later tick, never in this slot.
                cursor = "pending"
                self._restoring = {"state": state, "record": self._last_audition, "deadlineMonotonic": time.monotonic() + CURSOR_RESTORE_DEADLINE_SECONDS}
            else:
                cursor = "unavailable"
        transport_playing = attr(song, "is_playing", None) is True
        self._report({"playing": False, "starting": False, "transportPlaying": transport_playing})
        if cursor == "unavailable" and message is None and trax_stops and not stop_failed:
            message = "The cursor was not where TRAX's playback left it, so it was left alone."
        if stop_failed:
            self._report({"completed": False})
            self._report_restore(loop, "unavailable", loop_brace, "Transport control became unavailable. No completed audition was recorded.")
            return
        self._report_restore(loop, cursor, loop_brace, message or "Playback stopped; this does not establish that the producer listened.")

    def _relinquish(self, state, song, updates, restore_loop, message):
        """Give up transport ownership without stopping a transport the human now controls."""
        self._audition = None
        baseline = state["baseline"]
        loop = self._restore_loop(song, baseline) if restore_loop else "human_changed"
        loop_brace = self._observe_loop_brace(song, baseline)
        self._report({"playing": False, "starting": False, "transportPlaying": attr(song, "is_playing", None) is True, "completed": False, "message": message, **updates})
        self._report_restore(loop, "human_changed", loop_brace)

    def _human_takeover(self, state, song):
        """Returns True when ownership ended because the session or the human transport changed."""
        if state["sessionId"] != self.reader._session_id:
            # Session identity changed: drop state and touch nothing.
            self._audition = None
            return True
        if attr(song, "record_mode", None) is not False or attr(song, "session_record", None) is not False:
            self._relinquish(state, song, {"interruptedByRecording": True}, restore_loop=False, message="Live recording was armed during the audition. TRAX relinquished transport control without stopping or changing the transport.")
            return True
        if attr(song, "back_to_arranger", None) is not False:
            # A producer may have launched Session playback. Relinquish our
            # transport ownership without stopping their new playback.
            self._relinquish(state, song, {"interruptedBySessionOverride": True}, restore_loop=True, message="Session playback overrode the arrangement. TRAX relinquished audition control without stopping the producer's transport.")
            return True
        return False

    def audition(self, params):
        song = self._context(params["sessionId"])
        self._transport_preconditions(song)
        records = [self._load(operation) for operation in self._owned]
        records = [record for record in records if record and record["taskId"] == params["taskId"] and record["status"] == "applied"]
        if not records:
            fail("AUDITION_SCOPE", "A verified task-owned passage is required for this transport request.")
        requested_range = {"start": params["startBeat"], "end": params["endBeat"], "unit": "beats"}
        if not all(requested_range in (record["sourceRange"], record["destinationRange"]) for record in records):
            fail("AUDITION_SCOPE", "Playback must use exactly the approved source or destination range.")
        return self._begin_transport(song, params["taskId"], params["sessionId"], "task-audition", params["startBeat"], params["endBeat"])

    def source_audition(self, params):
        """Bounded transport playback of unedited source material before any Apply. No task, grant or owned record."""
        song = self._context(params["sessionId"])
        self._transport_preconditions(song)
        return self._begin_transport(song, params["scopeId"], params["sessionId"], "source-preview", params["startBeat"], params["endBeat"])

    def stop(self, params):
        if self._audition is None:
            return self.playback_status(params)
        owned = self._audition
        if owned["taskId"] != params["taskId"] or owned["sessionId"] != params["sessionId"]:
            fail("AUDITION_SCOPE", "This transport request belongs to another audition.")
        song = self.reader.song()
        if not self._human_takeover(owned, song):
            self._context(params["sessionId"], stopped=False)
            # A human stop observed in this same slot is theirs: leave the cursor where they put it.
            human_stopped = bool(owned["observedPlaying"] and attr(song, "is_playing", None) is False)
            self._finish_transport(owned, song, trax_stops=not human_stopped,
                                   message="Live transport stopped before TRAX ended the audition. The cursor was left where the producer put it." if human_stopped else None)
        return self.playback_status(params)

    def _playhead_relocated(self, state, current):
        """True when the playhead left the path TRAX started: any move backwards, or a jump past one tick's advance."""
        now = time.monotonic()
        slack = HUMAN_JUMP_SLACK_BEATS + (max(0., now - state["lastTickMonotonic"]) + 1.) * state["beatsPerSecond"]
        relocated = current < state["lastCursor"] - CURSOR_TOLERANCE_BEATS or current - state["lastCursor"] > slack
        state["lastCursor"], state["lastTickMonotonic"] = current, now
        return relocated

    def tick(self):
        if self._audition is None:
            if self._restoring is not None:
                self._settle_restore(self.reader.song())
            return
        state = self._audition
        song = self.reader.song()
        if self._human_takeover(state, song):
            return
        playing = attr(song, "is_playing", None)
        transport_playing = playing is True
        if transport_playing:
            state["observedPlaying"] = True
        starting = not state["observedPlaying"] and not transport_playing and time.monotonic() < state["startDeadlineMonotonic"]
        self._report({"starting": starting, "playing": transport_playing, "transportPlaying": transport_playing})
        self._meter_observation(song)
        if starting:
            # Live applies transport requests asynchronously. Initial false is
            # not an interruption, but it is never reported as actual playback.
            # Keep the tick clock fresh so the first playing tick measures one
            # tick's advance, not the whole start-up wait.
            state["lastTickMonotonic"] = time.monotonic()
            return
        current = attr(song, "current_song_time", None)
        if transport_playing and finite(current) and self._playhead_relocated(state, current):
            # The producer moved the playhead (or started their own playback elsewhere): it is their transport now.
            self._relinquish(state, song, {"interruptedByHumanTransport": True}, restore_loop=True, message="The playhead left the audition range's playback path. TRAX relinquished transport control without stopping the producer's transport; no completed audition was recorded.")
            return
        completed = bool(state["observedPlaying"] and transport_playing and finite(current) and current >= state["endBeat"])
        never_started = not state["observedPlaying"]
        # An unreadable is_playing is unknown, never evidence of a human stop.
        human_stopped = bool(state["observedPlaying"] and playing is False)
        timed_out = time.monotonic() - state["startedMonotonic"] >= state["maximumSeconds"]
        if timed_out and transport_playing and not completed and attr(song, "loop", None) is True:
            # The producer switched Loop on to keep listening; the time bound never stops their transport.
            self._relinquish(state, song, {"interruptedByHumanTransport": True}, restore_loop=True, message="Live Loop was switched on during the audition and the time bound elapsed. TRAX relinquished transport control without stopping the producer's looped transport.")
            return
        if not transport_playing or completed or timed_out:
            self._report({"completed": completed})
            message = None
            if never_started:
                self._report({"startupFailed": True, "message": "Live did not report playback within the two-second startup bound. No completed audition or producer acceptance was recorded."})
            elif human_stopped:
                message = "Live transport stopped before TRAX ended the audition. The cursor was left where the producer put it."
            try:
                self._finish_transport(state, song, trax_stops=not human_stopped, message=message)
            except Exception:
                self._audition = None
                self._report({"starting": False, "playing": False, "completed": False, "message": "Transport control became unavailable. No completed audition was recorded."})
                self._report_restore("unavailable", "unavailable", "unavailable")

    def _meter_observation(self, song):
        if self._last_audition is None:
            return
        def meter(track):
            values = {}
            for field in ("output_meter_level", "output_meter_left", "output_meter_right"):
                value = attr(track, field, None)
                if finite(value):
                    values[field] = value
            return values
        master = meter(attr(song, "master_track", None))
        selected = []
        for owned in self._owned.values():
            if owned.get("taskId") == self._last_audition["taskId"]:
                entry = {"trackId": owned["trackId"], "meters": meter(owned["track"])}
                if not any(previous["trackId"] == entry["trackId"] for previous in selected):
                    selected.append(entry)
        values = list(master.values()) + [value for entry in selected for value in entry["meters"].values()]
        peak = max(values + [0.])
        self._last_audition["outputMeters"] = {"master": master, "selectedTracks": selected, "maximumObserved": max(peak, self._last_audition.get("outputMeters", {}).get("maximumObserved", 0.)), "observedAt": time.time(), "evidence": "Native output-meter observations only; no captured audio or listening judgement."}

    def playback_status(self, params):
        song = self.reader.song()
        if params["sessionId"] != self.reader._session_id:
            fail("STALE_SESSION", "The audition session changed.")
        if self._audition is not None:
            self._meter_observation(song)
        if self._last_audition is not None and self._last_audition["taskId"] == params["taskId"] and self._last_audition["sessionId"] == params["sessionId"]:
            result = dict(self._last_audition)
            result["transportRestore"] = dict(result.get("transportRestore") or UNAVAILABLE_RESTORE)
            result["transportPlaying"] = attr(song, "is_playing", None) is True
            return result
        return {"connectionId": self.reader.connection_id, "sessionId": params["sessionId"], "taskId": params["taskId"], "playing": False, "starting": False, "transportPlaying": attr(song, "is_playing", None) is True, "completed": False, "nativeAudioCapture": False, "producerAcceptance": "pending",
                "transportRestore": dict(UNAVAILABLE_RESTORE), "humanTransportChange": False}

    def close(self):
        if self._audition is not None:
            try:
                self.stop({"taskId": self._audition["taskId"], "sessionId": self._audition["sessionId"]})
            except Exception:
                pass
        if self._restoring is not None:
            try:
                self._settle_restore(self.reader.song(), final=True)
            except Exception:
                self._restoring = None
        for operation in list(self._owned):
            self._release(operation)

    def handle(self, method, params):
        validate_params(method, params)
        if method == "native_passage_observe":
            return self.observe()
        if method == "native_passage_apply":
            return self.apply(params)
        if method == "native_passage_status":
            return self.status(params["operationId"])
        if method == "native_passage_restore":
            return self.restore(params)
        if method == "native_passage_audition":
            return self.audition(params)
        if method == "native_passage_source_audition":
            return self.source_audition(params)
        if method == "native_passage_playback_status":
            return self.playback_status(params)
        return self.stop(params)
