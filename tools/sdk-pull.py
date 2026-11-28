"""
sdk-pull.py - READ-ONLY harness that drives ZKTeco's PullSDK (plcommpro.dll) so Wireshark
can capture the exact wire form of each call. Needs 64-bit Python on Windows (the DLL is x64).

  python sdk-pull.py 192.168.0.101 [commkey]

Run Wireshark first with:  tcp.port == 4370 && ip.addr == <board ip>
Stop the adapter first:    docker compose stop zkteco-adapter
Signatures follow the PullSDK programming guide - if a call errors, note the printed
return codes.

NOTE: step 4 pulls the NewRecord filter, which advances the board's read marker
(the same thing ZKBio does nightly). Steps 1-3 don't change anything.
"""
import ctypes, sys, os
ip = sys.argv[1]; key = sys.argv[2] if len(sys.argv) > 2 else ""
dll = ctypes.WinDLL(os.path.join(os.path.dirname(os.path.abspath(__file__)), "plcommpro.dll"))
dll.Connect.restype = ctypes.c_void_p; dll.Connect.argtypes = [ctypes.c_char_p]
dll.Disconnect.argtypes = [ctypes.c_void_p]
dll.GetDeviceParam.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p]
dll.GetDeviceDataCount.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]
dll.GetDeviceData.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p,
                              ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]
dll.GetRTLog.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]

h = dll.Connect(f"protocol=TCP,ipaddress={ip},port=4370,timeout=8000,passwd={key}".encode())
print("handle", h, "lasterr", dll.PullLastError())
if not h: sys.exit(1)
buf = ctypes.create_string_buffer(4 * 1024 * 1024)

def show(label, rc):
    print(f"\n== {label}: rc={rc}\n{buf.value[:1500].decode('latin1')}")

print("\n-- step 1: device params"); 
rc = dll.GetDeviceParam(h, buf, len(buf), b"~SerialNumber,LockCount,ReaderCount,~DeviceName"); show("params", rc)
print("\n-- step 2: counts")
for t in (b"user", b"transaction"): print(t, dll.GetDeviceDataCount(h, t, b"", b""))
print("\n-- step 3: live log"); rc = dll.GetRTLog(h, buf, len(buf)); show("rtlog", rc)
if input("\nstep 4 pulls NewRecord (moves the board's read marker). Continue? [y/N] ").lower() == "y":
    rc = dll.GetDeviceData(h, buf, len(buf), b"transaction", b"*", b"NewRecord", b"")
    show("transaction NewRecord", rc)
dll.Disconnect(h)
