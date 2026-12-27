#!/usr/bin/env python3
"""Transparent PTY proxy that suppresses completed notifications for managed workers.

Rewrites OSC 7501 state=done to state=idle (root record) or state=clear (child id)
and drops OSC 777 notify / non-progress OSC 9 desktop notifications while passing
state=blocked, working, error, idle, clear, OSC 7501;? queries, and all other terminal
traffic through untouched. Stops suppressing once the worker's taken_over marker exists.
"""

from __future__ import annotations

import contextlib
import errno
import fcntl
import os
import re
import selectors
import signal
import struct
import sys
import termios
import tty
from collections.abc import Callable

MAX_OSC_BYTES = 8192
MAX_WRITE_BUFFER = 256 * 1024

_KEY_RE = re.compile(r"^[a-z]+$")
_VAL_RE = re.compile(r"^[A-Za-z0-9_.,+/=-]*$")
_APP_RE = re.compile(r"^[A-Za-z0-9_.+-]{1,32}$")
_ID_SEG_RE = re.compile(r"^[A-Za-z0-9_.+-]{1,32}$")
_TARGET_OSCS = frozenset({b"7501", b"777", b"9"})


def _valid_osc7501_id(value: str) -> bool:
    if not value or len(value) > 128:
        return False
    segments = value.split("/")
    if len(segments) > 8:
        return False
    return all(_ID_SEG_RE.match(seg) for seg in segments)


