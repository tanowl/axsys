# Board setup

**System → Board setup** (admins) finds a ZKTeco C3 controller on the network, changes its address
and makes it one of the AXSYS devices. No ZKTeco software is needed. Use it for a new board, one
that has been factory reset, or to move a board to another address.

A new or reset board starts at **192.168.1.201**. Connect one new board at a time.

## Steps

1. **Find boards**, then **Choose** the board. AXSYS shows its serial number: check it against the
   sticker.
2. Enter the new address and **Send to board**. To replace a dead board, give the new one the old
   board's address.
3. Unplug the board's power for 10 seconds. The board only starts using the address after a restart.
   The page carries on by itself when the board is back.
4. Choose which AXSYS device it is, or **A new device**, and **Save**.
5. **Load its cards and settings** opens Replace board, which writes the cards, schedules and door
   settings.

If you leave the page part way, it and Devices & Doors remind you, in that browser, until step 4 is
saved: press **Continue**. In another browser, start again with Find boards. A board that already has the right
address can skip step 2 with **Keep**.

The **IP / Connection** box in Edit Device is where AXSYS *looks for* a board. It does not change the board.

## Switching it on

Add `:docker-compose.boardsetup.yml` to the end of `COMPOSE_FILE` in `.env`, then run
`docker compose up -d`. This starts a small helper container, `axsys-board-setup`.

The helper uses the server's own network, because a board on another address range can't be seen any
other way. It may change network settings and send network lookups, and nothing else; it has no open
port and only the API can talk to it. To talk to a board on another range it gives the server a second address
for a few seconds, used for that one board only. The address is removed straight after, and expires
by itself after 90 seconds if anything goes wrong.

The server and the boards must be on the same local network. If the server has several network
cards, set `BOARD_SETUP_IFACE` in `.env` to the one the boards are on.

## Safeguards

- The serial number is checked again before every change. A different board is left alone.
- An address that is in use, or outside the server's network, is refused.
- A device that is still connected to its old board can't be given a new one.
- With `ADAPTER_BOARDS=env-only` (test machines) the driver still only connects to boards listed in
  `CONTROLLERS`, matched by serial number. Board setup can move one of those, never add one.
- Every address change is in the audit log.

Tested on a C3-400 (firmware AC Ver 5.4.3.2001).
