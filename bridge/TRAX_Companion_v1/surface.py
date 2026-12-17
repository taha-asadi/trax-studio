"""Live lifecycle and scheduler integration. Imported only inside Ableton."""
import json
import os
import secrets
import stat
import threading
import uuid
from pathlib import Path

from _Framework.ControlSurface import ControlSurface

from .protocol import RequestDispatcher, create_server
from .reader import SessionReader
from .native_test import NativeTest
from .native_passage import NativePassage


class TraxSurface(ControlSurface):
    def __init__(self, c_instance):
        super().__init__(c_instance)
        self._trax_closed = False
        self._trax_server = None
        self._trax_thread = None
        self._trax_dispatcher = RequestDispatcher()
        self._trax_connection_id = "live_" + uuid.uuid4().hex
        self._trax_credential = None
        temporary = None
        self._trax_reader = SessionReader(self.song, self.application, self._trax_connection_id)
        try:
            directory = Path.home() / ".trax" / "bridge-v1"
            # Refuse pre-existing symlinked settings paths, not an alternate way around permissions.
            for parent in (directory.parent, directory):
                if parent.is_symlink():
                    raise ValueError("Credential directory cannot be a symbolic link")
                parent.mkdir(mode=0o700, exist_ok=True)
                info = parent.stat()
                if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
                    raise ValueError("Credential directory must be private to the current user")
            credential = directory / "connection.json"
            self._trax_reader.native_test = NativeTest(self._trax_reader, directory / "native-test-grant.json", directory / "native-test-journal")
            self._trax_reader.native_passage = NativePassage(self._trax_reader, directory / "native-passage-grants", directory / "native-passage-journal")
            if credential.is_symlink():
                raise ValueError("Credential file cannot be a symbolic link")
            token = secrets.token_urlsafe(48)
            self._trax_server = create_server(token, self._trax_connection_id, self._trax_dispatcher)
            temporary = directory / ("connection-" + uuid.uuid4().hex + ".tmp")
            with os.fdopen(os.open(str(temporary), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as handle:
                json.dump({"version": 1, "host": "127.0.0.1", "port": self._trax_server.server_address[1], "token": token,
                           "connectionId": self._trax_connection_id}, handle)
            os.replace(str(temporary), str(credential))
            self._trax_credential = credential
            self._trax_thread = threading.Thread(target=self._trax_server.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True, name="TRAX-http")
            self._trax_thread.start()
            # This call originates on Live's thread. HTTP threads only enqueue bounded data.
            self.schedule_message(1, self._trax_tick)
            self.log_message("TRAX bridge started. Qualified native passages require explicit scoped desktop approval; desktop restart recovery retains exact native objects.")
        except Exception:
            if self._trax_server:
                if self._trax_thread and self._trax_thread.is_alive():
                    self._trax_server.shutdown()
                self._trax_server.server_close()
            self._remove_credential()
            if temporary:
                try:
                    temporary.unlink(missing_ok=True)
                except OSError:
                    pass
            self._trax_closed = True
            self.log_message("TRAX bridge could not start. Check private settings directory or loopback port availability.")

    def _trax_tick(self):
        if self._trax_closed:
            return
        self._trax_dispatcher.drain(self._trax_reader.handle, limit=2)
        if self._trax_reader.native_passage is not None:
            self._trax_reader.native_passage.tick()
        self.schedule_message(1, self._trax_tick)

    def disconnect(self):
        self._trax_closed = True
        if self._trax_reader.native_passage is not None:
            self._trax_reader.native_passage.close()
        self._trax_dispatcher.close()
        if self._trax_server and self._trax_thread and self._trax_thread.is_alive():
            # shutdown waits for the bounded HTTP loop; this build has no audio callback work.
            self._trax_server.shutdown()
            self._trax_server.server_close()
        self._remove_credential()
        super().disconnect()

    def _remove_credential(self):
        if self._trax_credential:
            try:
                value = json.loads(self._trax_credential.read_text())
                if value.get("connectionId") == self._trax_connection_id:
                    self._trax_credential.unlink()
            except (OSError, ValueError):
                pass
