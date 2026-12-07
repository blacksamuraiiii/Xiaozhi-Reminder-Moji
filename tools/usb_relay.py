#!/usr/bin/env python3
"""Bridge an xiaozhi reminder board on USB to xiaozhi-server, without Wi-Fi.

The device sends SLIP frames on its USB Serial/JTAG port; the same port also
carries the console log, so frames are told apart by the 0xC0 delimiter:

    frame = 0xC0 | type | payload | 0xC0
    inside the payload: 0xC0 -> 0xDB 0xDC, 0xDB -> 0xDB 0xDD

    type 0x01 text      payload is UTF-8 JSON
    type 0x02 binary    payload is audio
    type 0x03 close     no payload
    type 0x04 ping      no payload, never answer (the device echoes, two echoes loop)
    type 0x05 hello     {"v":1,"path":"/xiaozhi/v1/","device-id":"aa:bb:.."}
    type 0x06 hello_ack {"ok":1} or {"ok":0,"err":"..."}

Point it at xiaozhi-server with ``--target ws://127.0.0.1:8000``; the board's hello
then carries ``/xiaozhi/v1/`` and its MAC, the relay appends ``?device-id=`` and sends
no subprotocol (xiaozhi-server speaks neither).

Run on Windows (it needs the COM port):

    C:\\Users\\<you>\\miniconda3\\envs\\gadget-relay\\python.exe tools\\usb_relay.py

The relay owns the port while it runs: close the Web Serial page and any serial
monitor first, or opening the port fails with "Access is denied".
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import signal
import subprocess
import sys
import time
from urllib.parse import quote

LOG = logging.getLogger("relay")

SLIP_END = 0xC0
SLIP_ESC = 0xDB
SLIP_ESC_END = 0xDC
SLIP_ESC_ESC = 0xDD

T_TEXT = 0x01
T_BINARY = 0x02
T_CLOSE = 0x03
T_PING = 0x04
T_HELLO = 0x05
T_HELLO_ACK = 0x06

MAX_FRAME = 16 * 1024
PING_EVERY = 10.0
# How long a freshly opened port waits for the board's hello before telling a
# stale-linked board the link is gone (it then re-announces every few seconds).
STALE_LINK_NUDGE_S = 8.0
# Keep nudging: a single T_CLOSE can be lost, and a board that ignores it otherwise
# leaves the relay with no hello and no websocket until someone replugs (review M4).
STALE_LINK_NUDGE_EVERY_S = 8.0
# The board answers a bridge ping every few seconds, so this much silence means its
# USB side has wedged (seen twice in one evening). The relay then reopens the port
# and rescans for the device instead of waiting for someone to replug the cable.
DEVICE_SILENT_S = 60.0
REOPEN_EVERY_S = 5.0
# A port that stays missing is usually not a flapping cable: the board is unplugged, or Windows
# has stopped the port altogether (device code 43 — see README_zh.md). Retrying every 5 s forever
# floods the log and keeps poking the USB hub, so each failure doubles the wait up to REOPEN_MAX_S.
REOPEN_MAX_S = 60.0
# After this long with no port at all, say once what the fix is: a hand on the cable, not a retry.
PORT_MISSING_HINT_S = 120.0
# And after this long, write down what Windows thinks the device tree looks like (once per outage).
# A hub port that failed to reset keeps a VID_0000&PID_0001/0002 placeholder that holds the port
# until the hub or the PC is reset, so the snapshot tells "stuck port" apart from "not plugged in"
# without asking anyone to open Device Manager.
PNP_SNAPSHOT_S = 180.0
WS_PATH_DEFAULT = "/gadget"
WS_PING_INTERVAL_S = 20.0
WS_PING_TIMEOUT_S = 20.0


def reopen_delay(attempt: int) -> float:
    """Seconds to wait before reopen attempt ``attempt`` (1-based): 5, 10, 20, 40, then 60."""
    if attempt <= 1:
        return REOPEN_EVERY_S
    return min(REOPEN_EVERY_S * (2 ** (attempt - 1)), REOPEN_MAX_S)


def reopen_is_worth_logging(attempt: int) -> bool:
    """True on a backoff stage change (or the first attempt) and on every tenth retry after that.

    430 identical "port missing" lines in one afternoon is how a wedged port hides: nobody reads
    the log any more. One line per stage keeps the shape visible, the rest go to DEBUG.
    """
    return attempt <= 1 or attempt % 10 == 0 or reopen_delay(attempt) != reopen_delay(attempt - 1)


def encode_frame(ftype: int, payload: bytes = b"") -> bytes:
    """SLIP-encode one frame, escaping the payload only."""
    out = bytearray((SLIP_END, ftype))
    for byte in payload:
        if byte == SLIP_END:
            out += bytes((SLIP_ESC, SLIP_ESC_END))
        elif byte == SLIP_ESC:
            out += bytes((SLIP_ESC, SLIP_ESC_ESC))
        else:
            out.append(byte)
    out.append(SLIP_END)
    return bytes(out)


class SlipDecoder:
    """Feeds serial bytes in, yields (type, payload) frames.

    Bytes outside a frame are console output; they accumulate into lines the
    caller can log, so a device log line can never be mistaken for a frame.
    """

    def __init__(self) -> None:
        self._in_frame = False
        self._need_type = False
        self._escaped = False
        self._overflow = False
        self._ftype = 0
        self._payload = bytearray()
        self._line = bytearray()

    def feed(self, data: bytes) -> tuple[list[tuple[int, bytes]], list[str]]:
        frames: list[tuple[int, bytes]] = []
        lines: list[str] = []
        for byte in data:
            if byte == SLIP_END:
                if self._in_frame:
                    if not self._overflow and not self._need_type:
                        frames.append((self._ftype, bytes(self._payload)))
                    elif self._overflow:
                        LOG.warning("dropped an oversized frame")
                    self._reset_frame()
                else:
                    if self._line:
                        lines.append(self._line.decode("utf-8", "replace"))
                    self._line.clear()
                    self._in_frame = True
                    self._need_type = True
                continue
            if self._in_frame:
                if self._need_type:
                    self._ftype = byte
                    self._need_type = False
                elif self._escaped:
                    self._escaped = False
                    self._payload.append(SLIP_END if byte == SLIP_ESC_END else SLIP_ESC if byte == SLIP_ESC_ESC else byte)
                elif byte == SLIP_ESC:
                    self._escaped = True
                elif len(self._payload) < MAX_FRAME:
                    self._payload.append(byte)
                else:
                    self._overflow = True
                continue
            if byte in (0x0D,):
                continue
            if byte == 0x0A:
                if self._line:
                    lines.append(self._line.decode("utf-8", "replace"))
                self._line.clear()
            elif len(self._line) < 512:
                self._line.append(byte)
            else:
                self._line.clear()
        return frames, lines

    def _reset_frame(self) -> None:
        self._in_frame = False
        self._need_type = False
        self._escaped = False
        self._overflow = False
        self._payload.clear()


def find_port(vid: int, pid: int):
    from serial.tools import list_ports

    candidates = [p for p in list_ports.comports() if p.vid == vid and p.pid == pid]
    if not candidates:
        seen = ", ".join(f"{p.device}({p.vid:04X}:{p.pid:04X})" for p in list_ports.comports() if p.vid) or "none"
        # A RuntimeError, not SystemExit: the caller retries until the board shows up.
        raise RuntimeError(f"no device with VID:PID {vid:04X}:{pid:04X}; serial devices: {seen}")
    if len(candidates) > 1:
        LOG.warning("several matching ports, using %s", candidates[0].device)
    return candidates[0].device


class Relay:
    def __init__(self, args) -> None:
        self.args = args
        self.ser = None
        self.decoder = SlipDecoder()
        self.ws = None
        self.hello: dict | None = None
        self._hello_since: float | None = None   # armed at every port open
        self._last_nudge = 0.0                   # last stale-link T_CLOSE for this open
        self._dial_task: asyncio.Task | None = None
        self._no_ws_warn_at = 0.0                # throttle for "uplink frame dropped"
        self.last_rx = time.monotonic()
        self.last_tx = time.monotonic()
        self.last_device = time.monotonic()  # last byte read from the board
        self.write_lock = asyncio.Lock()
        self.reopen_attempts = 0             # consecutive failed opens since the port was last up
        self.reopen_since: float | None = None
        self.port_missing_hinted = False
        self.pnp_snapshot_taken = False
        self._recovering = False             # one serial reopen at a time

    # ---- serial -----------------------------------------------------------
    def open_serial(self) -> None:
        import serial

        port = self.args.port or find_port(self.args.vid, self.args.pid)
        self.ser = serial.Serial()
        self.ser.port = port
        self.ser.baudrate = 115200
        self.ser.timeout = 0.05
        self.ser.dtr = False  # must precede open: DTR/RTS reset the board
        self.ser.rts = False
        self.ser.open()
        self.ser.dtr = False
        self.ser.rts = False
        LOG.info("serial %s open (VID:PID %04X:%04X)", port, self.args.vid, self.args.pid)
        if self.args.reset:
            # The device sends its hello once, at start-up. Pulse the reset line
            # so it starts again with this reader already open.
            self.ser.rts = True
            time.sleep(0.3)
            self.ser.rts = False
            LOG.info("board reset; waiting for its hello")
        # A fresh reader must earn a fresh hello: the board may still believe it
        # is linked from a relay generation that died without forwarding a close.
        # The watchdog nudges such a board with one T_CLOSE (see there).
        self.hello = None
        self._last_nudge = 0.0
        self._hello_since = time.monotonic()

    async def recover_serial(self, why: str) -> None:
        """Close the port, reopen it (rescans by VID:PID) and forget any half frame.

        One reopen at a time: the watchdog, a read failure and a silent device all land here, and
        a second open while the first is still waiting would hold the same port twice, leak the
        first handle and let two readers split the bytes into broken frames.
        """
        if self._recovering:
            return
        self._recovering = True
        try:
            old, self.ser = self.ser, None
            if old is not None:
                try:
                    old.close()
                except Exception:  # noqa: BLE001 - already gone
                    pass
            try:
                await asyncio.to_thread(self.open_serial)
            except Exception as exc:  # noqa: BLE001 - the board may be gone for a while
                await self.wait_before_reopen(f"serial reopen failed ({why})", exc)
                return
            self.decoder = SlipDecoder()  # a fresh reader: drop any half frame
            self.last_device = self.last_rx = time.monotonic()
            self.port_came_back(why)
        finally:
            self._recovering = False

    def port_came_back(self, why: str) -> None:
        """The port is open again: forget the backoff and say how long it took."""
        if self.reopen_attempts:
            LOG.info("serial recovered (%s) after %d attempt(s)", why, self.reopen_attempts)
        else:
            LOG.info("serial recovered (%s)", why)
        self.reopen_attempts = 0
        self.reopen_since = None
        self.port_missing_hinted = False
        self.pnp_snapshot_taken = False

    async def wait_before_reopen(self, why: str, exc: Exception) -> None:
        """Count a failed open, log it once per backoff stage, and wait longer each time.

        A port that is gone for minutes is a hand-on-the-cable problem: Windows may have stopped
        it as device code 43, where no reopen succeeds until the hub or the PC is reset. Say that
        once rather than repeating the same warning twice a minute.
        """
        self.reopen_attempts += 1
        if self.reopen_since is None:
            self.reopen_since = time.monotonic()
        delay = reopen_delay(self.reopen_attempts)
        line = "%s: %s (attempt %d, next try in %.0f s)"
        if reopen_is_worth_logging(self.reopen_attempts):
            LOG.warning(line, why, exc, self.reopen_attempts, delay)
        else:
            LOG.debug(line, why, exc, self.reopen_attempts, delay)
        missing = time.monotonic() - self.reopen_since
        if not self.port_missing_hinted and missing >= PORT_MISSING_HINT_S:
            self.port_missing_hinted = True
            LOG.warning("no board on the bus for %.0f s: if the cable is connected, Windows may have "
                        "stopped the port (device code 43) - unplug the hub's upstream cable for 3 s, "
                        "or see the USB section of README_zh.md", missing)
        if not self.pnp_snapshot_taken and missing >= PNP_SNAPSHOT_S:
            self.pnp_snapshot_taken = True
            self.capture_pnp_snapshot(missing)
        await asyncio.sleep(delay)

    def capture_pnp_snapshot(self, missing: float) -> None:
        """Log what the Windows device tree says about the board and its hub ports, once per outage.

        A port whose reset failed keeps a ``USB\\VID_0000&PID_0001/0002`` placeholder node that holds
        it until the hub or the PC is reset, so this snapshot separates "the port is stuck" from
        "the cable is out" - the two cases need different fixes and only one needs a reboot.
        """
        script = (
            "$ErrorActionPreference='SilentlyContinue'; "
            "'--- board / failed nodes ---'; "
            "Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -like 'USB\\VID_303A*' "
            "-or $_.InstanceId -like 'USB\\VID_0000&PID_*' } | "
            "ForEach-Object { $p=(Get-PnpDeviceProperty -InstanceId $_.InstanceId "
            "-KeyName 'DEVPKEY_Device_Parent').Data; "
            "$l=(Get-PnpDeviceProperty -InstanceId $_.InstanceId "
            "-KeyName 'DEVPKEY_Device_LocationInfo').Data; "
            "'  ' + $_.Status + ' | ' + $_.Problem + ' | ' + $_.InstanceId + ' | parent=' + $p "
            "+ ' | ' + $l }; "
            "'--- hubs ---'; "
            "Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -like 'USB\\ROOT_HUB*' "
            "-or $_.InstanceId -like 'USB\\VID_*&PID_*\\MSFT*' } | "
            "ForEach-Object { '  ' + $_.Status + ' | ' + $_.InstanceId }"
        )
        # Absolute path: the relay may be started from a shell whose PATH lacks System32.
        exe = os.path.join(os.environ.get("SystemRoot") or "C:\\Windows",
                           "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
        LOG.warning("no board for %.0f s - capturing a PnP snapshot for the post-mortem", missing)
        try:
            # CREATE_NO_WINDOW: the relay itself runs as pythonw (no console), so a console child
            # would open a window on the desktop every time the board stays away this long. The
            # flag only exists on Windows; 0 keeps the call working on the POSIX test box.
            out = subprocess.run([exe, "-NoProfile", "-Command", script],
                                 capture_output=True, timeout=20,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except Exception as exc:  # noqa: BLE001 - a missing snapshot must not stop the retry loop
            LOG.warning("PnP snapshot failed: %s", exc)
            return
        for line in (out.stdout or b"").decode("utf-8", "replace").splitlines():
            if line.strip():
                LOG.warning("[pnp] %s", line.strip())

    async def write_frame(self, ftype: int, payload: bytes = b"") -> None:
        ser = self.ser
        if ser is None:
            # A frame lost because the port is down is worth one line per burst, not one
            # per frame: the pumps would otherwise die or flood (review m1).
            now = time.monotonic()
            if now - self._no_ws_warn_at > 5.0:
                self._no_ws_warn_at = now
                LOG.warning("serial port is down; dropping frames towards the board")
            return
        try:
            async with self.write_lock:
                await asyncio.to_thread(ser.write, encode_frame(ftype, payload))
                self.last_tx = time.monotonic()
        except Exception as exc:  # noqa: BLE001 - a vanished port must not kill the pump
            # Let the caller's loop live; the recovery path owns reopening the port.
            LOG.warning("serial write of frame 0x%02X failed: %s", ftype, exc)
            asyncio.create_task(self.recover_serial("write failed"), name="serial-recover")
            return
        LOG.debug("dev <- 0x%02X %d B", ftype, len(payload))

    # ---- websocket --------------------------------------------------------
    async def connect_ws(self) -> bool:
        from websockets.asyncio.client import connect

        if not self.hello:
            return False
        if self.ws is not None and getattr(self.ws, "state", None) is not None and self.ws.state.name == "OPEN":
            # The board re-opens the audio channel without replugging; acknowledge without
            # leaving a second websocket behind. Refresh the timestamps so a re-hello is
            # not mistaken for idleness (review m2).
            self.last_rx = self.last_tx = time.monotonic()
            await self.write_frame(T_HELLO_ACK, b'{"ok":1}')
            return True
        if self.ws is not None:
            # A half-dead socket would otherwise be overwritten and left to the GC.
            await self.drop_ws("redialing")
        path = self.hello.get("path") or self.args.path
        device_id = self.hello.get("device-id") or self.args.device_id
        url = self.args.target.rstrip("/") + path
        if device_id:
            # xiaozhi-server has no device registry table: addressing a board means telling
            # it who is talking on every connection.
            url += ("&" if "?" in url else "?") + "device-id=" + quote(str(device_id), safe="")
        # A websocket subprotocol is a Hermes gadget thing; xiaozhi-server rejects nothing
        # but does not speak it either, so only send one when the device asked for it.
        sub = self.hello.get("sub") or self.args.sub
        # A gateway restart takes the plugin off 8000 for half a minute or more, and the
        # board cannot retry on its own: keep trying across a whole restart. This runs in
        # its own task (see _start_dial), so a slow dial never blocks the serial reader.
        deadline = time.monotonic() + 75
        attempt = 0
        while time.monotonic() < deadline:
            attempt += 1
            try:
                # Library-level ping/pong: half-open links (server killed, WSL suspended)
                # are detected without hand-rolled idle clocks (review M3). The device's
                # 10 s T_PING only measures the USB side.
                if sub:
                    self.ws = await connect(url, subprotocols=[sub], max_size=None,
                                            ping_interval=WS_PING_INTERVAL_S,
                                            ping_timeout=WS_PING_TIMEOUT_S, open_timeout=10)
                else:
                    self.ws = await connect(url, max_size=None,
                                            ping_interval=WS_PING_INTERVAL_S,
                                            ping_timeout=WS_PING_TIMEOUT_S, open_timeout=10)
                LOG.info("ws %s connected%s", url,
                         f" (subprotocol {self.ws.subprotocol})" if self.ws.subprotocol else "")
                self.last_rx = self.last_tx = time.monotonic()
                await self.write_frame(T_HELLO_ACK, b'{"ok":1}')
                return True
            except Exception as exc:  # noqa: BLE001 - any failure means retry
                LOG.warning("ws %s failed (%d): %s", url, attempt, exc)
                await asyncio.sleep(min(2 * attempt, 5))
        await self.write_frame(T_HELLO_ACK, b'{"ok":0,"err":"no plugin"}')
        LOG.error("the plugin is not reachable at %s; is the gadget platform running?", url)
        return False

    def _start_dial(self) -> None:
        """Dial from a background task: connect_ws can retry for 75 s, and the serial
        reader must keep draining the port meanwhile (review M2)."""
        if self._dial_task is not None and not self._dial_task.done():
            LOG.debug("a dial is already in flight; hello noted for it")
            return
        self._dial_task = asyncio.create_task(self._dial(), name="ws-dial")

    async def _dial(self) -> None:
        try:
            await self.connect_ws()
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - one failed dial must not kill the reader
            LOG.error("dial task failed: %s", exc)

    async def drop_ws(self, reason: str) -> None:
        if self.ws:
            LOG.info("closing ws: %s", reason)
            try:
                await self.ws.close()
            except Exception:  # noqa: BLE001
                pass
            self.ws = None

    # ---- pumps ------------------------------------------------------------
    async def serial_reader(self) -> None:
        while True:
            ser = self.ser
            if ser is None:
                await asyncio.sleep(0.2)  # reopen comes from watchdog or recover_serial
                continue
            try:
                data = await asyncio.to_thread(ser.read, 512)
            except Exception as exc:  # noqa: BLE001 - a closed or vanished port reads like this
                LOG.warning("serial read failed: %s", exc)
                await self.recover_serial("read failed")
                continue
            if not data:
                continue
            self.last_device = time.monotonic()
            self.last_rx = time.monotonic()
            frames, lines = self.decoder.feed(data)
            for line in lines:
                LOG.info("[dev] %s", line)
            for ftype, payload in frames:
                try:
                    await self.on_frame(ftype, payload)
                except Exception as exc:  # noqa: BLE001 - a send into a dying WS raises here
                    # asyncio would swallow this and leave the task dead, so the device-to-Hermes
                    # direction would stop for good while the relay still looked alive.
                    LOG.warning("frame 0x%02X (%d B) not forwarded: %s", ftype, len(payload), exc)
                    await self.drop_ws("a frame could not be forwarded")

    async def on_frame(self, ftype: int, payload: bytes) -> None:
        if ftype == T_TEXT:
            text = payload.decode("utf-8", "replace")
            LOG.debug("dev -> text %d B", len(payload))
            if self.ws:
                await self.ws.send(text)
            else:
                self._note_uplink_dropped("text")
        elif ftype == T_BINARY:
            LOG.debug("dev -> binary %d B", len(payload))
            dump_path = os.environ.get("RELAY_DUMP_AUDIO")
            if dump_path:
                # Diagnose the uplink: length-prefixed raw Opus frames, one per device packet.
                try:
                    with open(dump_path, "ab") as dump_out:
                        dump_out.write(len(payload).to_bytes(2, "big"))
                        dump_out.write(payload)
                except OSError as exc:
                    LOG.warning("audio dump failed: %s", exc)
            if self.ws:
                await self.ws.send(payload)
            else:
                self._note_uplink_dropped("audio")
        elif ftype == T_PING:
            LOG.debug("ping from the device")  # never answer: the device echoes, so two echoes loop
        elif ftype == T_CLOSE:
            await self.drop_ws("device closed the link")
        elif ftype == T_HELLO:
            try:
                self.hello = json.loads(payload.decode("utf-8", "replace"))
            except json.JSONDecodeError:
                LOG.warning("bad hello: %r", payload[:120])
                return
            LOG.info("hello: %s", self.hello)
            self._start_dial()
        elif ftype == T_HELLO_ACK:
            LOG.info("device acknowledged: %s", payload.decode("utf-8", "replace"))
        else:
            LOG.warning("unknown frame type 0x%02X (%d B)", ftype, len(payload))

    def _note_uplink_dropped(self, what: str) -> None:
        """No websocket: say it once per burst instead of dropping bytes in silence."""
        now = time.monotonic()
        if now - self._no_ws_warn_at > 5.0:
            self._no_ws_warn_at = now
            LOG.warning("%s frame from the board dropped: no websocket to the server", what)

    async def ws_reader(self) -> None:
        while True:
            if not self.ws:
                await asyncio.sleep(0.2)
                continue
            try:
                message = await self.ws.recv()
            except Exception as exc:  # noqa: BLE001 - any failure ends the link
                LOG.info("ws recv ended: %s", exc)
                await self.write_frame(T_CLOSE)
                await self.drop_ws("ws recv ended")
                continue
            self.last_rx = time.monotonic()
            if isinstance(message, bytes):
                await self.write_frame(T_BINARY, message)
            else:
                await self.write_frame(T_TEXT, message.encode("utf-8"))

    async def watchdog(self) -> None:
        while True:
            await asyncio.sleep(1)
            if self.ser is None:
                await self.recover_serial("port missing")
                continue
            # A board that still thinks it is linked never re-announces, and this
            # relay only dials after a hello - a deadlock until someone replugs.
            # Tell it the link is gone, and keep telling it: a single T_CLOSE can be
            # lost and the board may ignore it (review M4).
            if (self.hello is None and self._hello_since is not None
                    and time.monotonic() - self._hello_since > STALE_LINK_NUDGE_S
                    and time.monotonic() - self._last_nudge > STALE_LINK_NUDGE_EVERY_S):
                self._last_nudge = time.monotonic()
                LOG.info("no hello %.0f s after open: nudging a stale-linked board",
                         time.monotonic() - self._hello_since)
                await self.write_frame(T_CLOSE)
            if time.monotonic() - self.last_device > DEVICE_SILENT_S:
                LOG.warning("no bytes from the board for %.0f s: reopening the port",
                            time.monotonic() - self.last_device)
                await self.drop_ws("device silent")
                await self.recover_serial("device silent")
                continue
            # Server-side liveness comes from the websocket library's ping/pong, not from
            # this clock: the device's 10 s T_PING refreshed it, so it could never fire.
            if time.monotonic() - self.last_tx > PING_EVERY:
                await self.write_frame(T_PING)

    async def run(self) -> int:
        # Wait for the board instead of exiting: a pulled cable or a wedged USB side
        # should cost a retry, not a restart someone has to notice.
        while True:
            try:
                self.open_serial()
                break
            except Exception as exc:  # noqa: BLE001 - no board on the bus yet
                await self.wait_before_reopen("waiting for the board", exc)
        self.reopen_attempts, self.reopen_since, self.port_missing_hinted = 0, None, False
        self.pnp_snapshot_taken = False
        factories = {"serial": self.serial_reader, "ws": self.ws_reader,
                     "watchdog": self.watchdog}
        pumps = {name: asyncio.create_task(fn(), name=name) for name, fn in factories.items()}
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, stop.set)
            except NotImplementedError:  # Windows: rely on KeyboardInterrupt
                pass
        stop_task = asyncio.create_task(stop.wait(), name="stop")
        try:
            # Supervise the pumps: a task that dies used to leave its direction silently
            # dead while the relay still looked alive (review M1/S2). Restart it.
            while not stop.is_set():
                done, _ = await asyncio.wait([*pumps.values(), stop_task],
                                             return_when=asyncio.FIRST_COMPLETED)
                if stop_task in done:
                    break
                for task in done:
                    name = task.get_name()
                    if task.cancelled():
                        LOG.warning("pump %s was cancelled; restarting it", name)
                    else:
                        LOG.error("pump %s died: %r; restarting it", name, task.exception())
                    pumps[name] = asyncio.create_task(factories[name](), name=name)
        except (KeyboardInterrupt, asyncio.CancelledError):
            pass
        stop_task.cancel()
        to_cancel = list(pumps.values())
        if self._dial_task is not None:
            to_cancel.append(self._dial_task)
        for task in to_cancel:
            task.cancel()
        # Wait for the pumps to leave before closing the port: a cancel landing inside
        # to_thread(ser.write) otherwise races the close (review m3).
        await asyncio.gather(*pumps.values(), return_exceptions=True)
        await self.drop_ws("relay stopping")
        if self.ser:
            self.ser.close()
        LOG.info("relay stopped")
        return 0


def selftest() -> int:
    """Offline checks: SLIP round-trip and console/frame separation."""
    import random

    failures = 0

    def check(name: str, ok: bool, detail: str = "") -> None:
        nonlocal failures
        print(("PASS " if ok else "FAIL ") + name + (f" :: {detail}" if detail and not ok else ""))
        if not ok:
            failures += 1

    decoder = SlipDecoder()
    frames, lines = decoder.feed(encode_frame(T_TEXT, b'{"a":1}'))
    check("single frame", frames == [(T_TEXT, b'{"a":1}')] and not lines, repr(frames))

    rng = random.Random(7)
    round_trips = 0
    for _ in range(200):
        payload = bytes(rng.randrange(256) for _ in range(rng.randrange(0, 300)))
        frames, _ = SlipDecoder().feed(encode_frame(T_BINARY, payload))
        if frames == [(T_BINARY, payload)]:
            round_trips += 1
    check("200 random payloads incl. 0xC0/0xDB", round_trips == 200, f"{round_trips}/200")

    stream = b"boot: hello 0xC0 inside a log line\n" + encode_frame(T_TEXT, b'{"b":2}') + b"tail log\n"
    frames, lines = SlipDecoder().feed(stream)
    check("frame between log lines", frames == [(T_TEXT, b'{"b":2}')], repr(frames))
    check("log lines recovered", len(lines) == 2, repr(lines))

    split = encode_frame(T_TEXT, b"x" * 100)
    dec = SlipDecoder()
    got = []
    for i in range(0, len(split), 7):
        f, _ = dec.feed(split[i:i + 7])
        got.extend(f)
    check("byte-by-byte delivery", got == [(T_TEXT, b"x" * 100)], repr(got)[:80])

    frames, _ = SlipDecoder().feed(encode_frame(T_PING) + encode_frame(T_CLOSE))
    check("back-to-back frames", frames == [(T_PING, b""), (T_CLOSE, b"")], repr(frames))

    print(f"\n{'all checks passed' if not failures else str(failures) + ' check(s) failed'}")
    return 0 if not failures else 1


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description="Bridge a Hermes Gadget on USB to the local plugin.")
    parser.set_defaults(reset=False)
    parser.add_argument("--port", help="serial device (default: find it by VID:PID)")
    parser.add_argument("--vid", type=lambda s: int(s, 0), default=0x303A)
    parser.add_argument("--pid", type=lambda s: int(s, 0), default=0x1001)
    parser.add_argument("--target", default="ws://127.0.0.1:8000", help="server base URL")
    parser.add_argument("--path", default=WS_PATH_DEFAULT, help="path to ask for when the device sends none")
    parser.add_argument("--device-id", help="device id to append as ?device-id= when the device hello has none")
    parser.add_argument("--sub", help="websocket subprotocol; default: only when the device asks for one")
    parser.add_argument("--log-level", default="INFO", choices=["DEBUG", "INFO", "WARNING", "ERROR"])
    parser.add_argument("--log-file", help="also write the log here")
    parser.add_argument("--reset", dest="reset", action="store_true",
                        help="pulse RTS on start; on the Movecall Moji this leaves the "
                             "board silent, so the default connects to a running device")
    parser.add_argument("--selftest", action="store_true", help="run the offline checks and exit")
    return parser.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv)
    if args.selftest:
        return selftest()
    handlers = [logging.StreamHandler(sys.stdout)]
    if args.log_file:
        # Create the parent dir here too: the start script races its own mkdir (review M5).
        parent = os.path.dirname(os.path.abspath(args.log_file))
        if parent:
            os.makedirs(parent, exist_ok=True)
        # Rotate instead of growing one file forever (review m18/S10).
        from logging.handlers import RotatingFileHandler

        handlers.append(RotatingFileHandler(args.log_file, maxBytes=10 * 1024 * 1024,
                                            backupCount=5, encoding="utf-8"))
    logging.basicConfig(level=getattr(logging, args.log_level), handlers=handlers,
                        format="%(asctime)s %(levelname)-7s %(message)s", datefmt="%H:%M:%S")
    reconfigure = getattr(sys.stdout, "reconfigure", None)  # not on every stream type
    if reconfigure:
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001 - not fatal on odd consoles
            pass
    if sys.platform != "win32":
        LOG.warning("this runs on Windows: the serial port is only visible there")
    try:
        return asyncio.run(Relay(args).run())
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
