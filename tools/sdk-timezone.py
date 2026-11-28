"""
sdk-timezone.py - writes, reads back and deletes ONE bogus timezone (id 15) on ONE board through
PullSDK so Wireshark records the exact wire form of a timezone write / delete.

  py sdk-timezone.py 192.168.0.101 [commkey]

Before: ZKBio and zkteco-adapter stopped; Wireshark capturing  tcp.port == 4370 && ip.addr == <board>
Safety: refuses to run if TimezoneId 15 already exists; timezones 1-7 are never touched; id 15 is
removed again at the end (and re-checked). Schedule written: Mon-Fri 09:00-17:00, other days off.
"""
import ctypes, os, sys
ip = sys.argv[1]; key = sys.argv[2] if len(sys.argv) > 2 else ""
dll = ctypes.WinDLL(os.path.join(os.path.dirname(os.path.abspath(__file__)), "plcommpro.dll"))
dll.Connect.restype = ctypes.c_void_p; dll.Connect.argtypes = [ctypes.c_char_p]
dll.Disconnect.argtypes = [ctypes.c_void_p]
dll.SetDeviceData.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]
dll.DeleteDeviceData.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]
dll.GetDeviceData.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p,
                              ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]
buf = ctypes.create_string_buffer(65536)
TZ = 15
def read():
    rc = dll.GetDeviceData(h, buf, len(buf), b"timezone", b"*", f"TimezoneId={TZ}".encode(), b"")
    rows = [l for l in buf.value.decode("latin1").splitlines() if l.startswith(f"{TZ},")]
    return rc, rows
def step(label, fn):
    input(f"\n>> NEXT: {label}  (press Enter) ")
    print(f"   {label}: rc={fn()}  lasterr={dll.PullLastError()}")

h = dll.Connect(f"protocol=TCP,ipaddress={ip},port=4370,timeout=15000,passwd={key}".encode())
print("handle", h)
if not h: sys.exit(1)
try:
    rc, rows = read(); print("pre-check:", rc, rows)
    if rows: print("TimezoneId 15 already exists - aborting."); sys.exit(2)
    wk = (900 << 16) | 1700          # 09:00-17:00 packed as start*65536+end
    fields = {"TimezoneId": TZ}
    for d in ("Sun","Mon","Tue","Wed","Thu","Fri","Sat","Hol1","Hol2","Hol3"):
        on = d in ("Mon","Tue","Wed","Thu","Fri")
        fields[f"{d}Time1"] = wk if on else 0; fields[f"{d}Time2"] = 0; fields[f"{d}Time3"] = 0
    row = "\t".join(f"{k}={v}" for k, v in fields.items()).encode()
    step("ADD timezone 15 (Mon-Fri 09:00-17:00)", lambda: dll.SetDeviceData(h, b"timezone", row, b""))
    step("READ BACK timezone 15", lambda: (lambda r: (print("   ", r[1]), r[0])[1])(read()))
    step("DELETE timezone 15", lambda: dll.DeleteDeviceData(h, b"timezone", f"TimezoneId={TZ}".encode(), b""))
    rc, rows = read(); print("final check (must be empty):", rc, rows)
finally:
    dll.DeleteDeviceData(h, b"timezone", f"TimezoneId={TZ}".encode(), b"")
    dll.Disconnect(h)
    print("\ncleanup done")
