# ZKTeco C3-400 Protocol Reference

The wire protocol spoken by ZKTeco C3-400 access controllers (TCP **4370**), as implemented in
`adapters/zkteco/c3.js`. It was reverse-engineered from Wireshark captures of ZKBio Access, ZKAccess
and ZKTeco's own PullSDK (`plcommpro.dll`), and checked byte-for-byte against live boards. Every
frame layout below is covered by a test in `adapters/zkteco/test/` that replays the captured bytes.

> **Not affiliated with ZKTeco.** Interoperability notes only; no vendor code is included.

**Verification key** — **[live]** confirmed on real boards and covered by a test using captured bytes;
**[decoded]** decoded from a capture but not yet exercised on every board model; **[open]** unknown.

---

## 1. Framing

```
AA | dir | cmd | len(2, LE) | payload | CRC16(2, LE) | 55
```

- `dir`: `01` PC→board; boards reply `00` or `01` (the adapter ignores it).
- CRC is CRC-16/ARC (reflected poly `0xA001`, init 0) over `dir … payload`, stored little-endian.
- Replies are `0xC8` (ACK/response), `0xC9` (challenge), or data frames (`0x0D`…).
- Boards often precede a reply with a bare `01 00 00 00 00 00` blob — a TCP-level acknowledgement the
  parser skips.

## 2. Two firmware variants

