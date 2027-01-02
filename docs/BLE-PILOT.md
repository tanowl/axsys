# BLE phone reader: pilot build plan

This builds the design in [BLE-READER.md](BLE-READER.md), at the smallest useful
size: one ESP32-S3 wired in parallel with an existing card reader, and Android
phones only. 26 December 2026.

**Done means:** a phone opens the pilot door within about 1 s of a tap, cards
still work exactly as before, and the board's log shows the phone's card number
under the right person.

---

## 0. Before buying: measure the door you'll use

With a meter at the reader end of the 6-core cable, black lead on GND:

| Measure | Expect | Why it matters |
|---|---|---|
| +12 V, with the reader idle and while reading a card | 11–13.8 V | spare voltage for the ESP32 |
| D0 and D1 idle | about 5 V (sometimes 12 V) | picks the output parts (step 1) |
| LED wire idle, then while a valid card is granted | changes level on grant | the ESP32 reads this as "granted" |
| Beep wire idle | high, pulled low to beep | optional chirp |

Write the values down. If D0/D1 or LED idle above 5.5 V, use the **12 V option**
in step 1.

## 1. Parts

| Part | Notes | Approx. |
|---|---|---|
| ESP32-S3 DevKitC-1 | the same as the RF bridge, so the same toolchain and pins. The final version could be an S3 board with an external-antenna socket (e.g. XIAO ESP32S3) | $10–15 |
| 12 V → 5 V buck regulator | MP1584 or Mini-360 set to 5.0 V (set it **before** connecting the ESP32), or a fixed Pololu D24V5F5 | $2–8 |
| **Lines at 5 V or lower:** 4-channel BSS138 level shifter | the same part as the bridge. Channels: D0 out, D1 out, Beep out, LED in. LV = 3.3 V, HV = 5 V from the buck | $1–2 |
| **12 V option:** 3 × 2N7000 + 3 × 1 kΩ (gate) + 10 kΩ/3.3 kΩ divider for LED in | true open-drain outputs, safe up to 60 V | $1 |
| 1N5819 diode in the +12 V feed, 500 mA polyfuse | stops reverse polarity, and a fault on the ESP32 from taking the reader down | $1 |
| Plastic junction box (IP65 if outside), cable glands, Wago or screw terminals | not metal: BLE has to get out | $5–10 |
| (Bench) a spare Wiegand reader, or use the test board's own | so you can prove the parallel wiring on the bench before going to the door | – |

## 2. Wiring

```
             6-core from the controller                  at the door
  +12V ─────────────────────────────┬──────────── reader +12V
                                    └─ polyfuse ─ diode ─ buck IN+ → 5 V → S3 "5V" pin, shifter HV
  GND  ─────────────────────────────┬──────────── reader GND
                                    └──────────── buck IN−, S3 GND, shifter GND
  D0   ─────────────────────────────┬──────────── reader D0
                                    └─ shifter HV1 ── LV1 ─ GPIO 5   (out)
  D1   ─────────────────────────────┬──────────── reader D1
                                    └─ shifter HV2 ── LV2 ─ GPIO 6   (out)
  LED  ─────────────────────────────┬──────────── reader LED
                                    └─ shifter HV3 ── LV3 ─ GPIO 7   (in)
  BEEP ─────────────────────────────┬──────────── reader BEEP
                                    └─ shifter HV4 ── LV4 ─ GPIO 15  (out, optional)
```

- **On the bridge board** these are its W1 and W2 terminals: W1 D0/D1 → door
  D0/D1, W2 D0 → door LED, W2 D1 → door BEEP. W3 is unused. None of these pins are
  strapping pins.
- **Outputs are open-drain** in the `ble-reader` firmware. The bridge firmware
  drives its pins push-pull, which is fine for a line it has to itself. In
  parallel with a card reader, though, every swipe would pull the line low against
  an ESP32 driving it high. **Never run the bridge firmware on a board wired in
  parallel with a reader.**
- **It waits for a quiet line before sending:** D0/D1 must be idle for 30 ms
  (up to 0.5 s), so it doesn't send over a card read that's under way.
- **Outputs stay high at boot:** the firmware releases each line before making
  it an output, and the shifter's pull-ups hold the lines high while the ESP32 is
  in reset. Check this on the bench (step 7).
- **No change at the controller end.** Nothing in the C3's settings changes
  either.

## 3. Firmware stages (PlatformIO, Arduino, NimBLE-Arduino)

The firmware lives in the bridge repo as its own environment (`env:ble-reader`),
sharing `wiegand_tx.h`.

| Stage | Adds | Test |
|---|---|---|
| **F1 Wiegand** | serial key `t` sends test number `250:00001` on D0/D1; `l` shows the LED input level | the board logs the card. Swipe a real card too, and that still works |
| **F2 BLE service** | advertises `AXSYS Door v1` with `reader_id`; Challenge (read), Response (write), Result (notify); a fresh 16-byte nonce per connection, valid for 5 s, single use | nRF Connect on Android shows the service and reads a challenge |
| **F3 Verify** | parses the certificate; ECDSA-P256-SHA256 verification (mbedTLS, in the core) of the issuer signature and then the phone's signature; checks `site_id`; sends `wiegand`; Result = sent / bad cert / stale nonce | the laptop test client (T2) opens; a tampered certificate or a replayed answer doesn't |
| **F4 Feedback** | watches the LED input for 1.5 s after sending and notifies granted/denied; optional beep on accept; an RSSI floor (e.g. −70 dBm) before it answers | the phone shows "Granted" or "Denied" correctly |

