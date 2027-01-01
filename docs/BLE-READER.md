# Phone as a card: ESP32 BLE reader (design note)

Status: pilot firmware and tools written (rf-wiegand-bridge `src/ble/`, `tools/ble/`),
not yet run on hardware. 26 December 2026. The exact byte formats and UUIDs are
in `tools/ble/doorproto.py` and `src/ble/door_proto.h`.

## Goal

A resident holds their phone up to the door, taps once, and the door opens in
under a second. There is no login, nothing goes through Unlockr or MQTT, and it
keeps working when the server or network is down. The board's log shows **who**
opened the door, not "Door Opened (button/remote)".

## The idea in one picture

```
Phone app ──BLE──▶ ESP32 reader at the door ──Wiegand 26──▶ C3 (or any Wiegand controller)
 private key in        checks two signatures              normal card decision:
 secure hardware       sends the phone's card number      doors, schedule, expiry, log
```

The reader only **authenticates**: it decides whether this phone really holds the
key for card number N. The controller still **authorises**: it decides whether
card N may open this door now. So schedules, groups, expiry and revocation all
stay where they already are, in AXSYS and on the boards. The reader holds no
per-person list.

## 1. Wiegand number scheme

- Each phone credential is an AXSYS **token** with `type = 'mobile'`. The
  `tokens` table already has that type, and each token gets its own board pin,
  status, expiry and groups. A person can have several phones, and each one is a
  separate token, so losing one phone never affects the others.
- Numbers are **26-bit**: 24 data bits, the same as the fobs, so no board or
  reader-format change is needed. AXSYS allocates them, and they have nothing to
  do with the key.
- **Range:** reserve one facility code for phones (for example `250`, giving
  numbers `250 << 16 | n`, 65,536 of them). The fobs send the low 24 bits of
  their KeeLoq serial, which can land anywhere. So at allocation AXSYS must still
  check the number against every existing token (`duplicate_card_policy` is
  already `reject`).
- **Never reuse a number.** A revoked phone's number stays retired. Then an
  old, still-valid certificate (below) can never open a door through someone
  else's token. The `mobile_numbers` table keeps every number a certificate was
  signed for, even after the card or person is deleted. Personnel import is the one
  exception: it puts people back with the numbers they already had.
- **Random, not in a row,** so nobody can guess the next resident's number and write
  it to a blank card. Cards below 1000 are left for numbers typed by hand.

## 2. Keys and certificates

There are three kinds of key, all **ECDSA P-256**. That is the only curve the
iPhone Secure Enclave and Android StrongBox/Keystore hold in hardware, and
mbedTLS on the ESP32 verifies it.

| Key | Lives in | Used for |
|---|---|---|
| AXSYS issuer key | AXSYS server (private), every reader (public, set at provisioning) | signing phone certificates |
| Phone key | phone secure hardware, non-exportable, usable only while the phone is unlocked | answering a reader's challenge |
| Reader key (optional) | reader | letting the phone check that it's talking to a real reader |

**Phone certificate.** This is a small fixed binary format, not X.509, so it's
easy to parse on the ESP32. It's 144 bytes, big-endian:

```
ver        u8     = 1
cred_id    u32    AXSYS token id
wiegand    u32    24-bit card number (low 24 bits used)
not_after  u32    unix time, e.g. issue + 365 days
site_id    u16    lets one issuer key serve several sites
pubkey     65 B   phone P-256 public key, uncompressed (04 || X || Y)
sig        64 B   issuer signature (r||s) over all fields above
```

### How keys reach the reader

**No list sync is needed.** The reader holds only the issuer public key and its
site id, both written when the reader is provisioned. Any phone with a valid
certificate is authenticated, and revocation is done on the controller:

- **Revoking a phone** sets the token to `lost` or `inactive` in AXSYS. The board
  sync removes the card, and the door no longer opens for that number. This is
  exactly how a lost fob works today.
- **A stale reader can't undo a revocation**, because the reader never decides
  access.
- **Optional extra safety:** if the reader has Wi-Fi, it can pull a short signed
  denylist (revoked `cred_id`s plus a rising version number) from AXSYS every few
  minutes. That's useful for doors whose controller is offline, but not required.

The reader needs to know roughly what time it is to check `not_after`. It gets
this from NTP when it has Wi-Fi, or from a small RTC module. With no clock at
all, the reader skips the expiry check and relies on the controller.

## 3. Challenge and response (one BLE connection, about 200 ms)

The reader advertises a custom 128-bit service UUID and its `reader_id` in the
advertisement, so the app can show "Garage roller 1–21" before connecting.

GATT service `AXSYS Door v1`:

| Characteristic | Properties | Content |
|---|---|---|
| Challenge | read | `ver=1, reader_id (16 B), door_hint (u8), nonce (16 B random)` |
| Response | write (long write, 208 B) | `cert (144 B), sig (64 B)` |
| Result | notify | `0 sent · 1 granted · 2 denied · 3 bad cert · 4 expired · 5 stale nonce` |

Steps:

1. The phone connects and reads **Challenge**. The reader makes a fresh nonce
   for each connection. It's valid for 5 s and can be used only once.
2. The phone signs
   `SHA-256("AXSYS-BLE-v1" ‖ reader_id ‖ nonce ‖ cred_id)` with its hardware key
   and writes **Response**.
