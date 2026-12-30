#!/usr/bin/env python3
"""
Linux BLE helper for Raingel-compatible lights (e.g. VC-BLELIGHT, service AE30 / char AE01).

Protocol matches macOS ble/ConsoleBLE.swift on 127.0.0.1:<port>:
  - "status" -> "ok\\n" if a powered Bluetooth adapter is present, else "err ...\\n"
  - space-separated hex payloads (e.g. "0101 03ff8800000000 0264") -> written in order
    as Write Without Response commands to the AE01 characteristic handle.

Uses direct BLE L2CAP via `gatttool` so dual-mode chips (advertising BR/EDR+LE flags)
connect cleanly over LE without BlueZ attempting BR/EDR profiles.
Disconnects automatically after IDLE_SECONDS so a phone app can reconnect when idle.
"""

import os
import re
import select
import signal
import socket
import subprocess
import sys
import threading
import time

DEVICE_ARG = sys.argv[1] if len(sys.argv) > 1 else "VC-BLELIGHT"
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 4401
IDLE_SECONDS = 60.0
CONNECT_TIMEOUT = 10.0
AE01_UUID_PREFIX = "0000ae01-"
MAC_RE = re.compile(r"^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$")
HEX_RE = re.compile(r"^[0-9A-Fa-f]+$")


def has_powered_adapter() -> tuple[bool, str]:
    try:
        import dbus  # type: ignore

        bus = dbus.SystemBus()
        om = dbus.Interface(bus.get_object("org.bluez", "/"), "org.freedesktop.DBus.ObjectManager")
        for _path, ifaces in om.GetManagedObjects().items():
            adapter = ifaces.get("org.bluez.Adapter1")
            if adapter is not None:
                if bool(adapter.get("Powered", False)):
                    return True, ""
                return False, "bluetooth adapter powered off"
        return False, "no bluetooth adapter found"
    except Exception:
        # Fallback to hciconfig if python3-dbus is unavailable.
        try:
            out = subprocess.check_output(["hciconfig"], text=True, timeout=3, stderr=subprocess.DEVNULL)
            if "UP RUNNING" in out:
                return True, ""
            return False, "bluetooth adapter not running"
        except Exception as e:
            return False, f"bluetooth unavailable ({e})"


def resolve_mac(device_name_or_mac: str, force_scan: bool = False) -> str | None:
    if MAC_RE.match(device_name_or_mac):
        return device_name_or_mac.upper()
    try:
        import dbus  # type: ignore

        bus = dbus.SystemBus()
        om = dbus.Interface(bus.get_object("org.bluez", "/"), "org.freedesktop.DBus.ObjectManager")

        def lookup() -> str | None:
            for _path, ifaces in om.GetManagedObjects().items():
                dev = ifaces.get("org.bluez.Device1")
                if not dev:
                    continue
                name = str(dev.get("Name", "") or "")
                alias = str(dev.get("Alias", "") or "")
                if name == device_name_or_mac or alias == device_name_or_mac:
                    addr = str(dev.get("Address", "") or "")
                    if MAC_RE.match(addr):
                        return addr.upper()
            return None

        if not force_scan:
            hit = lookup()
            if hit:
                return hit

        adapter_path = None
        for path, ifaces in om.GetManagedObjects().items():
            if "org.bluez.Adapter1" in ifaces:
                adapter_path = path
                break
        if not adapter_path:
            return None

        adapter = dbus.Interface(bus.get_object("org.bluez", adapter_path), "org.bluez.Adapter1")
        props = dbus.Interface(bus.get_object("org.bluez", adapter_path), "org.freedesktop.DBus.Properties")
        if not props.Get("org.bluez.Adapter1", "Powered"):
            props.Set("org.bluez.Adapter1", "Powered", dbus.Boolean(True))
        try:
            adapter.SetDiscoveryFilter({"Transport": dbus.String("le")})
        except Exception:
            pass
        started = False
        try:
            adapter.StartDiscovery()
            started = True
        except Exception:
            pass
        deadline = time.monotonic() + 6.0
        while time.monotonic() < deadline:
            hit = lookup()
            if hit:
                break
            time.sleep(0.25)
        if started:
            try:
                adapter.StopDiscovery()
            except Exception:
                pass
        return lookup()
    except Exception:
        return None


def discover_ae01_handle(mac: str) -> str:
    proc = subprocess.run(
        ["gatttool", "-b", mac, "--characteristics"],
        capture_output=True,
        text=True,
        timeout=CONNECT_TIMEOUT,
    )
    for line in proc.stdout.splitlines():
        if AE01_UUID_PREFIX in line.lower():
            m = re.search(r"char value handle\s*=\s*(0x[0-9a-fA-F]+)", line)
            if m:
                return m.group(1)
    raise RuntimeError(proc.stderr.strip() or "characteristic AE01 missing")