class OscFilter:
    """Streaming byte filter for OSC 7501 / 777 / 9 terminal sequences."""

    _NORMAL = 0
    _ESC = 1
    _OSC_PREFIX = 2
    _OSC_BODY = 3
    _OSC_BODY_ESC = 4
    _OSC_PASSTHROUGH = 5
    _OSC_PASSTHROUGH_ESC = 6

    def __init__(self, is_taken_over: Callable[[], bool] | None = None) -> None:
        self._is_taken_over = is_taken_over or (lambda: False)
        self._state = self._NORMAL
        self._prefix = bytearray()
        self._code = b""
        self._body = bytearray()

    def _taken_over(self) -> bool:
        try:
            return bool(self._is_taken_over())
        except OSError:
            return False

    def _rewrite_osc7501(self, body: bytes, term: bytes) -> bytes:
        raw = b"\x1b]7501;" + body + term
        try:
            text = body.decode("ascii")
        except UnicodeDecodeError:
            return raw

        if text.strip().startswith("?"):
            return raw

        state: str | None = None
        rec_id: str | None = None
        app: str | None = None
        for part in text.split(":"):
            if "=" not in part:
                continue
            key, val = part.split("=", 1)
            key = key.strip()
            val = val.strip()
            if not _KEY_RE.match(key) or not _VAL_RE.match(val):
                continue
            if key == "state":
                state = val
            elif key == "id":
                rec_id = val
            elif key == "app":
                app = val

        if state != "done" or self._taken_over():
            return raw

        if rec_id is not None:
            if not _valid_osc7501_id(rec_id):
                return raw
            return b"\x1b]7501;state=clear:id=" + rec_id.encode("ascii") + term

        if app is not None and _APP_RE.match(app):
            return b"\x1b]7501;state=idle:app=" + app.encode("ascii") + term
        return b"\x1b]7501;state=idle" + term

    def _handle_osc(self, code: bytes, body: bytes, term: bytes) -> bytes:
        if code == b"7501":
            return self._rewrite_osc7501(body, term)
        raw = b"\x1b]" + code + b";" + body + term
        if code == b"777":
            head = body.split(b";", 1)[0].strip().lower()
            if head == b"notify" and not self._taken_over():
                return b""
            return raw
        if code == b"9":
            # Preserve ConEmu / Ghostty / Rex OSC 9;4 progress reports.
            if body == b"4" or body.startswith(b"4;"):
                return raw
            if not self._taken_over():
                return b""
            return raw
        return raw

    def feed(self, chunk: bytes) -> bytes:
        if not chunk:
            return b""

        out = bytearray()
        n = len(chunk)
        i = 0

        while i < n:
            st = self._state

            if st == self._NORMAL:
                esc_idx = chunk.find(0x1B, i)
                if esc_idx < 0:
                    out.extend(chunk[i:])
                    break
                if esc_idx > i:
                    out.extend(chunk[i:esc_idx])
                self._state = self._ESC
                i = esc_idx + 1
                continue

            if st == self._OSC_PASSTHROUGH:
                bel_idx = chunk.find(0x07, i)
                esc_idx = chunk.find(0x1B, i)
                if bel_idx < 0 and esc_idx < 0:
                    out.extend(chunk[i:])
                    break
                if bel_idx >= 0 and (esc_idx < 0 or bel_idx < esc_idx):
                    out.extend(chunk[i : bel_idx + 1])
                    self._state = self._NORMAL
                    i = bel_idx + 1
                else:
                    if esc_idx > i:
                        out.extend(chunk[i:esc_idx])
                    self._state = self._OSC_PASSTHROUGH_ESC
                    i = esc_idx + 1
                continue

            b = chunk[i]
            i += 1

            if st == self._ESC:
                if b == 0x5D:  # ']'
                    self._prefix.clear()
                    self._state = self._OSC_PREFIX
                elif b == 0x1B:
                    out.append(0x1B)
                else:
                    out.append(0x1B)
                    out.append(b)
                    self._state = self._NORMAL
                continue

            if st == self._OSC_PREFIX:
                if 0x30 <= b <= 0x39 and len(self._prefix) < 8:
                    self._prefix.append(b)
                elif b == 0x3B:  # ';'
                    code = bytes(self._prefix)
                    self._prefix.clear()
                    if code in _TARGET_OSCS:
                        self._code = code
                        self._body.clear()
                        self._state = self._OSC_BODY
                    else:
                        out.extend(b"\x1b]")
                        out.extend(code)
                        out.append(0x3B)
                        self._state = self._OSC_PASSTHROUGH
                else:
                    out.extend(b"\x1b]")
                    out.extend(self._prefix)
                    self._prefix.clear()
                    if b == 0x1B:
                        self._state = self._ESC
                    else:
                        out.append(b)
                        self._state = self._NORMAL
                continue

            if st == self._OSC_BODY:
                if b == 0x07:
                    out.extend(self._handle_osc(self._code, bytes(self._body), b"\x07"))
                    self._body.clear()
                    self._code = b""
                    self._state = self._NORMAL
                elif b == 0x1B:
                    self._state = self._OSC_BODY_ESC
                else:
                    self._body.append(b)
                    if len(self._body) > MAX_OSC_BYTES:
                        out.extend(b"\x1b]")
                        out.extend(self._code)
                        out.append(0x3B)
                        out.extend(self._body)
                        self._body.clear()
                        self._code = b""
                        self._state = self._OSC_PASSTHROUGH
                continue

            if st == self._OSC_BODY_ESC:
                if b == 0x5C:  # '\'
                    out.extend(self._handle_osc(self._code, bytes(self._body), b"\x1b\\"))
                    self._body.clear()
                    self._code = b""
                    self._state = self._NORMAL
                elif b == 0x5D:  # ']' starts a new OSC
                    out.extend(b"\x1b]")
                    out.extend(self._code)
                    out.append(0x3B)
                    out.extend(self._body)
                    self._body.clear()
                    self._code = b""
                    self._prefix.clear()
                    self._state = self._OSC_PREFIX
                elif b == 0x1B:
                    out.extend(b"\x1b]")
                    out.extend(self._code)
                    out.append(0x3B)
                    out.extend(self._body)
                    out.append(0x1B)
                    self._body.clear()
                    self._code = b""
                    self._state = self._ESC
                else:
                    out.extend(b"\x1b]")
                    out.extend(self._code)
                    out.append(0x3B)
                    out.extend(self._body)
                    out.append(0x1B)
                    out.append(b)
                    self._body.clear()
                    self._code = b""
                    self._state = self._NORMAL
                continue

            if st == self._OSC_PASSTHROUGH_ESC:
                if b == 0x5C:  # '\'
                    out.extend(b"\x1b\\")
                    self._state = self._NORMAL
                elif b == 0x5D:  # ']' starts a new OSC
                    self._prefix.clear()
                    self._state = self._OSC_PREFIX
                elif b == 0x1B:
                    out.append(0x1B)
                    self._state = self._ESC
                else:
                    out.append(0x1B)
                    out.append(b)
                    self._state = self._NORMAL
                continue

        return bytes(out)

    def flush(self) -> bytes:
        st = self._state
        self._state = self._NORMAL
        if st == self._ESC or st == self._OSC_PASSTHROUGH_ESC:
            return b"\x1b"
        if st == self._OSC_PREFIX:
            data = b"\x1b]" + bytes(self._prefix)
            self._prefix.clear()
            return data
        if st == self._OSC_BODY:
            data = b"\x1b]" + self._code + b";" + bytes(self._body)
            self._body.clear()
            self._code = b""
            return data
        if st == self._OSC_BODY_ESC:
            data = b"\x1b]" + self._code + b";" + bytes(self._body) + b"\x1b"
            self._body.clear()
            self._code = b""
            return data
        return b""