3. The reader checks the certificate's `ver` and `site_id`, then the issuer
   signature, then `not_after`, then the phone's signature over the challenge.
   That's two P-256 verifies in software on the S3 (no ECC accelerator), roughly
   tens of milliseconds each.
4. If everything passes, the reader sends `wiegand` on its output, the same as a
   card swipe.
5. **Result:** the reader notifies `sent`. If its LED/beeper input is wired to the
   controller's reader LED line, it waits about 1 s and notifies `granted` or
   `denied`, so the phone can show the real outcome.

What this protects against:

- **Replay:** every nonce is new and single-use.
- **Using an answer at another door:** the signature covers `reader_id`.
- **A copied certificate:** it's useless without the phone's private key, which
  can't be exported.
- **Forged certificates:** they need the issuer private key.

**Not fully prevented: relay attacks.** Someone could relay the BLE exchange from
a phone that's far away. A short nonce lifetime, a minimum RSSI before the reader
answers, and requiring the phone to be unlocked all make this hard, but not
impossible. The risk is the same as for any BLE or NFC credential.

## 4. Enrolment

1. **AXSYS (admin):** on a person, choose **Add phone**. AXSYS creates a
   `mobile` token, allocates a number from the phone range, and puts it in the
   person's groups as usual. AXSYS shows a one-time enrolment QR containing the
   server URL and a random token. The token is single-use and lasts 2 days.
2. **App:** scan the QR, create a key pair in secure hardware, and POST
   `{ enrol_token, pubkey, device_name }` to `POST /api/mobile/enrol` over HTTPS.
3. **AXSYS** checks and uses up the token, signs the certificate, stores the
   public key and fingerprint on the token, and returns the certificate. From
   this point the token is a normal card for board sync.
4. **Renewal:** from 30 days before `not_after`, the phone sends
   `POST /api/mobile/renew` with `{ certificate, signature }`, where the signature is
   its own key over `SHA-256("AXSYS-RENEW-v1" ‖ certificate)`. AXSYS reissues only
   for the phone set up now, with the number the card has now, while the card and
   person are active. An expired certificate can still be renewed, so a phone that
   was off for months recovers by itself.
5. **Another phone:** `POST /api/mobile/tokens/:tid/move` gives the token a new number
   and a new setup code together. The old phone's number comes off the boards.

Later, self-service enrolment could replace step 1 (a resident signs in once,
for example through Unlockr's login, to get an enrolment QR). This is the only
time a login is ever needed.

The enrolment endpoint must be reachable from phones on the internet (like the
public compose file). It needs rate limiting, and it must not reveal whether a
token exists.

## 5. The phone app

- **iPhone needs a native app**, because Safari has no Web Bluetooth.
  CoreBluetooth works while the app is open. Opening from a Home Screen or Lock
  Screen control or the Action button through an App Intent is worth trying, but
  how much BLE time iOS allows in the background needs testing.
- **Android:** a native app, or a web page with Web Bluetooth (Chrome) as a
  first step. The phone key can be hardware-backed only in a native app; a web
  page would need WebCrypto keys, which are weaker.
- **Screen:** a list of nearby doors, sorted by signal strength. Tap to open. An
  optional "open automatically when close" setting applies while the app is
  open.
- The app doesn't need a network connection to open a door, only to enrol and
  renew.

## 6. Fit with rf-wiegand-bridge

The same hardware family and the same output stage:

- **ESP32-S3 DevKitC, PlatformIO + Arduino.** The S3 has BLE 5. Use
  **NimBLE-Arduino** (smaller than Bluedroid, and leaves room next to the CC1101
  code).
- **`include/wiegand_tx.h`** and the BSS138 level-shifted outputs can be reused
  as they are. Move them into a shared `lib/` (or a small shared repo) so both
  firmwares use one copy.
- **At the garage, one box can do both.** The radio receives fobs, BLE receives
  phones, and both feed W1/W2/W3. The phone's `door_hint` (or one `reader_id` per
  output) picks which output to send on, the same as the round and square fob
  buttons. Nothing changes on the C3 side.
- **Where the code goes.** Firmware goes in the bridge repo as a `ble` feature
  (a build flag such as `-DWITH_BLE`, like `single-door`). Enrolment, the issuer
  key, the `mobile` token UI and the optional denylist go in AXSYS.

## 7. Build order

1. **Bench proof:** an S3 reader with a fixed test certificate, a Python test
   client (`bleak`) on a laptop, and Wiegand out to the test board at
   192.168.0.201. Check the board logs the number and opens.
2. **AXSYS:** issuer key, `mobile` token allocation, and the enrol and renew
   endpoints with tests.
3. **Android first version** (Web Bluetooth page or a minimal native app).
4. **iPhone app.**
5. **LED-line feedback, optional denylist, and combining it with the RF bridge**
   in one garage box.

## Open questions

- Facility code for the phone range. It must not clash with any card in use.
- Does the C3's reader LED/beeper output give a clear signal for granted versus
  denied? If so, wire it to the reader for the Result notification.
- How long certificates should last (1 year proposed). Longer means fewer
  renewals; shorter limits how long a stolen phone is useful at a door whose
  controller is offline.
- Who is allowed to enrol phones: admins only, or residents themselves.
