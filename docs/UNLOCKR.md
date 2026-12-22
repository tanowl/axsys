# Phone opens from Unlockr through AXSYS (MQTT)

Unlockr (on bgweb) opens a door by publishing a message to an MQTT topic and
waiting for a reply on a second topic. AXSYS can be that listener. It opens the
door through the door's own controller (on a C3, the same remote-open command as
the Unlock button) and replies only after the board confirms. The relay boards
that used to do this (IoToro, Tasmota) are then no longer needed.

```
Unlockr ──publish ON──▶ axsys/door/<id>/open ──▶ AXSYS ──▶ zkteco adapter ──▶ C3 relay
Unlockr ◀── ON / FAIL: … ── axsys/door/<id>/result ◀──┘
```

The C3 gets a remote-open command, not a card number, so the board itself logs
"Door Opened (button/remote)". Unlockr keeps its own log of which unit asked,
and AXSYS keeps an audit entry "Remote unlock · <door> · via MQTT" under the
`unlockr` user.

## Safeguards

- **Allowlist:** only door ids in `MQTT_UNLOCK_DOORS` can be opened. The others
  get `FAIL: door not enabled for remote open`.
- **Kill switch:** requests run as the AXSYS user `unlockr`. Deactivate it in
  User Management and every phone open is refused straight away.
- Retained messages are ignored on reconnect, requests sent while AXSYS is down
  are dropped (not replayed later), and a repeat for the same door within 3 s
  is ignored.
- Lock down the broker (below), so only Unlockr can publish open requests.

## Setup on bgweb

1. **AXSYS user:** in User Management add user `unlockr`, role Operator, with a
   long random password that nobody uses. It never signs in. It only has to
   exist and be active.

2. **Mosquitto:** the API container must reach the broker. On the host, add a
   listener on the Docker bridge address (not on a public interface):

   ```
   # /etc/mosquitto/conf.d/axsys.conf
   listener 1883 127.0.0.1
   listener 1883 172.17.0.1
   ```

   Add a broker user for AXSYS, and restrict topics in the ACL file:

   ```
   user unlockr-user-name-from-unlockr-config
   topic write axsys/door/+/open
   topic read  axsys/door/+/result

   user axsys
   topic read  axsys/door/+/open
   topic write axsys/door/+/result
   ```

3. **AXSYS `.env`:**

   ```
   MQTT_URL=mqtt://host.docker.internal:1883
   MQTT_USERNAME=axsys
   MQTT_PASSWORD=...
   MQTT_UNLOCK_DOORS=1-4,9-16
   # MQTT_UNLOCK_SECONDS=5   relay time per open
   ```

   `docker-compose.yml` maps `host.docker.internal` to the host for the API.

4. **Unlockr `config.json`:** in each device, change only the topics. For example:

   ```json
   "l-door-N1": {
       "name": "Garage: Door N1",
       "powercmd": {
           "send": { "topic": "axsys/door/9/open",   "message": "ON" },
           "recv": { "topic": "axsys/door/9/result", "message": "ON" }
       },
       "acl": { ... unchanged ... }
   }
   ```

   | Unlockr device | AXSYS door id |
   |---|---|
   | garage1-21 | 1 · 1-21 Garage Roller |
   | garage22-32 | 2 · 22-32 Garage Roller |
   | garage33-50 | 3 · 33-50 Garage Roller (relay 3; was named "Visitor Gate") |
   | carpark-visitor | 4 · Visitor Gate, the slider (relay 4; was named "Roller Spare") |
   | l-door-N1, N2 | 9, 10 |
   | l-door-E1, E2, E3 | 11, 12, 13 |
   | l-door-S1, S2, S3 | 14, 15, 16 |

   Restart Unlockr. Move one door first, test it, then the rest.

5. **Remove the old relays** (IoToro, Tasmota) from the door wiring once every
   door works through AXSYS.

## Health ping (Unlockr "Test: MQTT Ping")

Any message on `axsys/ping` is answered on `axsys/ping/result`:

- `ON`: the zkteco adapter answered and at least one board is connected
- `FAIL: adapter unreachable`: the adapter didn't answer, timed out or returned an error
- `FAIL: no boards connected`: the adapter answered, but no board is connected

It opens nothing, needs no `unlockr` user and writes no audit entry. Retained
messages are ignored, and repeats within 3 s are ignored. Failures are logged as
`[mqtt-unlock] ping: …`. The Unlockr entry:

```json
"test-mqtt-ping": {
    "name": "Test: MQTT Ping",
    "powercmd": {
        "send": { "topic": "axsys/ping",        "message": "" },
        "recv": { "topic": "axsys/ping/result", "message": "ON" }
    },
    "acl": { "default": "deny", "allow": { "users": [ "jeremy", "davew", "unlockr_monitoring" ] } }
}
```

Because `recv` expects exactly `ON`, Unlockr shows a `FAIL: …` reply as a failure
("timeout waiting for message"). The reason is in the AXSYS log.

## Checking

```
mosquitto_sub -v -t 'axsys/door/+/result'      # on bgweb
mosquitto_pub -t axsys/door/9/open -m ON -u ... -P ...
docker logs axsys-api | grep mqtt-unlock
```

Startup logs `listening on axsys/door/+/open and axsys/ping for doors …`. A refusal is logged
with its reason and sent to Unlockr as `FAIL: <reason>`.
