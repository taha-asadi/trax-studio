"""Internal disposable-set proof only. No production edit capability or restart recovery."""
import hashlib
import json
import math
import os
import re
import stat
import time
import uuid
from pathlib import Path

from .protocol import ProtocolError
from .reader import attr

_OPERATION = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
_HASH = re.compile(r"^[a-f0-9]{64}$")
_MISSING = object()
_LIMITATIONS = [
    "Internal test on one explicitly granted saved disposable set only.",
    "Four fixed notes at beat 64; no production passage editing or audio verification.",
    "Standard note fields are observed; arbitrary expression edits are not detected.",
    "Inherited groove associations and exposed parameters are preserved at zero global amount; groove content is not fully observed.",
    "This disposable test is not a production guarantee of complete conflict detection.",
    "Native object ownership is memory-only; restart recovery is unavailable.",
]


def fail(code, message):
    raise ProtocolError(code, message, 409)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def no_symlinks(path):
    path = Path(path)
    if not path.is_absolute():
        fail("INVALID_TEST_PATH", "Test paths must be absolute.")
    for part in [*reversed(path.parents), path]:
        if part.is_symlink():
            fail("INVALID_TEST_PATH", "Symbolic links are not accepted for native test files.")
    return path


def read_private_json(path, maximum=131072):
    path = no_symlinks(path)
    descriptor = os.open(str(path), os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
            fail("INVALID_TEST_FILE", "Native test files must be regular files owned by this user with mode 0600.")
        if info.st_size > maximum:
            fail("INVALID_TEST_FILE", "Native test file exceeds its size bound.")
        content = handle.read(maximum + 1)
        after = os.fstat(handle.fileno())
        if len(content) > maximum or (info.st_size, info.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
            fail("INVALID_TEST_FILE", "Native test file changed while reading.")
    try:
        value = json.loads(content)
    except (ValueError, UnicodeDecodeError):
        fail("INVALID_TEST_FILE", "Native test file is not valid JSON.")
    if not isinstance(value, dict):
        fail("INVALID_TEST_FILE", "Native test file must contain an object.")
    return value


def saved_file_hash(path):
    path = no_symlinks(path)
    if str(path.resolve(strict=True)) != str(path) or path.suffix.lower() != ".als":
        fail("INVALID_GRANT", "The granted path must be a canonical saved Live set.")
    descriptor = os.open(str(path), os.O_RDONLY | os.O_NOFOLLOW)
    result = hashlib.sha256()
    with os.fdopen(descriptor, "rb") as handle:
        before = os.fstat(handle.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_uid != os.getuid() or not 0 < before.st_size <= 67108864:
            fail("INVALID_GRANT", "Saved set is not an owned bounded regular file.")
        total = 0
        while True:
            chunk = handle.read(1048576)
            if not chunk:
                break
            total += len(chunk)
            if total > 67108864:
                fail("INVALID_GRANT", "Saved set exceeds the native test bound.")
            result.update(chunk)
        after = os.fstat(handle.fileno())
        if (before.st_size, before.st_mtime_ns, before.st_ino) != (after.st_size, after.st_mtime_ns, after.st_ino):
            fail("INVALID_GRANT", "Saved set changed while verifying its baseline.")
    return result.hexdigest()


def scalar(obj, name, kind):
    value = attr(obj, name, None)
    if kind == "bool":
        valid = isinstance(value, bool)
    elif kind == "number":
        valid = isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
    else:
        valid = isinstance(value, str) and len(value) <= 256
    if not valid:
        fail("NATIVE_READ_UNAVAILABLE", "A required native test field could not be read.")
    return value


def pointer(obj):
    value = attr(obj, "_live_ptr", None)
    if isinstance(value, int) and not isinstance(value, bool):
        return str(value)
    # Test doubles and native versions without a pointer cannot get durable identity claims.
    return "python-object-" + str(id(obj))


class NativeTest:
    def __init__(self, reader, grant_path, journal_dir):
        self.reader = reader
        self.grant_path = Path(grant_path)
        self.journal_dir = Path(journal_dir)
        self._owned = {}

    def _journal_path(self, operation_id):
        if not isinstance(operation_id, str) or not _OPERATION.fullmatch(operation_id):
            fail("INVALID_REQUEST", "Native test operation ID is invalid.")
        return self.journal_dir / (operation_id + ".json")

    def _directory(self):
        no_symlinks(self.journal_dir)
        self.journal_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = self.journal_dir.stat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            fail("INVALID_TEST_FILE", "Native test journal directory must be owned and private (0700).")

    def _save(self, record):
        self._directory()
        path = self._journal_path(record["operationId"])
        no_symlinks(path)
        record["updatedAt"] = time.time()
        temporary = self.journal_dir / ("." + uuid.uuid4().hex + ".tmp")
        try:
            descriptor = os.open(str(temporary), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(descriptor, "w") as handle:
                json.dump(record, handle, sort_keys=True, allow_nan=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(str(temporary), str(path))
            directory = os.open(str(self.journal_dir), os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            if temporary.exists():
                temporary.unlink()

    def _load(self, operation_id):
        path = self._journal_path(operation_id)
        no_symlinks(path)
        if not path.exists():
            return None
        record = read_private_json(path)
        if record.get("operationId") != operation_id or record.get("version") != 1:
            fail("INVALID_TEST_FILE", "Native test journal identity is invalid.")
        return record

    def _context(self, session_id, record=None):
        song = self.reader.song()
        if not isinstance(session_id, str) or session_id != self.reader._session_id:
            fail("STALE_SESSION", "The native test session changed.")
        if record and (record["connectionId"] != self.reader.connection_id or record["sessionId"] != session_id):
            fail("STALE_CONNECTION", "Native test ownership belongs to another connection or session.")
        try:
            grant = read_private_json(self.grant_path, 16384)
            if set(grant) != {"version", "savedPath", "baselineSha256"} or type(grant["version"]) is not int or grant["version"] != 1:
                fail("INVALID_GRANT", "Native test grant fields are invalid.")
            saved_path, baseline = grant["savedPath"], grant["baselineSha256"]
            if not isinstance(saved_path, str) or not 1 <= len(saved_path) <= 4096 or not isinstance(baseline, str) or not _HASH.fullmatch(baseline):
                fail("INVALID_GRANT", "Native test grant identity is invalid.")
            if attr(song, "file_path", None) != saved_path:
                fail("WRONG_SAVED_SET", "The active saved set does not match the disposable test grant.")
            if record and (record["savedPath"] != saved_path or record["baselineSha256"] != baseline):
                fail("WRONG_SAVED_SET", "The native test grant changed after the operation began.")
            if saved_file_hash(saved_path) != baseline:
                fail("BASELINE_CHANGED", "The saved disposable set no longer matches its granted baseline.")
        except ProtocolError:
            raise
        except (OSError, ValueError):
            fail("INVALID_GRANT", "The local disposable test grant could not be verified.")
        if attr(song, "is_playing", None) is not False or attr(song, "record_mode", None) is not False or attr(song, "session_record", None) is not False:
            fail("TRANSPORT_ACTIVE", "Stop playback and all recording before the native test.")
        groove_context = self._groove_context(song)
        if record and ("baselineGrooveContext" not in record or digest(groove_context) != record.get("baselineGrooveFingerprint")):
            fail("GROOVE_CONTEXT_CHANGED", "The observed groove context changed or has no supported baseline. No further mutation was requested.")
        if groove_context["globalAmount"] != 0:
            fail("UNSUPPORTED_GROOVE_AMOUNT", "This internal proof requires an observed zero global groove amount.")
        return song, grant

    def _groove_context(self, song):
        global_amount = scalar(song, "groove_amount", "number")
        pool = attr(song, "groove_pool", None)
        grooves = attr(pool, "grooves", None) if pool is not None else None
        if grooves is None or len(grooves) > 32:
            fail("NATIVE_READ_UNAVAILABLE", "Complete bounded groove pool inspection is unavailable.")
        observed = []
        for index in range(len(grooves)):
            groove = grooves[index]
            native_pointer = attr(groove, "_live_ptr", None)
            base = attr(groove, "base", None)
            if not isinstance(native_pointer, int) or isinstance(native_pointer, bool) or native_pointer <= 0:
                fail("NATIVE_READ_UNAVAILABLE", "A native groove identity could not be read.")
            if not isinstance(base, int) or isinstance(base, bool):
                fail("NATIVE_READ_UNAVAILABLE", "The native groove base enum could not be read.")
            value = {"nativePointer": str(native_pointer), "name": scalar(groove, "name", "string"), "base": int(base)}
            for field in ("quantization_amount", "random_amount", "timing_amount", "velocity_amount"):
                value[field] = scalar(groove, field, "number")
            observed.append(value)
        if len({groove["nativePointer"] for groove in observed}) != len(observed):
            fail("NATIVE_READ_UNAVAILABLE", "The observed groove pool contains duplicate identities.")
        return {"globalAmount": global_amount, "grooves": observed}

    def _groove_association(self, clip, context):
        groove = attr(clip, "groove", _MISSING)
        if groove is _MISSING:
            fail("NATIVE_READ_UNAVAILABLE", "The native clip groove association could not be read.")
        has_groove = scalar(clip, "has_groove", "bool")
        if groove is None:
            return None, not has_groove
        native_pointer = attr(groove, "_live_ptr", None)
        if not isinstance(native_pointer, int) or isinstance(native_pointer, bool) or native_pointer <= 0:
            fail("NATIVE_READ_UNAVAILABLE", "The clip groove identity could not be read.")
        association = {"nativePointer": str(native_pointer), "name": scalar(groove, "name", "string")}
        known = any(entry["nativePointer"] == association["nativePointer"] and entry["name"] == association["name"] for entry in context["grooves"])
        return association, has_groove and known

    def _tracks(self, song):
        tracks = attr(song, "tracks", None)
        if tracks is None or len(tracks) > 128:
            fail("NATIVE_READ_UNAVAILABLE", "Track inspection is unavailable or exceeds the test bound.")
        return list(tracks)

    def _empty_track(self, song, track_id):
        target = None
        for track in self._tracks(song):
            clips, slots = attr(track, "arrangement_clips", None), attr(track, "clip_slots", None)
            if clips is None or slots is None or len(slots) > 256:
                fail("NATIVE_READ_UNAVAILABLE", "Complete clip occupancy is unavailable for this test.")
            if len(clips):
                fail("SET_NOT_EMPTY", "The internal native test requires an empty disposable set.")
            for slot in slots:
                if attr(slot, "has_clip", None) is not False:
                    fail("SET_NOT_EMPTY", "The internal native test requires empty Session slots.")
            if self.reader.identifier(track, "track") == track_id:
                target = track
        if target is None:
            fail("UNKNOWN_TRACK", "The selected track is not part of the current set.")
        if attr(target, "has_midi_input", None) is not True or attr(target, "is_frozen", None) is not False:
            fail("UNSUPPORTED_TRACK", "Native test requires an unfrozen MIDI track.")
        for method in ("create_midi_clip", "delete_clip"):
            if not callable(attr(target, method, None)):
                fail("UNSUPPORTED_API", "Required native test operations are unavailable.")
        return target

    def _readback(self, clip):
        read = attr(clip, "get_all_notes_extended", None)
        if not callable(read):
            fail("NATIVE_READ_UNAVAILABLE", "Native note readback is unavailable.")
        native_notes = read()
        if len(native_notes) > 128:
            fail("NATIVE_READ_UNAVAILABLE", "Native note readback exceeds the test bound.")
        notes = []
        for note in native_notes:
            note_id = attr(note, "note_id", None)
            if not isinstance(note_id, int) or isinstance(note_id, bool) or note_id < 0:
                fail("NATIVE_READ_UNAVAILABLE", "Native note ID is unavailable.")
            value = {"noteId": str(note_id)}
            for field in ("pitch", "start_time", "duration", "velocity", "probability", "velocity_deviation", "release_velocity"):
                value[field] = scalar(note, field, "number")
            value["mute"] = scalar(note, "mute", "bool")
            notes.append(value)
        if len({note["noteId"] for note in notes}) != len(notes):
            fail("NATIVE_READ_UNAVAILABLE", "Native note identities are not unique.")
        notes.sort(key=lambda note: (note["start_time"], note["pitch"], note["noteId"]))
        result = {"clipId": self.reader.identifier(clip, "clip"), "nativePointer": pointer(clip),
                  "name": scalar(clip, "name", "string"), "notes": notes}
        for field in ("start_time", "end_time", "start_marker", "end_marker", "loop_start", "loop_end"):
            result[field] = scalar(clip, field, "number")
        for field in ("looping", "muted", "is_midi_clip", "is_arrangement_clip", "has_envelopes", "has_groove"):
            result[field] = scalar(clip, field, "bool")
        result["grooveContext"] = self._groove_context(self.reader.song())
        result["grooveAssociation"], result["grooveAssociationValid"] = self._groove_association(clip, result["grooveContext"])
        result["grooveNone"] = result["grooveAssociation"] is None
        return result

    def _expected(self, readback, record):
        if any(readback[field] != expected for field, expected in {
            "start_time": 64., "end_time": 68., "start_marker": 0., "end_marker": 4.,
            "loop_start": 0., "loop_end": 4., "muted": False, "is_midi_clip": True,
            "is_arrangement_clip": True, "has_envelopes": False, "grooveAssociationValid": True,
        }.items()):
            return False
        if digest(readback["grooveContext"]) != record["baselineGrooveFingerprint"] or readback["grooveContext"]["globalAmount"] != 0:
            return False
        if readback["grooveAssociation"] != record["inheritedGrooveAssociation"]:
            return False
        expected = [{"pitch": pitch, "start_time": float(index), "duration": .5, "velocity": 80.,
                     "mute": False, "probability": 1., "velocity_deviation": 0., "release_velocity": 64.}
                    for index, pitch in enumerate((60, 64, 67, 72))]
        return [{key: value for key, value in note.items() if key != "noteId"} for note in readback["notes"]] == expected

    def _result(self, record):
        result = dict(record)
        result["retainedNativeReference"] = record["operationId"] in self._owned
        result["nativeEditing"] = False
        result["limitations"] = list(_LIMITATIONS)
        return result

    def _failed_after_start(self, record, exception):
        record["status"] = "unknown_completion"
        record["error"] = {"code": exception.code if isinstance(exception, ProtocolError) else "NATIVE_TEST_FAILED",
                           "message": str(exception) if isinstance(exception, ProtocolError) else "Native test did not complete. Do not retry the operation."}
        owned = self._owned.get(record["operationId"])
        if owned and record["phase"] != "restore_pending":
            try:
                record["readback"] = self._readback(owned["clip"])
                record["fingerprint"] = digest(record["readback"])
                record["status"] = "partial"
            except Exception:
                pass
        try:
            self._save(record)
        except Exception:
            record["journalPersistenceFailure"] = True
        return self._result(record)

    def create(self, params):
        operation_id = params["operationId"]
        existing = self._load(operation_id)
        if existing is not None:
            if existing.get("sessionId") != params["sessionId"] or existing.get("trackId") != params["trackId"]:
                fail("OPERATION_CONFLICT", "This operation ID already belongs to another test request.")
            return self._result(existing)
        song, grant = self._context(params["sessionId"])
        snapshot = self.reader.snapshot()
        if params["expectedRevision"] != snapshot["observedRevision"] or snapshot["truncated"]:
            fail("STALE_REVISION", "Read the current complete session before creating the test clip.")
        track = self._empty_track(song, params["trackId"])
        baseline_groove_context = self._groove_context(song)
        try:
            import Live
            specification = Live.Clip.MidiNoteSpecification
            notes = tuple(specification(pitch, float(index), .5, 80., False, 1., 0., 64.)
                          for index, pitch in enumerate((60, 64, 67, 72)))
        except Exception:
            fail("UNSUPPORTED_API", "Native note specification could not be constructed. No clip was created.")
        record = {"version": 1, "operationId": operation_id, "connectionId": self.reader.connection_id,
                  "sessionId": params["sessionId"], "trackId": params["trackId"],
                  "savedPath": grant["savedPath"], "baselineSha256": grant["baselineSha256"],
                  "baselineRevision": snapshot["observedRevision"], "phase": "create_pending", "status": "pending",
                  "baselineGrooveContext": baseline_groove_context,
                  "baselineGrooveFingerprint": digest(baseline_groove_context)}
        self._save(record)
        try:
            self._context(params["sessionId"], record)
            clip = track.create_midi_clip(64., 4.)
            if clip is None:
                fail("UNKNOWN_NATIVE_OBJECT", "Native creation returned no owned clip object.")
            self._owned[operation_id] = {"track": track, "clip": clip, "pointer": pointer(clip)}
            record.update({"nativePointer": pointer(clip), "clipId": self.reader.identifier(clip, "clip"), "phase": "clip_created"})
            self._save(record)
            association, association_valid = self._groove_association(clip, baseline_groove_context)
            record["inheritedGrooveAssociation"] = association
            record["grooveHandling"] = "Inherited association preserved. No groove property was written."
            self._save(record)
            if not association_valid:
                fail("GROOVE_ASSOCIATION_UNSUPPORTED", "The inherited clip groove is not a fully observed pool association.")
            self._context(params["sessionId"], record)
            clip.name = "TRAX native test " + operation_id
            record["phase"] = "clip_named"
            self._save(record)
            self._context(params["sessionId"], record)
            record["phase"] = "notes_pending"
            self._save(record)
            clip.add_new_notes(notes)
            record["readback"] = self._readback(clip)
            record["fingerprint"] = digest(record["readback"])
            record["plannedSemanticsMatch"] = self._expected(record["readback"], record)
            record["phase"] = "readback_complete"
            record["status"] = "verified" if record["plannedSemanticsMatch"] else "partial"
            if not record["plannedSemanticsMatch"]:
                record["error"] = {"code": "READBACK_MISMATCH", "message": "Actual clip data differs from the fixed test specification."}
            self._save(record)
            return self._result(record)
        except Exception as exception:
            return self._failed_after_start(record, exception)

    def restore(self, params):
        record = self._load(params["operationId"])
        if record is None:
            fail("UNKNOWN_OPERATION", "No native test journal exists for this operation.")
        song, _ = self._context(params["sessionId"], record)
        if record["status"] == "restored":
            return self._result(record)
        owned = self._owned.get(params["operationId"])
        if owned is None:
            fail("OWNERSHIP_LOST", "Native object ownership is unavailable. Restart recovery is not supported.")
        if record["status"] not in ("verified", "partial") or "fingerprint" not in record:
            fail("UNKNOWN_COMPLETION", "No verified native checkpoint is available for targeted restoration.")
        tracks = self._tracks(song)
        if not any(pointer(track) == pointer(owned["track"]) for track in tracks):
            fail("RECOVERY_CONFLICT", "The owned track is no longer present.")
        clips = attr(owned["track"], "arrangement_clips", None)
        if clips is None or not any(pointer(clip) == owned["pointer"] for clip in clips):
            fail("RECOVERY_CONFLICT", "The owned native clip is no longer present.")
        current = self._readback(owned["clip"])
        if digest(current) != record["fingerprint"]:
            fail("RECOVERY_CONFLICT", "The owned clip changed. Targeted restoration was refused.")
        if current["has_envelopes"] or not current["grooveAssociationValid"]:
            fail("UNSUPPORTED_RECOVERY", "The unchanged owned clip contains envelopes or an unverified groove association.")
        record["phase"] = "restore_pending"
        record["status"] = "restoring"
        self._save(record)
        try:
            self._context(params["sessionId"], record)
            owned["track"].delete_clip(owned["clip"])
            if any(pointer(clip) == owned["pointer"] for clip in owned["track"].arrangement_clips):
                fail("RESTORE_UNVERIFIED", "The owned native clip is still present.")
            record["restoredGrooveContext"] = self._groove_context(self.reader.song())
            if digest(record["restoredGrooveContext"]) != record["baselineGrooveFingerprint"]:
                fail("RESTORE_CONTEXT_CHANGED", "The clip was removed but the observed groove context changed. Preservation is not verified.")
            self._context(params["sessionId"], record)
            record["phase"] = "restore_complete"
            record["status"] = "restored"
            record["restoredRevision"] = self.reader.snapshot()["observedRevision"]
            self._save(record)
            del self._owned[params["operationId"]]
            return self._result(record)
        except Exception as exception:
            return self._failed_after_start(record, exception)

    def handle(self, method, params):
        fields = {"native_test_create": {"operationId", "sessionId", "expectedRevision", "trackId"},
                  "native_test_status": {"operationId"}, "native_test_restore": {"operationId", "sessionId"}}
        if method not in fields:
            fail("UNSUPPORTED_METHOD", "Unknown internal native test method.")
        if not isinstance(params, dict) or set(params) != fields[method]:
            fail("INVALID_REQUEST", "Internal native test parameters are invalid.")
        self._journal_path(params["operationId"])
        for name, value in params.items():
            if not isinstance(value, str) or len(value) > 128:
                fail("INVALID_REQUEST", "Internal native test identifiers are invalid.")
        if method == "native_test_create":
            if not _HASH.fullmatch(params["expectedRevision"]):
                fail("INVALID_REQUEST", "Native test revision is invalid.")
            return self.create(params)
        if method == "native_test_restore":
            return self.restore(params)
        record = self._load(params["operationId"])
        if record is None:
            self.reader.song()
            return {"connectionId": self.reader.connection_id, "sessionId": self.reader._session_id,
                    "operationId": params["operationId"], "status": "not_found", "nativeEditing": False,
                    "retainedNativeReference": False, "limitations": list(_LIMITATIONS)}
        return self._result(record)
