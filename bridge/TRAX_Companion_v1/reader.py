"""Conservative bounded observer; no session-affecting calls or generic dispatch."""
import hashlib
import json
import math
import sys
import uuid

from .protocol import ProtocolError

MAX_TRACKS = 128
MAX_CLIPS_PER_TRACK = 256
MAX_CLIPS = 1024
MAX_DEVICES_PER_TRACK = 32
MAX_OBSERVED_IDENTITIES = 8192
MAX_API_DOC_CHARS = 2048
TRACK_API_METHODS = ("create_midi_clip", "delete_clip", "duplicate_clip_to_arrangement")
CLIP_API_METHODS = ("get_notes_extended", "get_all_notes_extended", "add_new_notes", "get_notes_by_id",
                    "apply_note_modifications", "remove_notes_by_id")
CLIP_API_FIELDS = ("start_time", "end_time", "start_marker", "end_marker", "loop_start", "loop_end",
                   "looping", "muted", "is_midi_clip", "is_arrangement_clip", "has_envelopes", "has_groove", "groove")
NOTE_API_FIELDS = ("pitch", "start_time", "duration", "velocity", "mute", "probability",
                  "velocity_deviation", "release_velocity", "note_id")
GROOVE_API_FIELDS = ("name", "base", "quantization_amount", "random_amount", "timing_amount", "velocity_amount")
GROOVE_POOL_API_FIELDS = ("grooves", "groove_amount", "global_amount", "default_groove", "default_groove_id")
SONG_VIEW_SELECTION_MEMBERS = ("selected_track", "selected_scene", "highlighted_clip_slot", "detail_clip", "selected_chain",
                               "selected_parameter", "draw_mode", "follow_song", "selected_clips", "selected_arrangement_clips",
                               "arrangement_selection", "time_selection", "selected_time", "selection_start", "selection_end",
                               "arrangement_time_selection")
TIME_SELECTION_CANDIDATES = ("selected_clips", "selected_arrangement_clips", "arrangement_selection", "time_selection",
                             "selected_time", "selection_start", "selection_end", "arrangement_time_selection")
SONG_TRANSPORT_MEMBERS = ("loop", "loop_start", "loop_length", "current_song_time", "is_playing", "record_mode", "session_record",
                          "back_to_arranger", "arrangement_overdub", "song_length", "start_playing", "stop_playing", "view")
MAX_PUBLIC_NAMES = 256
MAX_PUBLIC_NAME_CHARS = 80
_MISSING = object()


def attr(obj, name, default=None):
    try:
        return getattr(obj, name)
    except (AttributeError, RuntimeError):
        return default