def _copy_winsize(src_fd: int, dst_fd: int) -> None:
    try:
        buf = fcntl.ioctl(src_fd, termios.TIOCGWINSZ, struct.pack("HHHH", 0, 0, 0, 0))
        fcntl.ioctl(dst_fd, termios.TIOCSWINSZ, buf)
    except OSError:
        pass


def _set_pdeathsig_linux() -> None:
    if sys.platform != "linux":
        return
    with contextlib.suppress(OSError, AttributeError):
        import ctypes

        libc = ctypes.CDLL(None)
        # PR_SET_PDEATHSIG = 1
        libc.prctl(1, signal.SIGTERM)


def _parse_args(argv: list[str]) -> tuple[str | None, list[str]]:
    taken_over_path: str | None = None
    idx = 0
    while idx < len(argv):
        arg = argv[idx]
        if arg == "--":
            return taken_over_path, argv[idx + 1 :]
        if arg == "--taken-over" and idx + 1 < len(argv):
            taken_over_path = argv[idx + 1]
            idx += 2
            continue
        break
    return taken_over_path, argv[idx:]


def _write_all_blocking(fd: int, data: bytes) -> None:
    view = memoryview(data)
    written = 0
    while written < len(view):
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                break
            written += n
        except BlockingIOError:
            sel = selectors.DefaultSelector()
            try:
                sel.register(fd, selectors.EVENT_WRITE)
                sel.select(timeout=1.0)
            finally:
                sel.close()
        except OSError:
            break


