"""Synthetic transport-only fixture. Never imports Live or the control surface."""
import json
import os
import pathlib
import secrets
import sys
import threading
import time
from types import SimpleNamespace
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from TRAX_Companion_v1.protocol import create_server, RequestDispatcher
from TRAX_Companion_v1.reader import SessionReader
path = pathlib.Path(sys.argv[1])
connection = "live_transport_fixture"
token = secrets.token_urlsafe(48)
dispatcher = RequestDispatcher()
song = SimpleNamespace(tracks=[], tempo=126., signature_numerator=4, signature_denominator=4, is_playing=False, record_mode=False, loop_start=0., loop_length=32.)
app = SimpleNamespace(get_major_version=lambda: 0, get_minor_version=lambda: 0, get_bugfix_version=lambda: 0)
reader = SessionReader(lambda: song, lambda: app, connection)
server = create_server(token, connection, dispatcher, port=0)
with os.fdopen(os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as handle:
    json.dump({"version": 1, "host": "127.0.0.1", "port": server.server_address[1], "token": token, "connectionId": connection}, handle)
threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .01}, daemon=True).start()
stop = threading.Event()
threading.Thread(target=lambda: (sys.stdin.readline(), stop.set()), daemon=True).start()
print("READY_SYNTHETIC_TRANSPORT", flush=True)
while not stop.is_set():
    dispatcher.drain(reader.handle)
    time.sleep(.005)
dispatcher.close()
server.shutdown()
server.server_close()
path.unlink(missing_ok=True)