| | **Variant A** (older) | **Variant B** (newer) |
|---|---|---|
| Seen on | 2 of the 5 boards at the reference site | 3 of the 5 boards at the reference site |
| Session start | challenge `0xC9` then auth `0x01` | connect `0x76` ACK, no challenge |
| Per-frame token | none | 4 bytes: 2-byte session id + 16-bit LE sequence |
| Connections | **one** TCP connection; a second client (e.g. ZKBio's `java.exe`) evicts the first | persistent session |
| `user` table | 7 columns, no `UID`, no `Name` | 9 columns incl. `UID`, `Name` |

**Variant B token:** `0x76` connect reply carries the session id and a sequence seed (`fefe`); every
later frame carries `session(2) + seq(2, LE)`, incrementing by one per frame (16-bit wrap). Replies echo
the token. **[live]**

**Disconnect:** the SDK ends a session with `0x02` (payload: token on B, empty on A) before closing.
The adapter does the same, which frees an A board's single connection immediately. **[live]**

## 3. Commands

| Cmd | Meaning |
|---|---|
| `0x01` | auth (A) |
| `0x02` | disconnect |
| `0x04` | GetDeviceParam / `CMPT` session-start exchange / ASCII option text |
| `0x05` | control output (open a door relay) |
| `0x06` | schema request — reply lists tables and columns |
| `0x07` | table **write** (binary) |
| `0x08` | table **read** (`GetDeviceData`) |
| `0x09` | table **delete** (`DeleteDeviceData`) |
| `0x0A` | row count (payload: table id, LE16) |
| `0x0B` | real-time poll |
| `0x0D` | data header (answers a large `0x08`) |
| `0x0E` | data ack with offset (PC → board, per chunk) |
| `0x0F` | free / end of transfer |
| `0x19` | mark read — advance the NewRecord marker |
| `0x1A` | mark unread — roll the marker back |
| `0x76` | connect (B) |
| `0x79` | real-time log pull |
| `0xC8` | response / ACK |
| `0xC9` | challenge (A) |

## 4. Tables and columns

The board describes its tables in the `0x06` reply. **Column numbering differs between variants** — never
hard-code ids across board types.

```
Variant B  user=1,UID=i1,CardNo=i2,Pin=i3,Password=s4,Group=i5,StartTime=i6,EndTime=i7,Name=s8,SuperAuthorize=i9
Variant A  user=1,CardNo=i1,Pin=i2,Password=s3,Group=i4,StartTime=i5,EndTime=i6,SuperAuthorize=i7
both       userauthorize=2,Pin=i1,AuthorizeTimezoneId=i2,AuthorizeDoorId=i3
           holiday=3,Holiday=i1,HolidayType=i2,Loop=i3
           timezone=4,TimezoneId=i1, then {Sun..Sat,Hol1..Hol3}Time{1,2,3}=i2..i31
           transaction=5,Cardno=i1,Pin=i2,Verified=i3,DoorID=i4,EventType=i5,InOutState=i6,Time_second=i7
           firstcard=6, multimcard=7, inoutfun=8
```

`iN` = integer, `sN` = string. **`Pin` is an integer column** — it is written as a little-endian integer,
not as text, so board pins must be numeric.

## 5. Value encoding

Every field value is `[len(1)][bytes]`. Integers are minimal little-endian; **zero is a single `00`**
(length 0) in writes (`01 00` appears in some read replies). Strings are ASCII. **[live]**

## 6. Table write — `0x07`

```
table(1) | nfields(1) | field ids(nfields) | value × nfields
```

Writes upsert on the table's key (user: `Pin`; timezone: `TimezoneId`).

**User** (variant B, `UID` omitted — the board assigns it): fields `2..9`.
```
01 08 02 03 04 05 06 07 08 09
  03 f1ad76          CardNo 7777777
  03 d12f01          Pin 77777
  00 00 00 00        Password, Group, StartTime, EndTime  (empty / 0)
  09 5a5a2054455354203100   Name "ZZ TEST 1", SuperAuthorize 0
```
Variant A: `01 07 01..07` and the same values without `Name`. **[live both]**

**Dates:** `StartTime`/`EndTime` are plain `YYYYMMDD` integers (`20261118` = `04 fe283501`); `0` means
unbounded. (They are *not* ZKTeco-epoch seconds; AXSYS converts.) **[live]**

**Door access:** `02 03 01 02 03 | <Pin> | 01 <tz> | 01 <door>` — one row per door, `tz` 1 = built-in 24/7.
`AuthorizeDoorId` is the site-wide door index, not the board-relative door number. **[live]**

**Timezone:** table `04`, 31 fields (`01..1f`): `TimezoneId`, then for each of Sun, Mon … Sat, Hol1, Hol2, Hol3
three slots. A slot is `start_HHMM × 65536 + end_HHMM` (09:00–17:00 = `900·65536+1700 = 58984100`); `0`
= unused. Timezone `1` is the built-in 24/7 (`0000–2359`) and should never be rewritten. **[live on A;
B uses the same table]**

## 7. Table read — `0x08`

```
table(1) | nfields(1) | field ids | 00 | nfilters(1) | filter field id | value …
```

Example — user by Pin on variant B: `01 09 01 02 03 04 05 06 07 08 09  00  01 03  03 d12f01`.
The reply echoes the header, then one `[len][value]` per field, per matching row; **no match returns the
header alone.** Some boards ignore a filter that matches nothing and return another row — always compare
the returned Pin to the one requested. **[live]**

Reading a whole table (no filter, tail `00 00`) returns the header followed by every row back to back, with no row count or separator. The adapter's `GET /users` uses this for the user and userauthorize tables. **[decoded — same transfer as the event log; not yet checked against a live board with many cards]**

Large tables are sent as a stream: `0x0D` header (status, total, original size, hash, chunk size 5108), then
`0x0E[offset]` → `0xC8[offset + data]` per chunk, then `0x0F`. Small results arrive inline in one `0xC8`.

### Event history (transaction table)

`GetDeviceData` on table 5, fields `5 7 01..07`:

| Query tail | Meaning |
|---|---|
| `00 00` | **all** stored records (ring buffer, ~60k–95k rows on these boards) |
| `01 01 00` | **NewRecord**: only rows since the board's own read marker |

The marker lives **on the board**. It moves only when the PC then sends `0x19 [05]` (commit); `0x1A`
rolls it back. The adapter commits only after the rows are safely stored (at-least-once). **[live]**

Each record: seven `[len][LE]` fields — `Cardno, Pin, Verified, DoorID, EventType, InOutState, Time_second`.

The fields come back **in the order requested**, so the adapter asks for them by the ids in the board's own
schema. Most boards number the columns `Cardno=i1 … Time_second=i7` (the query above). Some older variant A
firmware uses `transaction=5,Pin=s1,Verified=i2,DoorID=i3,EventType=i4,InOutState=i5,Time_second=i6,Index=i7,Cardno=L8,Sitecode=i9`:
asking for `01..07` there returns the record Index where the card should be, so the query becomes `05 07 08 01 02 03 04 05 06`.
On those boards Pin is text (`[len][ascii]`, `"0"` when there is no user). **[live]**

**Time_second** is board-local time, packed:
`((((yy*12 + mon-1)*31 + day-1)*24 + hh)*60 + mm)*60 + ss`, with `yy = year − 2000`.
Example: `863819424` = 2026-11-16 21:50:24. The field is always 4 bytes.

**Event codes:** `0` normal open · `20` too-short punch interval · `27` unregistered card · `202` button/web
open (card 0) · `206` Device Start (door 0, card 0, verify 200; written hourly as the board recycles its session — not a door event, not an alarm) · `255` idle · `22` and `208` appear but their meaning is **[open]**.

## 8. Table delete — `0x09`

```
table(1) | 01 | filter field id | value
```
Door rules first, then the user: `02 01 01 <pin>` (userauthorize.Pin = field 1), then `01 01 <3 on B | 2 on A> <pin>`
(user.Pin). Timezone: `04 01 01 <id>`. Deleting an absent row is harmless. **[live]**

## 9. Real-time monitoring

Live swipes come from the `0x0B` poll (every few seconds) and `0x79` log pulls; each event is the same
record format as above. Live rows and later history pulls describe the same swipes, so AXSYS
de-duplicates on `source_key = <board serial>:<zk time>:<card>:<door>:<event>`.

The `0x0B` reply carries the records directly: 16 bytes each with an integer pin
(`cardno(4) pin(4) verify door event inout time(4)`, little-endian). Boards with a text Pin send 36 bytes:
`cardno(4) pin(24, NUL-padded ASCII) verify door event inout time(4)`. An idle board sends one record with
event `255`. **[live]**

## 10. Other commands

- **Open a door:** `0x05` control output (door number, output type 1 = relay, state, delay seconds). **[live]**
- **CMPT:** `0x04` with `CMPT`, sent by ZKBio on every session start; the board answers `CMPT=` with no
  value (it neither reads nor sets the clock). A boards close the session without it. **[live]**
- **Set the clock:** `0x03` SetDeviceParam `DateTime=<packed local time>`, answered by an empty `0xC8`
  (ZKBio adding a board, `addtest.pcapng`, variant A: `aa 01 03 12 00 DateTime=855265853 ad 34 55`).
  Packed time as in the event records, in the site's local wall time. Variant B: token + the same
  payload (the rule for every B command; not in a capture). **[captured A]**
- **Read the clock:** the idle record (event `255`) in every `0x0B` poll reply carries the board's
  current time. **[live]**
- The ZKTeco epoch `931096800` (1999-07-05 00:00 UTC+10) is only used for ZKBio-style validity
  seconds (whole days). **[live]**
- **Door options:** ASCII `key=value` text in `0x03`/`0x04` frames (`Door1Drivertime`, `Door1VerifyType`,
  `Door1KeepOpenTimeZone`, anti-passback, interlock …). Observed from ZKBio; not re-verified on every board.
  **[decoded]**

## 11. Not implemented / open

- Clearing a board wholesale (`/clear`) is not available — delete rows individually.
- Holiday table, first-card and multi-card tables, in/out functions: schemas known, writes not captured.
- Event codes `22` and `208`.
- Variant B timezone write and a second B board's add/delete are decoded from one board (`.195`); confirm
  on `.192/.193` before relying on them.
- Boards with a comm password on variant B: the password exchange is not captured.
- Further SDK functions (IP change, search, file transfer, firmware) were not captured.

## 12. Reproducing the captures

ZKTeco's PullSDK drives a board over the same protocol. Wireshark capture filter:
`tcp.port == 4370 && ip.addr == <board>`. Stop any other client first (variant A allows one connection).
`tools/` contains small scripts that add and delete a bogus card/timezone through the SDK so you can capture
the exact bytes for a board model not yet covered.