def run_proxy(cmd: list[str], taken_over_path: str | None) -> int:
    if not cmd:
        sys.stderr.write("Usage: pty-filter.py [--taken-over <path>] -- <command> [args...]\n")
        return 2

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()

    # Non-interactive harnesses (piped stdio, test fakes) exec directly without a PTY.
    if not (os.isatty(stdin_fd) and os.isatty(stdout_fd)):
        os.execvp(cmd[0], cmd)

    old_tty = termios.tcgetattr(stdin_fd)
    master_fd, slave_fd = os.openpty()
    with contextlib.suppress(OSError, termios.error):
        termios.tcsetattr(slave_fd, termios.TCSANOW, old_tty)
    _copy_winsize(stdout_fd, slave_fd)

    child_pid = os.fork()
    if child_pid == 0:
        try:
            os.close(master_fd)
            os.setsid()
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            for sig in (
                signal.SIGWINCH,
                signal.SIGCHLD,
                signal.SIGTERM,
                signal.SIGINT,
                signal.SIGHUP,
                signal.SIGQUIT,
                signal.SIGPIPE,
            ):
                signal.signal(sig, signal.SIG_DFL)
            _set_pdeathsig_linux()
            os.execvp(cmd[0], cmd)
        except OSError as exc:
            try:
                os.write(2, f"pty-filter: failed to exec {cmd[0]}: {exc}\n".encode())
            except OSError:
                pass
            os._exit(127)

    os.close(slave_fd)

    wake_r, wake_w = os.pipe()
    os.set_blocking(wake_r, False)
    os.set_blocking(wake_w, False)
    os.set_blocking(master_fd, False)
    os.set_blocking(stdin_fd, False)
    os.set_blocking(stdout_fd, False)

    winch_pending = False
    chld_pending = True
    child_status: int | None = None

    def _on_winch(_signum: int, _frame: object) -> None:
        nonlocal winch_pending
        winch_pending = True

    def _on_chld(_signum: int, _frame: object) -> None:
        nonlocal chld_pending
        chld_pending = True

    def _on_forward_sig(signum: int, _frame: object) -> None:
        if child_status is not None:
            return
        with contextlib.suppress(ProcessLookupError, OSError):
            os.killpg(child_pid, signum)

    old_wakeup = signal.set_wakeup_fd(wake_w, warn_on_full_buffer=False)
    signal.signal(signal.SIGWINCH, _on_winch)
    signal.signal(signal.SIGCHLD, _on_chld)
    for fwd_sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGQUIT):
        signal.signal(fwd_sig, _on_forward_sig)

    is_taken_over = (lambda: os.path.exists(taken_over_path)) if taken_over_path else (lambda: False)
    osc_filter = OscFilter(is_taken_over)

    to_child = bytearray()
    to_outer = bytearray()
    stdin_open = True
    master_open = True
    outer_open = True

    def _drain_master() -> None:
        nonlocal master_open
        drained = 0
        while master_open and drained < MAX_WRITE_BUFFER:
            try:
                data = os.read(master_fd, 65536)
            except BlockingIOError:
                break
            except OSError:
                master_open = False
                break
            if not data:
                master_open = False
                break
            drained += len(data)
            if outer_open:
                filtered = osc_filter.feed(data)
                if filtered:
                    to_outer.extend(filtered)

    tty.setraw(stdin_fd)
    sel = selectors.DefaultSelector()

    def _update_interest() -> None:
        for fd in (stdin_fd, master_fd, stdout_fd):
            try:
                sel.unregister(fd)
            except KeyError:
                pass
        if stdin_open and master_open and len(to_child) < MAX_WRITE_BUFFER:
            sel.register(stdin_fd, selectors.EVENT_READ)
        if master_open:
            events = 0
            if not outer_open or len(to_outer) < MAX_WRITE_BUFFER:
                events |= selectors.EVENT_READ
            if to_child:
                events |= selectors.EVENT_WRITE
            if events:
                sel.register(master_fd, events)
        if outer_open and to_outer:
            sel.register(stdout_fd, selectors.EVENT_WRITE)

    sel.register(wake_r, selectors.EVENT_READ)

    try:
        while master_open or (outer_open and to_outer):
            if winch_pending:
                winch_pending = False
                _copy_winsize(stdout_fd, master_fd)
            if chld_pending and child_status is None:
                chld_pending = False
                try:
                    wpid, wstatus = os.waitpid(child_pid, os.WNOHANG)
                except ChildProcessError:
                    wpid, wstatus = 0, 0
                if wpid == child_pid:
                    child_status = wstatus
                    _drain_master()
                    master_open = False
                    if outer_open:
                        tail = osc_filter.flush()
                        if tail:
                            to_outer.extend(tail)
                    continue

            _update_interest()
            ready = sel.select()
            for key, mask in ready:
                fd = key.fd
                if fd == wake_r:
                    try:
                        os.read(wake_r, 4096)
                    except OSError:
                        pass
                elif fd == stdin_fd and (mask & selectors.EVENT_READ):
                    try:
                        data = os.read(stdin_fd, 65536)
                    except BlockingIOError:
                        continue
                    except OSError:
                        stdin_open = False
                        continue
                    if not data:
                        stdin_open = False
                    else:
                        to_child.extend(data)
                elif fd == master_fd:
                    if mask & selectors.EVENT_READ:
                        try:
                            data = os.read(master_fd, 65536)
                        except BlockingIOError:
                            data = None
                        except OSError as exc:
                            if exc.errno == errno.EIO:
                                data = b""
                            else:
                                data = b""
                        if data == b"":
                            master_open = False
                            if outer_open:
                                tail = osc_filter.flush()
                                if tail:
                                    to_outer.extend(tail)
                        elif data and outer_open:
                            filtered = osc_filter.feed(data)
                            if filtered:
                                to_outer.extend(filtered)
                    if master_open and (mask & selectors.EVENT_WRITE) and to_child:
                        try:
                            n = os.write(master_fd, to_child)
                            del to_child[:n]
                        except BlockingIOError:
                            pass
                        except OSError:
                            master_open = False
                elif fd == stdout_fd and (mask & selectors.EVENT_WRITE) and to_outer:
                    try:
                        n = os.write(stdout_fd, to_outer)
                        del to_outer[:n]
                    except BlockingIOError:
                        pass
                    except OSError:
                        outer_open = False
                        to_outer.clear()

        if outer_open and to_outer:
            _write_all_blocking(stdout_fd, bytes(to_outer))
    finally:
        sel.close()
        signal.set_wakeup_fd(old_wakeup)
        os.close(wake_r)
        os.close(wake_w)
        os.close(master_fd)
        with contextlib.suppress(OSError):
            os.set_blocking(stdin_fd, True)
        with contextlib.suppress(OSError):
            os.set_blocking(stdout_fd, True)
        with contextlib.suppress(OSError, termios.error):
            termios.tcsetattr(stdin_fd, termios.TCSADRAIN, old_tty)

    if child_status is None:
        while True:
            try:
                _, child_status = os.waitpid(child_pid, 0)
                break
            except InterruptedError:
                continue

    for sig in (
        signal.SIGWINCH,
        signal.SIGCHLD,
        signal.SIGTERM,
        signal.SIGHUP,
        signal.SIGINT,
        signal.SIGQUIT,
    ):
        signal.signal(sig, signal.SIG_DFL)

    if os.WIFEXITED(child_status):
        return os.WEXITSTATUS(child_status)
    if os.WIFSIGNALED(child_status):
        return 128 + os.WTERMSIG(child_status)
    return 1


def main() -> None:
    taken_over_path, cmd = _parse_args(sys.argv[1:])
    sys.exit(run_proxy(cmd, taken_over_path))


if __name__ == "__main__":
    main()