class BleLight:
    def __init__(self, target: str) -> None:
        self.target = target
        self.mac: str | None = target.upper() if MAC_RE.match(target) else None
        self.handle: str | None = None
        self.proc: subprocess.Popen[str] | None = None
        self.connected = False
        self.last_used = 0.0
        self.lock = threading.Lock()
        self._stop_event = threading.Event()
        self._idle_thread = threading.Thread(target=self._idle_loop, daemon=True)
        self._idle_thread.start()

    def _idle_loop(self) -> None:
        while not self._stop_event.wait(2.0):
            with self.lock:
                if self.proc is not None and (time.monotonic() - self.last_used) >= IDLE_SECONDS:
                    self._disconnect_locked()

    def close(self) -> None:
        self._stop_event.set()
        with self.lock:
            self._disconnect_locked()

    def _disconnect_locked(self) -> None:
        proc = self.proc
        self.proc = None
        self.connected = False
        if proc is None:
            return
        try:
            if proc.poll() is None and proc.stdin:
                proc.stdin.write("disconnect\nexit\n")
                proc.stdin.flush()
                proc.wait(timeout=1.5)
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=1.0)
            except Exception:
                pass

    def _read_until(self, proc: subprocess.Popen[str], patterns: tuple[str, ...], timeout: float) -> tuple[str | None, str]:
        assert proc.stdout is not None
        fd = proc.stdout.fileno()
        buf = ""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                return None, buf
            rem = max(0.05, deadline - time.monotonic())
            r, _, _ = select.select([fd], [], [], min(rem, 0.25))
            if not r:
                continue
            chunk = os.read(fd, 4096).decode("utf-8", errors="replace")
            if not chunk:
                return None, buf
            buf += chunk
            lower = buf.lower()
            for pat in patterns:
                if pat in lower:
                    return pat, buf
        return None, buf

    def _drain(self, proc: subprocess.Popen[str]) -> str:
        assert proc.stdout is not None
        fd = proc.stdout.fileno()
        out = ""
        while True:
            r, _, _ = select.select([fd], [], [], 0.02)
            if not r:
                break
            chunk = os.read(fd, 4096).decode("utf-8", errors="replace")
            if not chunk:
                break
            out += chunk
        return out

    def _ensure_connected_locked(self) -> None:
        if self.proc is not None and self.proc.poll() is None and self.connected:
            # Check if device dropped the link while idle.
            drained = self._drain(self.proc).lower()
            if "disconnected" not in drained and "error" not in drained:
                return
            self._disconnect_locked()

        if not self.mac:
            self.mac = resolve_mac(self.target, force_scan=False)
            if not self.mac:
                self.mac = resolve_mac(self.target, force_scan=True)
            if not self.mac:
                raise RuntimeError("light not found")

        if not self.handle:
            self.handle = discover_ae01_handle(self.mac)

        proc = subprocess.Popen(
            ["gatttool", "-b", self.mac, "-I"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=0,
        )
        self.proc = proc
        assert proc.stdin is not None
        proc.stdin.write("connect\n")
        proc.stdin.flush()
        matched, out = self._read_until(
            proc,
            ("connection successful", "error:", "connect error", "failed"),
            CONNECT_TIMEOUT,
        )
        if matched != "connection successful":
            self._disconnect_locked()
            msg = out.strip().splitlines()[-1] if out.strip() else "connect failed"
            raise RuntimeError(msg)
        self.connected = True

    def send(self, cmds: list[str]) -> None:
        with self.lock:
            last_err: Exception | None = None
            for attempt in range(2):
                try:
                    self._ensure_connected_locked()
                    assert self.proc is not None and self.proc.stdin is not None and self.handle is not None
                    for idx, cmd in enumerate(cmds):
                        self.proc.stdin.write(f"char-write-cmd {self.handle} {cmd}\n")
                        self.proc.stdin.flush()
                        if idx < len(cmds) - 1:
                            time.sleep(0.035)
                    # Brief pause so Write Without Response flushes over HCI and immediate errors surface.
                    time.sleep(0.15)
                    feedback = self._drain(self.proc)
                    low = feedback.lower()
                    if "command failed" in low or "disconnected" in low or "error:" in low:
                        raise RuntimeError(feedback.strip().splitlines()[-1])
                    self.last_used = time.monotonic()
                    return
                except Exception as e:
                    last_err = e
                    self._disconnect_locked()
                    if attempt == 0:
                        # Retry once with fresh connection (and re-resolve MAC if needed).
                        if not MAC_RE.match(self.target):
                            self.mac = None
                        time.sleep(0.25)
            raise last_err or RuntimeError("ble write failed")


def parse_cmds(line: str) -> list[str] | None:
    words = line.strip().split()
    if not words or len(words) > 8:
        return None
    cleaned: list[str] = []
    for w in words:
        if len(w) % 2 != 0 or len(w) > 40 or not HEX_RE.match(w):
            return None
        cleaned.append(w.lower())
    return cleaned


def main() -> None:
    light = BleLight(DEVICE_ARG)
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", PORT))
    srv.listen(16)
    srv.settimeout(0.25)

    stopping = False

    def handle_sig(_signum: int, _frame: object) -> None:
        nonlocal stopping
        stopping = True
        try:
            srv.close()
        except Exception:
            pass

    signal.signal(signal.SIGINT, handle_sig)
    signal.signal(signal.SIGTERM, handle_sig)

    try:
        while not stopping:
            try:
                conn, _addr = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                conn.settimeout(5.0)
                raw = conn.recv(1024).decode("utf-8", errors="replace").strip()
                if raw == "status":
                    ok, err = has_powered_adapter()
                    reply = "ok\n" if ok else f"err {err}\n"
                else:
                    cmds = parse_cmds(raw)
                    if cmds is None:
                        reply = "err bad request\n"
                    else:
                        try:
                            light.send(cmds)
                            reply = "ok\n"
                        except Exception as e:
                            reply = f"err {e}\n"
                conn.sendall(reply.encode("utf-8"))
            except Exception:
                pass
            finally:
                try:
                    conn.close()
                except Exception:
                    pass
    finally:
        try:
            srv.close()
        except Exception:
            pass
        light.close()


if __name__ == "__main__":
    main()
