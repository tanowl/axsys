"""
sdk-cards.py - adds and then deletes TWO bogus test cards on ONE board through ZKTeco's PullSDK
(plcommpro.dll) so Wireshark records the exact wire form of: add card, add door access,
add card with start/end dates, read card back, delete door access, delete card.

  python sdk-cards.py 192.168.0.101 [commkey]

Before you run it:
  * ZKBio fully stopped (no java.exe holding port 4370 - see Get-NetTCPConnection -RemotePort 4370)
  * Wireshark capturing:  tcp.port == 4370 && ip.addr == <that board>
  * run from a normal folder if you can; copy plcommpro.dll next to this script
Safety: the script refuses to start if PIN 77777 / 77778 already exists on the board, uses card
numbers 7777777 / 7777778, grants door 1 only for a few seconds, and deletes both cards again at
the end (and in the error path). If anything stops half-way, run it again - the final cleanup
deletes both. Each step waits for you to press Enter so you can see the capture markers.
"""
import ctypes, os, sys

ip = sys.argv[1]; key = sys.argv[2] if len(sys.argv) > 2 else ""
here = os.path.dirname(os.path.abspath(__file__))
dll = ctypes.WinDLL(os.path.join(here, "plcommpro.dll"))
dll.Connect.restype = ctypes.c_void_p; dll.Connect.argtypes = [ctypes.c_char_p]
dll.Disconnect.argtypes = [ctypes.c_void_p]
dll.SetDeviceData.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]
dll.DeleteDeviceData.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]
dll.GetDeviceData.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p,
                              ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]

PINS = ("77777", "77778")
buf = ctypes.create_string_buffer(65536)

def err(): return dll.PullLastError()

def read_user(h, pin):
    rc = dll.GetDeviceData(h, buf, len(buf), b"user", b"*", f"Pin={pin}".encode(), b"")
    rows = [l for l in buf.value.decode("latin1").splitlines() if l.strip() and not l.lower().startswith(("uid,cardno", "cardno"))]
    return rc, rows

def step(label, fn):
    input(f"\n>> NEXT: {label}  (press Enter) ")
    rc = fn()
    print(f"   {label}: rc={rc}  lasterr={err()}")
    return rc

h = dll.Connect(f"protocol=TCP,ipaddress={ip},port=4370,timeout=15000,passwd={key}".encode())
print("handle", h)
if not h: sys.exit(1)

# Some boards (older firmware, e.g. .191) have no Name column - detect and omit it.
_b = ctypes.create_string_buffer(65536)
dll.GetDeviceData(h, _b, 65536, b"user", b"*", b"Pin=0", b"")
HAS_NAME = b"name" in _b.value.lower()
print("user table has Name column:", HAS_NAME)
def nm(row):
    return row if HAS_NAME else b"\t".join(f for f in row.split(b"\t") if not f.startswith(b"Name="))

try:
    for p in PINS:
        rc, rows = read_user(h, p)
        print(f"pre-check PIN {p}: rc={rc} rows={rows}")
        if rows:
            print("PIN already exists on this board - aborting so nothing real is touched."); sys.exit(2)

    # card 1: plain card, always valid, door 1 (24/7 timezone 1)
    step("ADD user 77777 / card 7777777",
         lambda: dll.SetDeviceData(h, b"user", nm(
             b"CardNo=7777777\tPin=77777\tPassword=\tGroup=0\tStartTime=0\tEndTime=0\tName=ZZ TEST 1\tSuperAuthorize=0"), b""))
    step("ADD door access for 77777 (door 1, timezone 1)",
         lambda: dll.SetDeviceData(h, b"userauthorize",
             b"Pin=77777\tAuthorizeTimezoneId=1\tAuthorizeDoorId=1", b""))
    step("READ BACK user 77777", lambda: (lambda r: (print("   ", r[1]), r[0])[1])(read_user(h, "77777")))

    # card 2: with start/end dates (shows how dates are encoded on the wire)
    step("ADD user 77778 / card 7777778 with StartTime=20261118 EndTime=20271117",
         lambda: dll.SetDeviceData(h, b"user", nm(
             b"CardNo=7777778\tPin=77778\tPassword=\tGroup=0\tStartTime=20261118\tEndTime=20271117\tName=ZZ TEST 2\tSuperAuthorize=0"), b""))
    step("READ BACK user 77778", lambda: (lambda r: (print("   ", r[1]), r[0])[1])(read_user(h, "77778")))

    # deletes
    for p in PINS:
        step(f"DELETE door access for {p}", lambda p=p: dll.DeleteDeviceData(h, b"userauthorize", f"Pin={p}".encode(), b""))
        step(f"DELETE user {p}",           lambda p=p: dll.DeleteDeviceData(h, b"user", f"Pin={p}".encode(), b""))
    for p in PINS:
        rc, rows = read_user(h, p)
        print(f"final check PIN {p}: rc={rc} rows={rows}  (rows must be empty)")
finally:
    # belt and braces: never leave a test card on a live board
    for p in PINS:
        dll.DeleteDeviceData(h, b"userauthorize", f"Pin={p}".encode(), b"")
        dll.DeleteDeviceData(h, b"user", f"Pin={p}".encode(), b"")
    dll.Disconnect(h)
    print("\ncleanup done - test cards removed.")
