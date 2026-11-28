"""
sdk-newrecord.py - pulls ONLY new transaction records (Options=NewRecord), twice in a row,
so Wireshark can capture the marker request and we can see whether the board advances it.

  python sdk-newrecord.py 192.168.0.101 [commkey]

Before you run it:
  * stop ZKBio completely (its java.exe must be gone: Get-NetTCPConnection -RemotePort 4370)
  * start Wireshark on the board's IP:  tcp.port == 4370 && ip.addr == 192.168.0.101
THIS MOVES THE BOARD'S READ MARKER. ZKBio's own database will not receive the records
this pulls (the board keeps them and AXSYS can read them with a full pull).
Run 1 returns everything since the marker; run 2 should return ~0 if the marker is on the board.
Full text of each pull is saved in your user folder (C:\\Users\\<you>) as newrecord-<ip>-<n>.txt.
"""
import ctypes, os, sys
ip = sys.argv[1]; key = sys.argv[2] if len(sys.argv) > 2 else ""
here = os.path.dirname(os.path.abspath(__file__))
out_dir = os.path.expanduser("~")  # Program Files is not writable
dll = ctypes.WinDLL(os.path.join(here, "plcommpro.dll"))
dll.Connect.restype = ctypes.c_void_p; dll.Connect.argtypes = [ctypes.c_char_p]
dll.Disconnect.argtypes = [ctypes.c_void_p]
dll.GetDeviceData.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p,
                              ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]
dll.GetDeviceDataCount.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]

if input(f"This moves the read marker on {ip}. Continue? [y/N] ").lower() != "y":
    sys.exit(0)
h = dll.Connect(f"protocol=TCP,ipaddress={ip},port=4370,timeout=30000,passwd={key}".encode())
print("handle", h)
if not h: sys.exit(1)
print("total transaction rows on board:", dll.GetDeviceDataCount(h, b"transaction", b"", b""))
buf = ctypes.create_string_buffer(8 * 1024 * 1024)
for n in (1, 2):
    rc = dll.GetDeviceData(h, buf, len(buf), b"transaction", b"*", b"", b"NewRecord")
    text = buf.value.decode("latin1")
    lines = [l for l in text.splitlines() if l and not l.startswith("Cardno")]
    path = os.path.join(out_dir, f"newrecord-{ip}-{n}.txt")
    open(path, "w").write(text)
    print(f"\n== pull {n}: rc={rc}, {len(lines)} rows -> {path}")
    for l in lines[:3] + (["..."] if len(lines) > 6 else []) + lines[-3:]: print("  ", l)
dll.Disconnect(h)
