import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PTY_FILTER_PATH = join(REPO_ROOT, "bin", "pty-filter.py");

function runPython(
  script: string,
  args: readonly string[] = [],
  env?: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "python3",
      ["-B", "-c", script, ...args],
      {
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
        env: env ?? process.env,
      },
      (error, stdout, stderr) => {
        if (error && (error.killed || typeof error.code !== "number")) {
          reject(error);
          return;
        }
        resolvePromise({
          code: typeof error?.code === "number" ? error.code : 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "rex-agents-pty-filter-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("bin/pty-filter.py OscFilter", () => {
  it("rewrites OSC 7501 done, drops OSC 777/9 notifications, preserves blocked/error/progress, and handles arbitrary chunk splits", async () => {
    const script = `
import importlib.util, json, sys

spec = importlib.util.spec_from_file_location("pty_filter", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
OscFilter = mod.OscFilter

def run_split(payload: bytes, chunk_size: int, taken_over: bool = False) -> bytes:
    f = OscFilter(lambda: taken_over)
    out = bytearray()
    for i in range(0, len(payload), chunk_size):
        out.extend(f.feed(payload[i:i + chunk_size]))
    out.extend(f.flush())
    return bytes(out)

cases = [
    # Root done with app + msg -> idle keeping app, preserving ST or BEL
    (b"\\x1b]7501;state=done:app=codex:msg=RG9uZQ==\\x1b\\\\", b"\\x1b]7501;state=idle:app=codex\\x1b\\\\"),
    (b"\\x1b]7501;state=done:app=claude-code\\x07", b"\\x1b]7501;state=idle:app=claude-code\\x07"),
    (b"\\x1b]7501; state = done : msg = Zm9v \\x1b\\\\", b"\\x1b]7501;state=idle\\x1b\\\\"),
    # Child id done -> clear only that child id
    (b"\\x1b]7501;state=done:id=xcgu4ajnh:app=claude-code:title=VGFzaw==\\x1b\\\\", b"\\x1b]7501;state=clear:id=xcgu4ajnh\\x1b\\\\"),
    (b"\\x1b]7501;id=build/test:state=done\\x07", b"\\x1b]7501;state=clear:id=build/test\\x07"),
    # Invalid id with done stays untouched (terminal ignores malformed id per spec)
    (b"\\x1b]7501;id=bad//id:state=done\\x1b\\\\", b"\\x1b]7501;id=bad//id:state=done\\x1b\\\\"),
    # Repeated state key: last value wins
    (b"\\x1b]7501;state=working:state=done:app=pi\\x1b\\\\", b"\\x1b]7501;state=idle:app=pi\\x1b\\\\"),
    (b"\\x1b]7501;state=done:state=blocked:kind=permission:app=pi\\x1b\\\\", b"\\x1b]7501;state=done:state=blocked:kind=permission:app=pi\\x1b\\\\"),
    # Non-done states and feature detection pass through verbatim
    (b"\\x1b]7501;?\\x1b\\\\", b"\\x1b]7501;?\\x1b\\\\"),
    (b"\\x1b]7501;state=working:app=codex:progress=45\\x1b\\\\", b"\\x1b]7501;state=working:app=codex:progress=45\\x1b\\\\"),
    (b"\\x1b]7501;state=blocked:kind=question:app=claude-code:msg=QXBwcm92ZT8=\\x1b\\\\", b"\\x1b]7501;state=blocked:kind=question:app=claude-code:msg=QXBwcm92ZT8=\\x1b\\\\"),
    (b"\\x1b]7501;state=error:app=pi:msg=RmFpbGVk\\x1b\\\\", b"\\x1b]7501;state=error:app=pi:msg=RmFpbGVk\\x1b\\\\"),
    (b"\\x1b]7501;state=clear\\x1b\\\\", b"\\x1b]7501;state=clear\\x1b\\\\"),
    # OSC 777 notify dropped, non-notify kept
    (b"before\\x1b]777;notify;pi;Finished\\x07after", b"beforeafter"),
    (b"before\\x1b]777;NOTIFY;pi;Finished\\x1b\\\\after", b"beforeafter"),
    (b"\\x1b]777;other;val\\x07", b"\\x1b]777;other;val\\x07"),
    # OSC 9 desktop notifications dropped, OSC 9;4 progress kept
    (b"a\\x1b]9;Turn finished\\x07b", b"ab"),
    (b"a\\x1b]9;Turn finished\\x1b\\\\b", b"ab"),
    (b"a\\x1b]9;4;1;50\\x07b", b"a\\x1b]9;4;1;50\\x07b"),
    (b"a\\x1b]9;4;0\\x1b\\\\b", b"a\\x1b]9;4;0\\x1b\\\\b"),
    # Non-target OSCs (including large OSC 52 and OSC 7577 resume) pass through intact
    (b"\\x1b]0;title\\x07\\x1b]52;c;" + b"A" * 20000 + b"\\x1b\\\\\\x1b]7577;resume\\x1b\\\\", b"\\x1b]0;title\\x07\\x1b]52;c;" + b"A" * 20000 + b"\\x1b\\\\\\x1b]7577;resume\\x1b\\\\"),
    # Unterminated OSC followed by a new OSC 7501 done
    (b"\\x1b]0;unterminated\\x1b]7501;state=done:app=codex\\x1b\\\\", b"\\x1b]0;unterminated\\x1b]7501;state=idle:app=codex\\x1b\\\\"),
    (b"\\x1b]7501;state=working\\x1b]7501;state=done:app=codex\\x1b\\\\", b"\\x1b]7501;state=working\\x1b]7501;state=idle:app=codex\\x1b\\\\"),
    # CSI and double ESC pass through intact
    (b"\\x1b[32mok\\x1b[0m\\x1b\\x1b[1mbold", b"\\x1b[32mok\\x1b[0m\\x1b\\x1b[1mbold"),
]

for idx, (src, expected) in enumerate(cases):
    for chunk_size in (1, 2, 7, len(src)):
        got = run_split(src, chunk_size, taken_over=False)
        assert got == expected, f"case {idx} chunk={chunk_size}: got={got!r} expected={expected!r}"

# Taken over passes done and OSC 777/9 through verbatim
taken_payload = b"\\x1b]7501;state=done:app=codex\\x1b\\\\\\x1b]777;notify;pi;Done\\x07\\x1b]9;Done\\x07"
assert run_split(taken_payload, 1, taken_over=True) == taken_payload
print("ok")
`;
    const res = await runPython(script, [PTY_FILTER_PATH]);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("ok");
  });
});

describe("bin/pty-filter.py real PTY proxy", () => {
  it("filters OSC sequences over a real PTY, switches behavior on taken_over, forwards stdin/resize, and preserves exit code", async () => {
    const takenOverPath = join(tempDir, "taken_over");
    const childScript = join(tempDir, "child.py");
    await writeFile(
      childScript,
      `
import fcntl, os, signal, struct, sys, termios

def emit(seq: bytes) -> None:
    os.write(1, seq)

# Initial size check
rows, cols, _, _ = struct.unpack("HHHH", fcntl.ioctl(1, termios.TIOCGWINSZ, b"\\x00" * 8))
emit(f"SIZE1={rows}x{cols}\\n".encode())
emit(b"\\x1b]7501;?\\x1b\\\\")
emit(b"\\x1b]7501;state=working:app=codex\\x1b\\\\")
emit(b"\\x1b]7501;state=blocked:kind=permission:app=codex:msg=QXBwcm92ZT8=\\x1b\\\\")
emit(b"\\x1b]7501;state=done:id=sub1:app=codex\\x1b\\\\")
emit(b"\\x1b]7501;state=done:app=codex:msg=RG9uZQ==\\x1b\\\\")
emit(b"\\x1b]777;notify;pi;hidden\\x07")
emit(b"\\x1b]9;hidden\\x07")
emit(b"\\x1b]9;4;1;60\\x07")
emit(b"READY1\\n")

# Wait for line from outer PTY after takeover + resize
line = sys.stdin.readline().strip()
rows2, cols2, _, _ = struct.unpack("HHHH", fcntl.ioctl(1, termios.TIOCGWINSZ, b"\\x00" * 8))
emit(f"ECHO={line} SIZE2={rows2}x{cols2}\\n".encode())
emit(b"\\x1b]7501;state=done:app=codex\\x1b\\\\")
emit(b"\\x1b]777;notify;pi;visible\\x07")
sys.exit(42)
`,
      "utf8",
    );

    const driver = `
import errno, fcntl, os, select, signal, struct, subprocess, sys, termios, time

pty_filter, taken_over, child_script = sys.argv[1:4]
outer_master, outer_slave = os.openpty()
fcntl.ioctl(outer_slave, termios.TIOCSWINSZ, struct.pack("HHHH", 31, 105, 0, 0))

proc = subprocess.Popen(
    [sys.executable, pty_filter, "--taken-over", taken_over, "--", sys.executable, child_script],
    stdin=outer_slave,
    stdout=outer_slave,
    stderr=outer_slave,
    start_new_session=True,
    close_fds=True,
)
os.close(outer_slave)
os.set_blocking(outer_master, False)

buf = bytearray()
phase2_sent = False
deadline = time.monotonic() + 10.0

while time.monotonic() < deadline:
    r, _, _ = select.select([outer_master], [], [], 0.1)
    if r:
        try:
            chunk = os.read(outer_master, 65536)
        except OSError as exc:
            if exc.errno == errno.EIO:
                break
            raise
        if not chunk:
            break
        buf.extend(chunk)
        if not phase2_sent and b"READY1" in buf:
            phase2_sent = True
            with open(taken_over, "w") as fh:
                fh.write("now\\n")
            fcntl.ioctl(outer_master, termios.TIOCSWINSZ, struct.pack("HHHH", 44, 132, 0, 0))
            os.killpg(proc.pid, signal.SIGWINCH)
            time.sleep(0.08)
            os.write(outer_master, b"hello-worker\\n")
    elif proc.poll() is not None:
        # Drain any trailing output
        try:
            chunk = os.read(outer_master, 65536)
            if chunk:
                buf.extend(chunk)
                continue
        except OSError:
            pass
        break

os.close(outer_master)
rc = proc.wait(timeout=5)
out = bytes(buf)
assert rc == 42, f"expected rc 42, got {rc}"
assert b"SIZE1=31x105" in out, out
assert b"SIZE2=44x132" in out, out
assert b"ECHO=hello-worker" in out, out
assert b"\\x1b]7501;?\\x1b\\\\" in out, out
assert b"\\x1b]7501;state=working:app=codex\\x1b\\\\" in out, out
assert b"\\x1b]7501;state=blocked:kind=permission:app=codex:msg=QXBwcm92ZT8=\\x1b\\\\" in out, out
assert b"\\x1b]7501;state=clear:id=sub1\\x1b\\\\" in out, out
assert b"\\x1b]7501;state=idle:app=codex\\x1b\\\\" in out, out
assert b"state=done:app=codex:msg=RG9uZQ==" not in out, out
assert b"777;notify;pi;hidden" not in out, out
assert b"\\x1b]9;hidden\\x07" not in out, out
assert b"\\x1b]9;4;1;60\\x07" in out, out
# Phase 2 after takeover marker: done and OSC 777 pass through
assert b"\\x1b]7501;state=done:app=codex\\x1b\\\\" in out, out
assert b"\\x1b]777;notify;pi;visible\\x07" in out, out
print("pty-ok")
`;
    const res = await runPython(driver, [PTY_FILTER_PATH, takenOverPath, childScript]);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("pty-ok");
  });

  it("forwards SIGTERM to the child process group over a real PTY", async () => {
    const childScript = join(tempDir, "sleeper.py");
    const markerFile = join(tempDir, "got-term");
    await writeFile(
      childScript,
      `
import signal, sys, time
def on_term(_s, _f):
    with open(sys.argv[1], "w") as fh:
        fh.write("sigterm\\n")
    sys.exit(0)
signal.signal(signal.SIGTERM, on_term)
print("STARTED", flush=True)
time.sleep(30)
`,
      "utf8",
    );

    const driver = `
import errno, os, select, signal, subprocess, sys, time

pty_filter, child_script, marker = sys.argv[1:4]
outer_master, outer_slave = os.openpty()
proc = subprocess.Popen(
    [sys.executable, pty_filter, "--", sys.executable, child_script, marker],
    stdin=outer_slave,
    stdout=outer_slave,
    stderr=outer_slave,
    start_new_session=True,
    close_fds=True,
)
os.close(outer_slave)
os.set_blocking(outer_master, False)

buf = bytearray()
signalled = False
deadline = time.monotonic() + 10.0
while time.monotonic() < deadline:
    r, _, _ = select.select([outer_master], [], [], 0.1)
    if r:
        try:
            chunk = os.read(outer_master, 4096)
        except OSError:
            break
        if not chunk:
            break
        buf.extend(chunk)
        if not signalled and b"STARTED" in buf:
            signalled = True
            os.killpg(proc.pid, signal.SIGTERM)
    elif proc.poll() is not None:
        break

os.close(outer_master)
rc = proc.wait(timeout=5)
assert rc == 0, f"expected clean child exit 0 on SIGTERM, got {rc}"
assert os.path.exists(marker), "child never received SIGTERM"
print("sigterm-ok")
`;
    const res = await runPython(driver, [PTY_FILTER_PATH, childScript, markerFile]);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("sigterm-ok");
  });

  it("execs the child directly when stdio is not a TTY", async () => {
    const res = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolvePromise, reject) => {
        execFile(
          "python3",
          [
            "-B",
            PTY_FILTER_PATH,
            "--",
            "python3",
            "-B",
            "-c",
            "import sys; print('piped-ok'); sys.exit(7)",
          ],
          { encoding: "utf8", timeout: 10_000 },
          (error, stdout, stderr) => {
            if (error && (error.killed || typeof error.code !== "number")) {
              reject(error);
              return;
            }
            resolvePromise({
              code: typeof error?.code === "number" ? error.code : 0,
              stdout,
              stderr,
            });
          },
        );
      },
    );
    expect(res.stderr).toBe("");
    expect(res.code).toBe(7);
    expect(res.stdout.trim()).toBe("piped-ok");
  });

  it("exits promptly when a detached descendant keeps the slave PTY open, and exits cleanly when outer PTY closes", async () => {
    const driver = `
import os, select, signal, subprocess, sys, time

pty_filter = sys.argv[1]

# 1. Detached descendant inherits slave PTY; proxy must still exit promptly with worker's code.
m, s = os.openpty()
child_code = (
    "import subprocess, sys; "
    "p = subprocess.Popen(['sleep', '10'], start_new_session=True); "
    "print(p.pid, flush=True); "
    "sys.exit(42)"
)
proc = subprocess.Popen(
    [sys.executable, "-B", pty_filter, "--", sys.executable, "-B", "-c", child_code],
    stdin=s, stdout=s, stderr=subprocess.PIPE, start_new_session=True,
)
os.close(s)
desc_pid = int(os.read(m, 100).decode().strip())
t0 = time.monotonic()
rc = proc.wait(timeout=4)
elapsed = time.monotonic() - t0
err = proc.stderr.read()
os.close(m)
try:
    os.kill(desc_pid, signal.SIGTERM)
except ProcessLookupError:
    pass
assert rc == 42, f"expected 42, got {rc} stderr={err!r}"
assert elapsed < 2.0, f"hung waiting on detached descendant ({elapsed:.2f}s)"
assert err == b"", f"unexpected stderr: {err!r}"

# 2. Continuously writing detached descendant must hit the drain cap instead of hanging.
m3, s3 = os.openpty()
noisy_code = (
    "import subprocess, sys, time; "
    "p = subprocess.Popen(['yes', 'hello'], start_new_session=True); "
    "print('PID', p.pid, flush=True); "
    "time.sleep(0.05); "
    "sys.exit(42)"
)
proc3 = subprocess.Popen(
    [sys.executable, "-B", pty_filter, "--", sys.executable, "-B", "-c", noisy_code],
    stdin=s3, stdout=s3, stderr=subprocess.PIPE, start_new_session=True,
)
os.close(s3)
nbuf = b""
while b"PID " not in nbuf or b"\\n" not in nbuf.split(b"PID ")[1]:
    nbuf += os.read(m3, 4096)
noisy_pid = int(nbuf.split(b"PID ")[1].splitlines()[0])
try:
    t1 = time.monotonic()
    while proc3.poll() is None and time.monotonic() - t1 < 3.0:
        if select.select([m3], [], [], 0.02)[0]:
            try:
                os.read(m3, 65536)
            except OSError:
                break
    rc3 = proc3.wait(timeout=2)
    elapsed3 = time.monotonic() - t1
    err3 = proc3.stderr.read()
    assert rc3 == 42, f"expected 42, got {rc3} stderr={err3!r}"
    assert elapsed3 < 2.0, f"hung draining noisy descendant ({elapsed3:.2f}s)"
    assert err3 == b"", f"unexpected stderr: {err3!r}"
finally:
    try:
        os.kill(noisy_pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    os.close(m3)

# 3. Closing the outer PTY master must not raise termios.error traceback.
m2, s2 = os.openpty()
proc2 = subprocess.Popen(
    [sys.executable, "-B", pty_filter, "--", sys.executable, "-B", "-c", "import time; print('ready', flush=True); time.sleep(0.15)"],
    stdin=s2, stdout=s2, stderr=subprocess.PIPE, start_new_session=True,
)
os.close(s2)
assert b"ready" in os.read(m2, 100)
os.close(m2)
rc2 = proc2.wait(timeout=4)
err2 = proc2.stderr.read()
assert err2 == b"", f"unexpected traceback on outer PTY close: {err2!r}"
assert rc2 in (0, 129), f"unexpected rc2={rc2}"
print("edge-ok")
`;
    const res = await runPython(driver, [PTY_FILTER_PATH]);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("edge-ok");
  });
});
