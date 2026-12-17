"""Small authenticated loopback transport; never accesses Live from HTTP threads."""
import hmac
import json
import queue
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

PROTOCOL_VERSION = 1
MAX_BODY_BYTES = 8192
MAX_RESPONSE_BYTES = 8388608
MAX_QUEUE = 8
READ_METHODS = frozenset(("handshake", "read_session", "inspect_native_api", "inspect_selection_api"))
TEST_FIELDS = {
    "native_test_create": {"operationId", "sessionId", "expectedRevision", "trackId"},
    "native_test_status": {"operationId"},
    "native_test_restore": {"operationId", "sessionId"},
}
PASSAGE_FIELDS = {
    "native_passage_observe": set(),
    "native_passage_apply": {"taskId", "operationId", "grantId", "sessionId", "expectedRevision", "trackId", "sourceClipId", "destinationBeat"},
    "native_passage_status": {"operationId"},
    "native_passage_restore": {"operationId", "sessionId"},
    "native_passage_audition": {"taskId", "sessionId", "startBeat", "endBeat"},
    "native_passage_source_audition": {"scopeId", "sessionId", "startBeat", "endBeat"},
    "native_passage_stop": {"taskId", "sessionId"},
    "native_passage_playback_status": {"taskId", "sessionId"},
}
METHODS = READ_METHODS | frozenset(TEST_FIELDS) | frozenset(PASSAGE_FIELDS)
CLIENT_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,80}$")


class ProtocolError(Exception):
    def __init__(self, code, message, status=400):
        super().__init__(message)
        self.code = code
        self.status = status


def validate_request(value, connection_id):
    if not isinstance(value, dict) or set(value) != {"version", "id", "clientId", "connectionId", "method", "params"}:
        raise ProtocolError("INVALID_REQUEST", "Request fields are invalid.")
    if value["version"] != PROTOCOL_VERSION or isinstance(value["version"], bool):
        raise ProtocolError("PROTOCOL_MISMATCH", "Protocol version is unsupported.")
    for field in ("id", "clientId"):
        if not isinstance(value[field], str) or not CLIENT_PATTERN.fullmatch(value[field]):
            raise ProtocolError("INVALID_REQUEST", "Request identity is invalid.")
    if value["connectionId"] != connection_id:
        raise ProtocolError("STALE_CONNECTION", "Reconnect before reading this host.", 409)
    if value["method"] not in METHODS:
        raise ProtocolError("UNSUPPORTED_METHOD", "Only fixed inspection and explicitly scoped native passage methods are available.", 403)
    if value["method"] in READ_METHODS and value["params"] != {}:
        raise ProtocolError("INVALID_REQUEST", "This method accepts no parameters.")
    if value["method"] in TEST_FIELDS:
        params = value["params"]
        if not isinstance(params, dict) or set(params) != TEST_FIELDS[value["method"]] or any(not isinstance(v, str) or not CLIENT_PATTERN.fullmatch(v) for v in params.values()):
            raise ProtocolError("INVALID_REQUEST", "Disposable test parameters are invalid.")
    if value["method"] in PASSAGE_FIELDS:
        # Import lazily to avoid a protocol/implementation module cycle.
        from .native_passage import validate_params
        validate_params(value["method"], value["params"])
    return value


class PendingRequest:
    def __init__(self, request, timeout=2.0):
        self.request = request
        self.deadline = time.monotonic() + timeout
        self.done = threading.Event()
        self.result = None
        self.error = None
        self.cancelled = False