Issuer public key, `site_id`, `reader_id` and the RSSI floor are stored in
flash through serial commands, so nothing is hard-coded.

## 4. Tools (Python, in the bridge repo under `tools/`)

- **T1 `issue.py`.** It creates the issuer key pair once, keeps it **off** the
  reader, and prints the public key to load into the reader. Given a phone
  public key and a card number, it outputs a certificate (base64 and as a QR
  code). For the pilot this stands in for AXSYS enrolment.
- **T2 `phone_sim.py`** (bleak, on a laptop with Bluetooth). It acts as the phone,
  using a key and certificate from T1. Options: `--tamper` and `--replay`, to
  test that the reader refuses them.

## 5. Android phone page

AXSYS serves the page at **`https://<your AXSYS address>/axsys/phone/`**
(`client/public/phone/`). It's a plain page with no sign-in: Web Bluetooth only
needs HTTPS, which bgweb already has. It works in **Chrome on Android**.

- **First use:** the page creates an ECDSA P-256 key the browser won't let
  anyone read out, kept in IndexedDB.
- **Setup:** scanning the QR code from AXSYS (section 6) opens the page with a
  one-time code. **Set up this phone** sends the public key with the code, and
  AXSYS returns the certificate.
- **Open door:** connects to the reader, reads the challenge, signs it
  (WebCrypto gives raw r‖s, the format the reader checks), sends certificate +
  signature, and shows the reader's answer and how long it took.
- **Without AXSYS** (bench only): **More → Show this phone's key**, run
  `issue.py cert --pub <key> --card 250:1 --cred 1`, and paste the certificate
  into **Save certificate**.

**The limit of the web page:** Chrome usually shows a device picker on each tap.
The page tries to reconnect to a reader it has used before without the picker,
where Chrome allows that. If the pilot goes well, the next step is a small native
Android app (tap, done, with the key in the phone's hardware keystore).

## 6. AXSYS setup

1. **Issuer key**, once:
   `docker compose exec api node scripts/mobile-issuer.js`
   Put the `MOBILE_ISSUER_KEY=…` line it prints in `.env`, then
   `docker compose up -d api`. Paste the `issuer …` and `site …` lines it prints
   into the reader's serial console. (To keep a key you made with `issue.py init`,
   run the script with that `issuer_private.pem` instead.) Back the key up: if it
   changes, every phone has to be set up again.
2. **Check the phone range is free.** Phone numbers are facility **250**, which
   is `MOBILE_FACILITY`: 16384000 to 16449535. **Add Card → Kind: Phone** fills in a
   random unused one. AXSYS refuses a number that any card has, or that any phone
   has ever had.
3. **Add the phone** on the tester's person record: **Add Card**, Kind
   **Phone**, with the groups for the test door. The normal sync puts the number
   on the board like any card.
4. **Set up the phone:** the <kbd>QR</kbd> button on that card → **Make setup
   code**. Scan the code with the phone's camera, which opens the phone page, and
   tap **Set up this phone**. Each code works once, for
   `MOBILE_ENROL_MINUTES` (2880 = 2 days).
5. **Revoke** by setting the card inactive or lost, the same as a fob: the board
   stops accepting the number. For a different phone, press the <kbd>QR</kbd> button
   and **Move to new phone**: the card gets a new number and a new setup code in one
   step, and keeps its groups, hours and dates. The old phone stops once the boards
   update. If a board has automatic sync off, AXSYS says so, and an admin has to
   apply the change there.
6. **Renewal** needs nothing from staff. A pass lasts `MOBILE_CERT_DAYS` (365), and
   the phone replaces it by itself when under 30 days are left, as long as the card
   and the person are still active. App 0.2 or later; a phone set up with an older
   app has to be set up once more.

## 7. Bench test (test board 192.168.0.201)

1. Power the bench rig from 12 V. Check the buck output is 5.0 V before fitting
   the S3.
2. With a scope or logic probe (or `l` in F1), check D0/D1 stay high through
   power-up, a reset, and a firmware flash. **No false reads on the board.**
3. Test F1 → F4 in order, using the checks in the table above.
4. **Card and phone together:** swipe a card while a phone open is under way.
   At worst you get one bad read that the board rejects (parity). You should
   never get a wrong number.
5. **Soak test:** about 100 phone opens and 100 card swipes. Expect zero missed
   phone opens at 1 m and zero card problems. Note how long each phone open
   takes, from tap to relay.

## 8. Door pilot

1. Pick a single door with a plastic reader and somewhere to mount a box near
   the reader on the inside. Avoid the garage gates for now: the RF bridge work
   is still settling there.
2. Turn the power off, connect in parallel as in step 2, and check the voltage
   at the door again with the ESP32 running.
3. Test with 2–3 Android users for 2 weeks. Record each failed open with a time,
   and compare against the board's log in AXSYS.
4. **Ways to undo it:** unplug the ESP32's four signal wires. The reader is
   untouched.

## Pass criteria for moving to the native app

- 95% or more of phone opens succeed on the first try, in under 1 s from the
  moment the phone has connected.
- No card problems and no false reads in 2 weeks.
- Tampered, replayed and expired certificates are all refused.
- The board logs the right person for every phone open.