def number(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return value
    return None


def label(value):
    return str(value or "")[:256]


def capability(name, available, reason, verified=False):
    return {"id": name, "available": available, "nativeVerified": verified, "reason": reason}


def api_member(obj, name):
    """Observe an allowlisted member without calling it or instantiating a Live object."""
    value = attr(obj, name, _MISSING) if obj is not None else _MISSING
    if value is _MISSING:
        return {"present": False, "callable": False, "type": None, "doc": None, "docTruncated": False}
    doc = attr(value, "__doc__", None)
    if not isinstance(doc, str):
        doc = None
    return {"present": True, "callable": callable(value), "type": type(value).__name__[:80],
            "doc": doc[:MAX_API_DOC_CHARS] if doc is not None else None,
            "docTruncated": bool(doc is not None and len(doc) > MAX_API_DOC_CHARS)}


def selection_member(obj, name):
    """Presence, callability and type only. Nothing is called; presence is not semantic verification."""
    member = api_member(obj, name)
    return {"present": member["present"], "callable": member["callable"], "type": member["type"]}


def public_names(obj):
    """Bounded public dir() names. dir() invokes nothing on Live objects and is not a capability claim."""
    if obj is None:
        return []
    try:
        names = dir(obj)
    except Exception:
        return []
    result = []
    for name in names:
        if len(result) >= MAX_PUBLIC_NAMES:
            break
        if isinstance(name, str) and name and not name.startswith("_"):
            result.append(name[:MAX_PUBLIC_NAME_CHARS])
    return result


def api_class(cls, methods, fields):
    doc = attr(cls, "__doc__", None) if cls is not None else None
    if not isinstance(doc, str):
        doc = None
    return {"present": cls is not None, "doc": doc[:MAX_API_DOC_CHARS] if doc is not None else None,
            "docTruncated": bool(doc is not None and len(doc) > MAX_API_DOC_CHARS),
            "constructor": api_member(cls, "__init__"),
            "methods": {name: api_member(cls, name) for name in methods},
            "fields": {name: api_member(cls, name) for name in fields}}


def api_value(obj, name):
    """Fixed diagnostic scalars only. Never serialize or traverse arbitrary native objects."""
    value = attr(obj, name, _MISSING) if obj is not None else _MISSING
    if value is _MISSING:
        return {"present": False, "type": None, "value": None}
    result = {"present": True, "type": type(value).__name__[:80], "value": None}
    if value is None or isinstance(value, bool):
        result["value"] = value
    elif isinstance(value, (int, float)) and math.isfinite(value):
        result["value"] = value
    elif isinstance(value, str):
        result["value"] = value[:256]
        result["truncated"] = len(value) > 256
    else:
        pointer = attr(value, "_live_ptr", None)
        result["nativePointer"] = str(pointer) if isinstance(pointer, int) else None
    return result


class SessionReader:
    def __init__(self, song_provider, application_provider, connection_id):
        self.song_provider = song_provider
        self.application_provider = application_provider
        self.connection_id = connection_id
        self._song = None
        self._song_identity = None
        self._session_id = None
        self._object_ids = {}
        self.native_test = None
        self.native_passage = None

    def identifier(self, obj, prefix):
        # Session-scoped object identity, not track names/indices and not a durable project identity.
        pointer = attr(obj, "_live_ptr", None)
        key = (prefix, pointer if pointer is not None else id(obj))
        if key not in self._object_ids:
            if len(self._object_ids) >= MAX_OBSERVED_IDENTITIES:
                raise ProtocolError("READ_LIMIT", "Reconnect to reset the bounded observation identity cache.", 503)
            self._object_ids[key] = prefix + "_" + uuid.uuid4().hex
        return self._object_ids[key]

    def song(self):
        song = self.song_provider()
        pointer = attr(song, "_live_ptr", None)
        # Save As can retain the Song pointer. A changed saved identity invalidates observations.
        identity = (pointer if pointer is not None else id(song), attr(song, "file_path", None))
        if identity != self._song_identity:
            self._song = song
            self._song_identity = identity
            self._session_id = "session_" + uuid.uuid4().hex
            self._object_ids = {}
        return song

    def version(self):
        app = self.application_provider()
        parts = []
        for name in ("get_major_version", "get_minor_version", "get_bugfix_version"):
            function = attr(app, name)
            parts.append(str(function()) if callable(function) else "unknown")
        return ".".join(parts)

    def capabilities(self, song):
        tracks = attr(song, "tracks", None)
        readable = tracks is not None
        arrangement = readable and all(attr(track, "arrangement_clips", None) is not None for track in list(tracks)[:MAX_TRACKS])
        return [
            capability("session.read", readable, "Read-only session metadata on the Live scheduler.", readable),
            capability("arrangement.read", bool(arrangement), "Clip bounds and device names only; notes, routing, envelopes and expression are not verified.", bool(arrangement)),
            capability("session.saved_identity", False, "The saved path is observed when available, but the desktop client has no native edit association."),
            capability("arrangement.additive_edit", self.native_passage is not None, "Complete qualified MIDI and audio clip duplication requires a fresh exact task grant."),
            capability("arrangement.targeted_restore", self.native_passage is not None, "Exact unchanged owned-object restoration survives desktop restart while this bridge stays loaded; lost identity requires reconciliation."),
            capability("audio.capture", False, "No associated native audio acquisition route or capture consent."),
            capability("transport.playback", self.native_passage is not None, "Bounded task-associated native Live playback; no capture or inferred producer acceptance."),
        ]

    def handshake(self):
        song = self.song()
        return {"protocolVersion": 1, "bridgeVersion": "0.3.2", "host": "Ableton Live", "hostVersion": self.version(),
                "connectionId": self.connection_id, "sessionId": self._session_id, "mode": "live-native" if self.native_passage is not None else "live-read-only",
                "capabilities": self.capabilities(song), "limits": {"tracks": MAX_TRACKS, "clips": MAX_CLIPS, "requestBytes": 8192},
                "nativeWriteBlocker": "Each production task requires fresh scoped desktop approval and a qualified saved working copy; unsupported source semantics remain blocked." if self.native_passage is not None else "A production host adapter with complete supported readback and durable recovery is required before desktop passage edits can target Live."}

    def snapshot(self):
        song = self.song()
        source_tracks = list(attr(song, "tracks", []))
        truncated = len(source_tracks) > MAX_TRACKS
        tracks = []
        total_clips = 0
        for index, track in enumerate(source_tracks[:MAX_TRACKS]):
            entry, used, track_truncated = self.snapshot_track(index, track, min(MAX_CLIPS_PER_TRACK, MAX_CLIPS - total_clips))
            truncated = truncated or track_truncated
            total_clips += used
            tracks.append(entry)
        view = attr(song, "view", None)
        selected = attr(view, "selected_track", None) if view else None
        snapshot = {"connectionId": self.connection_id, "sessionId": self._session_id,
                    "identity": {"savedPath": self.saved_path(song), "verifiedDisposable": False, "identityKind": "connection-scoped-observation"},
                    "tempo": number(attr(song, "tempo")),
                    "timeSignature": {"numerator": number(attr(song, "signature_numerator")), "denominator": number(attr(song, "signature_denominator"))},
                    "transport": {"playing": attr(song, "is_playing", None), "recording": attr(song, "record_mode", None)},
                    "selection": {"selectedTrackId": self.identifier(selected, "track") if selected else None,
                                  "loopStartBeat": number(attr(song, "loop_start")), "loopLengthBeats": number(attr(song, "loop_length")),
                                  "kind": "loop-brace-not-verified-time-selection"},
                    "tracks": tracks, "truncated": truncated,
                    "coverage": "metadata-only; no note/expression/routing/automation or audio proof"}
        material = {key: value for key, value in snapshot.items() if key != "transport"}
        snapshot["observedRevision"] = hashlib.sha256(json.dumps(material, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")).hexdigest()
        return snapshot

    def snapshot_track(self, index, track, remaining):
        """One track's metadata entry, exactly as snapshot() builds it (shared with scoped reads)."""
        native_clips = attr(track, "arrangement_clips", None)
        clips = []
        truncated = False
        if native_clips is not None:
            count = len(native_clips)
            truncated = count > remaining
            for clip in list(native_clips)[:remaining]:
                clips.append({"id": self.identifier(clip, "clip"), "name": label(attr(clip, "name")),
                              "startBeat": number(attr(clip, "start_time")), "endBeat": number(attr(clip, "end_time")),
                              "loopStartBeat": number(attr(clip, "loop_start")), "loopEndBeat": number(attr(clip, "loop_end")),
                              "startMarkerBeat": number(attr(clip, "start_marker")),
                              "looping": attr(clip, "looping", None), "muted": attr(clip, "muted", None),
                              "isMidiClip": attr(clip, "is_midi_clip", None), "notes": "unavailable",
                              "automation": "unavailable", "expression": "unavailable"})
        devices = list(attr(track, "devices", []))
        entry = {"id": self.identifier(track, "track"), "index": index, "name": label(attr(track, "name")),
                 "muted": attr(track, "mute", None), "isMidiTrack": attr(track, "has_midi_input", None),
                 "isAudioTrack": attr(track, "has_audio_input", None), "clips": clips,
                 "arrangementReadable": native_clips is not None,
                 "devices": [{"name": label(attr(device, "name")), "className": label(attr(device, "class_name"))} for device in devices[:MAX_DEVICES_PER_TRACK]],
                 "devicesTruncated": len(devices) > MAX_DEVICES_PER_TRACK,
                 "routing": "unavailable", "role": "unknown"}
        return entry, len(clips), truncated

    def transport_state(self, song):
        return {"playing": attr(song, "is_playing", None), "recording": attr(song, "record_mode", None)}

    def selection_state(self, song):
        view = attr(song, "view", None)
        selected = attr(view, "selected_track", None) if view else None
        return {"selectedTrackId": self.identifier(selected, "track") if selected else None,
                "loopStartBeat": number(attr(song, "loop_start")), "loopLengthBeats": number(attr(song, "loop_length")),
                "kind": "loop-brace-not-verified-time-selection"}

    @staticmethod
    def saved_path(song):
        path = attr(song, "file_path", None)
        return path if isinstance(path, str) and path.startswith("/") and path.lower().endswith(".als") and len(path) <= 4096 and not any(ord(c) < 32 or ord(c) == 127 for c in path) else None

    def inspect_native_api(self):
        """Fixed, bounded diagnostics only. Presence/signatures do not enable native editing."""
        song = self.song()
        view = attr(song, "view", None)
        selected = attr(view, "selected_track", None) if view is not None else None
        saved_path = attr(song, "file_path", None)
        name = attr(song, "name", None)
        # The path is reported exactly or explicitly marked truncated. It is not a disposable-set grant.
        path_is_string = isinstance(saved_path, str)
        try:
            import Live
        except ImportError:
            Live = None
        clip_module = attr(Live, "Clip", None) if Live is not None else None
        clip_class = attr(clip_module, "Clip", None) if clip_module is not None else None
        note_class = attr(clip_module, "MidiNoteSpecification", None) if clip_module is not None else None
        groove_module = attr(Live, "Groove", None) if Live is not None else None
        groove_class = attr(groove_module, "Groove", None) if groove_module is not None else None
        pool_module = attr(Live, "GroovePool", None) if Live is not None else None
        pool_class = attr(pool_module, "GroovePool", None) if pool_module is not None else None
        groove_pool = attr(song, "groove_pool", None)
        grooves = attr(groove_pool, "grooves", None) if groove_pool is not None else None
        groove_values = []
        groove_count = len(grooves) if grooves is not None else None
        for index in range(min(groove_count or 0, 32)):
            groove = grooves[index]
            native_pointer = attr(groove, "_live_ptr", None)
            groove_values.append({"id": self.identifier(groove, "groove"),
                                  "nativePointer": str(native_pointer) if isinstance(native_pointer, int) else None,
                                  "fields": {field: api_value(groove, field) for field in GROOVE_API_FIELDS}})
        return {
            "connectionId": self.connection_id, "sessionId": self._session_id,
            "hostVersion": self.version(), "pythonVersion": sys.version[:128],
            "identity": {"savedPath": saved_path[:4096] if path_is_string else None,
                         "savedPathReadable": path_is_string,
                         "savedPathTruncated": bool(path_is_string and len(saved_path) > 4096),
                         "name": name[:256] if isinstance(name, str) else None,
                         "verifiedDisposable": False},
            "song": {"fields": {field: api_member(song, field) for field in ("file_path", "name", "groove_pool", "groove_amount")},
                     "grooveValues": {field: api_value(song, field) for field in ("groove_amount", "global_amount", "default_groove")}},
            "selectedTrack": None if selected is None else {
                "id": self.identifier(selected, "track"), "name": label(attr(selected, "name")),
                "isMidiTrack": attr(selected, "has_midi_input", None),
                "isFrozen": attr(selected, "is_frozen", None),
                "methods": {method: api_member(selected, method) for method in TRACK_API_METHODS}},
            "liveModulePresent": Live is not None,
            "clipClass": api_class(clip_class, CLIP_API_METHODS, CLIP_API_FIELDS),
            "midiNoteSpecification": api_class(note_class, (), NOTE_API_FIELDS),
            "grooveClass": api_class(groove_class, (), GROOVE_API_FIELDS),
            "groovePoolClass": api_class(pool_class, (), GROOVE_POOL_API_FIELDS),
            "groovePool": {"present": groove_pool is not None,
                           "fields": {field: api_value(groove_pool, field) for field in GROOVE_POOL_API_FIELDS},
                           "grooveCount": groove_count, "truncated": bool(groove_count and groove_count > 32),
                           "grooves": groove_values},
            "coverage": "read-only presence and Python signatures; no native operation invoked or verified",
            "nativeEditing": False,
        }

    def inspect_selection_api(self):
        """Read-only host introspection for selection and transport members. Nothing is invoked or set."""
        song = self.song()
        view = attr(song, "view", None)
        selected = attr(view, "selected_track", None) if view is not None else None
        view_members = {name: selection_member(view, name) for name in SONG_VIEW_SELECTION_MEMBERS}
        candidates_present = [name for name in TIME_SELECTION_CANDIDATES if view_members[name]["present"]]
        if candidates_present:
            reason = "candidate present but unverified: " + ", ".join(candidates_present)
        else:
            reason = "no arrangement time-selection member found among candidates"
        loop_enabled = attr(song, "loop", None)
        loop_enabled = loop_enabled if isinstance(loop_enabled, bool) else None
        loop_start = number(attr(song, "loop_start"))
        loop_length = number(attr(song, "loop_length"))
        return {
            "connectionId": self.connection_id, "sessionId": self._session_id, "hostVersion": self.version(),
            "coverage": "read-only presence of selection and transport members; nothing invoked, no time selection verified",
            "timeSelection": {"verified": False, "reason": reason, "candidatesPresent": candidates_present},
            "loopBrace": {"readable": loop_enabled is not None and loop_start is not None and loop_length is not None,
                          "loopEnabled": loop_enabled, "loopStartBeat": loop_start, "loopLengthBeats": loop_length},
            "selectedTrack": None if selected is None else {"id": self.identifier(selected, "track"), "name": label(attr(selected, "name"))},
            "songViewMembers": view_members,
            "songMembers": {name: selection_member(song, name) for name in SONG_TRANSPORT_MEMBERS},
            "songViewPublicNames": public_names(view),
            "songPublicNames": public_names(song),
        }

    def handle(self, request):
        if request["method"] == "handshake":
            return self.handshake()
        if request["method"] == "read_session":
            return self.snapshot()
        if request["method"] == "inspect_native_api":
            return self.inspect_native_api()
        if request["method"] == "inspect_selection_api":
            return self.inspect_selection_api()
        if request["method"] in ("native_test_create", "native_test_status", "native_test_restore") and self.native_test is not None:
            return self.native_test.handle(request["method"], request["params"])
        if request["method"].startswith("native_passage_") and self.native_passage is not None:
            return self.native_passage.handle(request["method"], request["params"])
        raise ProtocolError("UNSUPPORTED_METHOD", "Method is unavailable.", 403)