class RequestDispatcher:
    """drain must only be called by the Live control-surface scheduler."""
    def __init__(self, capacity=MAX_QUEUE):
        self.queue = queue.Queue(maxsize=capacity)
        self.closed = False

    def submit(self, request):
        if self.closed:
            raise ProtocolError("DISCONNECTED", "Bridge is disconnected.", 503)
        # Production passage reads include bounded saved XML and complete native
        # readback. The measured first cold observation can exceed two seconds.
        timeout = 4.0 if request.get("method", "").startswith("native_passage_") else 2.0
        pending = PendingRequest(request, timeout=timeout)
        try:
            self.queue.put_nowait(pending)
        except queue.Full:
            raise ProtocolError("BUSY", "Bridge request queue is full.", 429)
        if not pending.done.wait(timeout):
            pending.cancelled = True
            raise ProtocolError("HOST_TIMEOUT", "Live did not respond in time. Reconcile the operation by its original ID before any retry.", 504)
        if pending.error:
            raise pending.error
        return pending.result

    def drain(self, handler, limit=2):
        for _ in range(limit):
            try:
                pending = self.queue.get_nowait()
            except queue.Empty:
                return
            if pending.cancelled or time.monotonic() > pending.deadline:
                pending.error = ProtocolError("HOST_TIMEOUT", "Request expired before dispatch.", 504)
            else:
                try:
                    pending.result = handler(pending.request)
                except ProtocolError as exc:
                    pending.error = exc
                except Exception:
                    # Native exceptions may contain set names/paths; keep them out of network/logs.
                    pending.error = ProtocolError("HOST_READ_FAILED", "Live request failed. Reconcile the operation by its original ID before any retry.", 503)
            pending.done.set()
            self.queue.task_done()

    def close(self):
        self.closed = True
        while True:
            try:
                pending = self.queue.get_nowait()
            except queue.Empty:
                break
            pending.error = ProtocolError("DISCONNECTED", "Bridge is disconnected.", 503)
            pending.done.set()
            self.queue.task_done()


def create_server(token, connection_id, dispatcher, port=47831):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"
        server_version = "TRAX"
        sys_version = ""

        def setup(self):
            self.request.settimeout(2.5)
            super().setup()

        def log_message(self, *_args):
            pass

        def send_json(self, status, value):
            payload = json.dumps(value, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode("utf-8")
            if len(payload) > MAX_RESPONSE_BYTES:
                status = 503
                payload = b'{"ok":false,"error":{"code":"READ_LIMIT","message":"Session exceeds bounded read capacity."}}'
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            try:
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def reject(self, error):
            self.send_json(error.status, {"ok": False, "error": {"code": error.code, "message": str(error)}})

        def do_GET(self):
            self.reject(ProtocolError("UNAUTHORIZED", "Authenticated POST requests are required.", 401))

        def do_OPTIONS(self):
            self.reject(ProtocolError("UNAUTHORIZED", "Browser origins are not allowed.", 401))

        def do_POST(self):
            try:
                # An Origin header is rejected even with the token: renderer/web pages are not clients.
                if self.headers.get("Origin") is not None or self.headers.get("Sec-Fetch-Site") is not None:
                    raise ProtocolError("UNAUTHORIZED", "Browser origins are not allowed.", 401)
                supplied = self.headers.get("Authorization", "")
                if not hmac.compare_digest(supplied, "Bearer " + token):
                    raise ProtocolError("UNAUTHORIZED", "Authentication is required.", 401)
                if self.path != "/v1/request":
                    raise ProtocolError("NOT_FOUND", "Unknown endpoint.", 404)
                expected_host = "127.0.0.1:" + str(self.server.server_address[1])
                if self.headers.get("Host") != expected_host:
                    raise ProtocolError("INVALID_HOST", "Only the exact loopback host is accepted.", 400)
                if self.headers.get("Transfer-Encoding") is not None:
                    raise ProtocolError("INVALID_REQUEST", "Chunked requests are unsupported.")
                if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
                    raise ProtocolError("INVALID_REQUEST", "Expected application/json.")
                try:
                    size = int(self.headers.get("Content-Length", "-1"))
                except ValueError:
                    size = -1
                if size < 1 or size > MAX_BODY_BYTES:
                    raise ProtocolError("REQUEST_LIMIT", "Request body size is invalid.", 413)
                raw = self.rfile.read(size)
                if len(raw) != size:
                    raise ProtocolError("INVALID_REQUEST", "Incomplete body.")
                try:
                    value = json.loads(raw.decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    raise ProtocolError("INVALID_REQUEST", "Invalid JSON.")
                request = validate_request(value, connection_id)
                result = dispatcher.submit(request)
                self.send_json(200, {"ok": True, "version": PROTOCOL_VERSION, "id": request["id"], "connectionId": connection_id, "result": result})
            except ProtocolError as exc:
                self.reject(exc)
            except (TimeoutError, OSError):
                pass
            except Exception:
                self.reject(ProtocolError("INVALID_REQUEST", "Request was rejected."))

    # Serial HTTP servicing bounds thread count and active clients. Live work remains on its scheduler.
    server = HTTPServer(("127.0.0.1", port), Handler)
    server.timeout = 0.25
    return server
