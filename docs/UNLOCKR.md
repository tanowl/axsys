# Opening doors over MQTT (phone apps such as Unlockr)

AXSYS can open doors on request from any MQTT client: a phone app, a home
automation system or a script. It was built for
[Unlockr](https://github.com/jeremyvisser/unlockr), a small self-hosted web app by
Jeremy Visser that lets residents open gates and doors from their phones with
their existing website login. Unlockr opens a door by publishing a message and
waiting for a reply, so AXSYS is a drop-in replacement for the relay boards (for
example Tasmota or Sonoff) that it would otherwise drive.

```
App ──publish ON──▶ axsys/door/<id>/open ──▶ AXSYS ──▶ zkteco adapter ──▶ C3 relay
App ◀── ON / FAIL: … ── axsys/door/<id>/result ◀──┘
```

AXSYS opens the door through its own controller, with the same remote-open
command as the Unlock button, and replies `ON` only after the board has accepted
it. On a C3 no card number is involved, so the board logs
"Door Opened (button/remote)". AXSYS also writes an audit entry
"Remote unlock · <door> · via MQTT" under the `unlockr` user. The app keeps its
own record of who asked.

Doing this through AXSYS instead of separate relay boards means one set of
wiring, the same relay and open time as a card, every open in AXSYS's history,
and a reply that means "the controller opened the door", not "a relay clicked".

## Topics

| Topic | Direction | Payload |
|---|---|---|
| `axsys/door/<id>/open` | app → AXSYS | anything (e.g. `ON`) |
| `axsys/door/<id>/result` | AXSYS → app | `ON`, or `FAIL: <reason>` |
| `axsys/ping` | app → AXSYS | anything |
| `axsys/ping/result` | AXSYS → app | `ON`, or `FAIL: <reason>` |

`<id>` is the door's AXSYS id (`doors.id`), not the port on the board. Find the ids
with `SELECT id, name FROM doors ORDER BY id`. An id stays the same when a door is
renamed, but a deleted door's id is never reused. Deleting a board deletes its
doors, so re-adding a board gives its doors new ids. `axsys` is the default prefix
(`MQTT_TOPIC_PREFIX`).

## Safeguards

- **Allowlist:** only door ids in `MQTT_UNLOCK_DOORS` can be opened. The others
  get `FAIL: door not enabled for remote open`.
- **Kill switch:** requests run as the AXSYS user `unlockr` (`MQTT_UNLOCK_USER`).
  Deactivate it in User Management and every MQTT open is refused straight away.
- Retained messages are ignored on reconnect. The session is clean, so requests
  sent while AXSYS is down are dropped rather than replayed later. A repeat for the
  same door within 3 s opens nothing, but gets the same reply as the press before
  it (ON or FAIL), so a quick second press doesn't show "failed".
- Anyone who can publish to the broker can request an open, so require a password
  on the broker and, ideally, an ACL (below).

## Setup

1. **AXSYS user:** in User Management add the user `unlockr`, role Operator, with a
   long random password that nobody uses. It never signs in. It only has to exist
   and be active.

2. **Broker:** the AXSYS API container must be able to reach it. With Mosquitto on
   the same host:
   - If the broker already has `listener 1883` with no address, it listens on every
     address, including the Docker bridge. **Don't add a second `listener 1883`
     line**: the port would be opened twice and Mosquitto won't start.
   - If it listens on `127.0.0.1` only, change that to listen on the Docker bridge
     too (`listener 1883 172.17.0.1` as well as `127.0.0.1`), and start Mosquitto
     after Docker (`systemctl edit mosquitto` →
     `[Unit]` `After=docker.service`).
   - Optional ACL, giving each user only the topics it needs:

     ```
     user <app's broker user>
     topic write axsys/door/+/open
     topic read  axsys/door/+/result
     topic write axsys/ping
     topic read  axsys/ping/result

     user axsys
     topic read  axsys/door/+/open
     topic write axsys/door/+/result
     topic read  axsys/ping
     topic write axsys/ping/result
     ```

     An ACL file applies to every client, so add rules for your existing devices
     too, or they will lose access.

3. **AXSYS `.env`**, then `tools/update-stack.sh deploy`:

   ```
   MQTT_URL=mqtt://host.docker.internal:1883
   MQTT_USERNAME=axsys
   MQTT_PASSWORD=...
   MQTT_UNLOCK_DOORS=1-4,9-16      # ids and ranges
   # MQTT_UNLOCK_SECONDS=5         relay time for doors with no Unlock time of their own
   ```

   `docker-compose.yml` maps `host.docker.internal` to the host for the API. The log
   then shows `listening on axsys/door/+/open and axsys/ping for doors …`.

4. **The app.** For Unlockr, each device in `config.json` points at a door's topics:

   ```json
   "front-gate": {
       "name": "Front Gate",
       "powercmd": {
           "send": { "topic": "axsys/door/1/open",   "message": "ON" },
           "recv": { "topic": "axsys/door/1/result", "message": "ON" }
       },
       "acl": { "default": "deny", "allow": { "groups": [ "residents" ] } }
   }
   ```

   Unlockr's own `acl` still decides who sees and can press each button. Restart
   Unlockr after editing.

## Moving from relay boards

If the doors are already opened by relay boards, switch them over without
rewiring anything first:

1. Add test copies of a few devices in the app, pointing at AXSYS, visible only
   to you. Check that each opens the right physical door and shows in AXSYS
   history.
2. Switch the real devices one group at a time, by changing only their topics.
   Keep the old relays wired. Rolling back means putting the old topics back.
3. Remove the old relays once everything has run cleanly for a week or two.

## Health ping

Any message on `axsys/ping` is answered on `axsys/ping/result`:

- `ON`: the zkteco adapter answered and at least one board is connected
- `FAIL: adapter unreachable`: the adapter didn't answer, timed out or returned an error
- `FAIL: no boards connected`: the adapter answered, but no board is connected

It opens nothing, needs no `unlockr` user and writes no audit entry. Retained
messages are ignored; a repeat within 3 s gets the previous ping's reply. Failures are logged as
`[mqtt-unlock] ping: …`. As an Unlockr device:

```json
"test-mqtt-ping": {
    "name": "Test: MQTT Ping",
    "powercmd": {
        "send": { "topic": "axsys/ping",        "message": "" },
        "recv": { "topic": "axsys/ping/result", "message": "ON" }
    },
    "acl": { "default": "deny", "allow": { "groups": [ "administrator" ] } }
}
```

Because `recv` expects exactly `ON`, Unlockr shows a `FAIL: …` reply as a failure
("timeout waiting for message"). The reason is in the AXSYS log.

## Board reconnecting: keep the timeouts in step

Some ZKTeco C3 boards (variant B firmware) reset their network connection by themselves
about once an hour, and are unreachable for about 15-17 s each time. An open that arrives
during that gap is **held** until the board is back, then sent. It is **never sent after the
hold has run out**: AXSYS drops it and replies `FAIL: board reconnecting`, so a gate cannot
move after the app has already shown an error.

The hold is counted from when AXSYS received the MQTT message, including any time the open
spent queued behind another command for the same board. Three timeouts must stay in this
order:

| | Setting | Default |
|---|---|---|
| Hold at the zkteco adapter | `ZK_OPEN_WAIT_MS` (adapter) | 20 s |
| AXSYS server's call to the adapter | `ZK_UNLOCK_CALL_TIMEOUT_MS` (server) | 23 s |
| The app's wait for the `result` reply | in the app's config | must be about **25 s** or more |

**hold < server call < app wait.** If the app gives up first, it shows an error even
though the door may open a few seconds later, and users press again. If the server call
times out first, the reply is `FAIL: controller unreachable (Adapter timeout)` and no
open is sent after that, because the adapter's hold has the earlier deadline.

With the defaults, a press during a reset opens the door after at most about 17 s, and
a press at any other time opens it at once. The same hold applies to the Unlock button in
the web UI.

## Checking

```
mosquitto_sub -v -t 'axsys/#' -u ... -P ...
mosquitto_pub -t axsys/door/1/open -m ON -u ... -P ...
docker logs axsys-api 2>&1 | grep mqtt-unlock
```

A refusal is logged with its reason and sent back as `FAIL: <reason>`. A held open is
logged by the adapter as `Unlock … → ok (held N s for the board)`, a dropped one as
`Unlock … dropped, not sent`:

```
docker logs axsys-zkteco 2>&1 | grep -E 'Unlock|reconnected after'
```
