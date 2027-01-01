// In-app help, one entry per screen (key = the page key in App.jsx).
// Every entry has: title, intro, sections: [{ h, items: [...] }].
// HelpPanel shows the entry for the current screen, searches across every
// entry, and jumps straight to a matching section.
export const HELP = {
  reports: {
    title: 'Logs',
    intro: 'Three views in one place: Access History for past swipes, Live Monitor for activity as it happens, and the Audit Log of changes made in AXSYS.',
    sections: [
      { h: 'Access History', items: [
        'Search the whole log: type in the filter row under any column (Person, Person ID, Card ID, Door, Result) or choose an event type — All, Access Granted, Access Denied or Unregistered Card. The two date boxes under Timestamp set a whole-day from/to range in the site timezone.',
        'Results load a page at a time; press "Load N more" to fetch older records.',
        'Unregistered means the controller saw a card that AXSYS has no person for. It shows as "Unregistered" in the Person column.',
        'Click a card number or the Register button on an unregistered swipe to attach that card to a person.',
        'Export CSV downloads every matching record, not only the rows currently on screen. "Clear filters" resets every filter and returns to the newest records.',
        'When one remote press reaches several readers (e.g. the garage receiver sends to both garage doors), the board opens the fob\'s own door and denies the others. AXSYS deletes such a denial automatically: same card, granted at another door within 3 seconds. A card denied at every door is a real denial and is kept.',
      ] },
      { h: 'Live Monitor', items: [
        'Swipes and door events arrive in real time — the indicator reads "Live · WebSocket", or "Live · Polling" if the live connection is unavailable.',
        'Use All / Normal / Exception / Alarm to choose which events show, and tick "Show system events" to include board housekeeping records such as Device Start (hidden by default).',
        'The Door strip shows every door with its controller\'s online dot. Click a door chip to open Door Actions: Remote Open (5s), timed open, Normally Open, Intraday override (admins) or Edit Door. OPEN means held open; INTRA means held open by an intraday schedule. The strip refreshes every 10 seconds.',
        'Rows on an unregistered swipe have a Register button; other rows with a door have an Unlock button for a quick remote open.',
        'Pause freezes the feed on screen and Resume picks it up again. Clear Data empties the on-screen list only — stored history is kept.',
        'Export CSV downloads the events currently listed in the feed.',
      ] },
      { h: 'Audit Log', items: [
        'Shows who changed what and when, with the user\'s role. It includes sign-ins and sign-outs, password reset requests and completions, and edits to people, cards, groups, doors, devices, users and settings.',
        'Export CSV downloads the audit entries currently loaded.',
      ] },
      { h: 'Good to know', items: [
        'An unregistered swipe is a card the board does not know, so the door stays shut. To give it access, register it from the swipe or add it to a person in Personnel.',
        'Each board\'s stored event history is imported nightly so older events are not lost; imported rows are kept out of the Live Monitor feed. Old events are trimmed automatically once the log reaches its configured size limit.',
        'Event times use the site timezone set under System → Site Timezone.',
      ] },
    ],
  },
  persons: {
    title: 'Personnel',
    intro: 'Everyone who has cards. Each person has a Person ID (UID), contact details, one or more cards, and the groups that decide which doors those cards open.',
    sections: [
      { h: 'Finding and browsing', items: [
        'Type under any heading to filter, click a heading arrow to sort, and use "Clear filters and sort" to reset the list.',
        'Click a row to edit the person. The arrow at the left expands the row to show that person\'s cards and groups without leaving the list.',
        'Cards show a status badge. An active card past its Expires date is shown as "expired".',
      ] },
      { h: 'Adding or editing a person', items: [
        'Choose a Department first — the Person ID (UID) is filled in from the department prefix. You can still type your own ID (letters, numbers and dashes, up to 9 characters).',
        'First and last name are required; address, apartment/suite, phone and email are optional.',
        'Add cards while creating the person, or later from the person\'s row.',
      ] },
      { h: 'Cards / Credentials', items: [
        'Label, Facility Code and Card Number identify the card. The Hours choice is "Use each group\'s hours (default)" or "Always use: <schedule>" — an override that changes only the doors whose group limits the hours (for example pool and tennis). Doors that are already 24/7 stay 24/7; pick a 24-hour schedule to give this card pool and tennis at any time.',
        'Issued and Expires are optional dates. Expiry is enforced by the controller itself, so a card stops working on the board even if AXSYS is offline.',
        'Status can be active, inactive, suspended, lost or expired. Setting a card to lost blocks it immediately at all readers.',
        'Access Groups: move groups to the right to give this card door access. Access comes only from the groups on the card, so a card with no group opens nothing.',
        'Deleting a card removes it from the person; the change is recorded in the Audit Log.',
      ] },
      { h: 'Import and Export', items: [
        'Template downloads a CSV with the import columns. Import accepts the AXSYS template or a vendor (ZK) export; AXSYS detects the format and shows a preview before anything is saved.',
        'In the preview, check the planned people, cards, already-in-AXSYS and row-error counts. "Map imported personnel IDs to AXSYS UIDs" applies the generic scheme (Unit→EX1, TH→EX3, WTH→EX2) — leave it off if you use a mapping file.',
        'A mapping file is an optional CSV of old_pin → proposed_uid. Choose it in the preview to re-plan with your own IDs.',
        'Nothing is written until you press "Import N people". Rows with errors are listed with their row numbers.',
        'Export downloads the AXSYS CSV. Export (ZK) downloads one row per card with its Personnel ID for re-import into ZK Access.',
      ] },
      { h: 'Clear personnel (admins)', items: [
        'Removes all people and their cards from AXSYS but keeps groups, doors, schedules, departments and settings. The groups on each card and each person\'s door rules are remembered by Person ID and re-applied when the same ID is imported or added again. Groups go back only onto a card with the same number.',
        'Step 1 downloads a backup export; Step 2 requires typing the confirmation word. Nothing is sent to the boards, and past events stay but are no longer linked to a person.',
        'This cannot be undone — always keep the downloaded export.',
      ] },
      { h: 'Good to know', items: [
        'Changes are saved in AXSYS first. Whether they are written to the door controllers immediately depends on the board sync setting (see Devices & Doors → Board sync).',
        'Deleting a person asks to confirm and removes the person with all their cards and access rules.',
      ] },
    ],
  },
  groups: {
    title: 'Access Groups',
    intro: 'A group is a set of doors plus one schedule. Cards get their door access by being placed in groups, so access is changed by changing group membership instead of managing door rules person by person.',
    sections: [
      { h: 'The list', items: [
        'Each group is one row: its name and description, how many doors it has, how many members (people with an active card in the group), its schedule (or "Always" when no schedule is set), and up to three door chips with "+N more".',
        'Type in "Filter groups…" to search by name or description. The Name / Doors / Schedule buttons sort the list — click the active one again to reverse, then to clear. "Clear filters and sort" resets both.',
        '"+ New Group" opens the group editor; the bin button deletes the group.',
      ] },
      { h: 'Creating or editing a group', items: [
        'Group Name is required and Description is optional. Colour sets the tag colour used on the group row.',
        'Access Schedule: pick a schedule to limit the group to those hours, or leave "— No schedule (always) —" for access at any time. The row then shows an "Always" badge.',
        'Door Access: click doors in "Available Doors" and move them to "Selected Doors" with › (or double-click a door, or » for all). « removes all doors and ‹ removes the selected ones. Search the available list to find a door quickly.',
        'A group with no doors grants nothing, even if cards are assigned to it.',
        'Save Group stores the change in AXSYS. Whether it is written to the door controllers straight away depends on Board sync (see Devices & Doors).',
      ] },
      { h: 'Members', items: [
        'Edit a group and open the Members tab to see who is in it and how many of their active cards carry the group.',
        'To add people, type part of a name or Person ID, tick one or more people and press Add. The group goes on all of their active cards. Anyone without an active card is listed as not added.',
        '× removes a person: the group comes off all of their cards. To change just one card, edit that card under Personnel.',
        'Member changes are saved straight away; Save Group is only for the Details tab. A large change (more than 25 cards on a board), or a board with automatic sync off, waits for an admin: a message tells you, and they press "Apply changes now" in Board sync (see Devices & Doors).',
      ] },
      { h: 'Deleting a group', items: [
        'A group cannot be deleted while any card is in it, including cards that are not active. The message says how many people and cards that is. Remove them on the Members tab first, then delete it.',
      ] },
      { h: 'Good to know', items: [
        'Access comes only from the groups on a card, not from the person. A card with no group opens nothing.',
        'The group schedule decides the hours for its doors. A card can override those hours for doors whose group limits them (see Personnel → Cards / Credentials → Hours).',
      ] },
    ],
  },
  schedules: {
    title: 'Schedules',
    intro: 'Access schedules are named day-and-time windows. A group uses a schedule to decide when its doors may be used, and a card or a door can use one as a temporary override.',
    sections: [
      { h: 'The list', items: [
        'Each row shows the colour tag, the schedule name and description, and a compact summary of its hours — for example "Mon–Fri 08:00–18:00 · Sat–Sun closed".',
        'Filter under Schedule or Hours and sort with the arrows; click an active arrow again to reverse or clear. "Clear filters and sort" resets both.',
      ] },
      { h: 'New / Edit Schedule', items: [
        'Schedule Name is required, Description is optional, and Colour Tag colours the badge wherever the schedule is shown.',
        'Tick each day that has access and set a start and end time. An unticked day shows "No access".',
        '"Toggle All" ticks or unticks every day. "Copy to all" on a day copies its times to the other days, and "Copy first to all" copies the first ticked day.',
        'A schedule with no day ticked counts as 24/7: it uses the board\'s built-in all-hours timezone. Any other schedule is written to the boards under its own schedule number.',
      ] },
      { h: 'Deleting a schedule', items: [
        'Delete asks for confirmation and fails while any access rule still uses the schedule. Remove those rules or groups from the schedule first, then delete it.',
      ] },
      { h: 'Good to know', items: [
        'Schedules are pushed to the controllers as board timezones and enforced by the board itself, so they keep working if AXSYS is offline.',
        'Editing a schedule pushes the new hours to the boards that grant doors under it straight away. A brand-new schedule is written when the cards that use it are pushed (or on Replace board).',
      ] },
    ],
  },
  devices: {
    title: 'Devices & Doors',
    intro: 'Controllers (boards) and the doors wired to them. The top table lists each controller; the Doors table below lists every door with the controller it belongs to.',
    sections: [
      { h: 'Controllers table', items: [
        'Filter and sort under any heading. Status shows an online/offline dot and when the state changed; the list refreshes every 10 seconds while this screen is open.',
        'Wiegand shows the format the controller actually uses — its own, or the system default (marked "default"). Board Pwd shows "pwd" when a per-device password is set, otherwise "default pwd".',
        'Board sync compares the board with AXSYS (read-only). "Not checked - check now" runs a comparison; "in sync" or "N to review" opens Board check. "Auto sync on/off" shows whether AXSYS keeps the board matching automatically (checks every 30 minutes and when the board comes back online).',
        'Row buttons: edit the device, Clear board data (eraser), Check board (checklist), Replace board (refresh) and delete. Clear, Check and Replace only appear for ZKTeco C3 boards (C3-400, C3-200, C3-100).',
      ] },
      { h: 'Add / Edit Device', items: [
        'Device Name and IP / Connection are required. Type is C3-400, C3-200, C3-100 or MQTT (OSDP is not supported yet). Door Count is 1, 2 or 4 and is filled in from the type when adding.',
        'Wiegand: leave Format and Duplicate Card Policy blank to inherit the System defaults. Per-device values apply when cards are pushed to this controller.',
        'Serial number (on the board sticker) is needed for live card events and the stored-log import. A new or changed board is picked up within about a minute — no restart.',
        'Board Password is the communication password the board uses. Blank inherits the site-wide default (ZK_PASSWORD); on a board that already has a per-device password, blank keeps it. Tick "Clear per-device password (use site-wide default)" to go back.',
        'Board-level access control: Anti-passback and Interlock (two doors cannot be open together) apply to every door on the controller.',
        'Automatic sync: keep the board\'s cards in step with AXSYS. AXSYS adds, corrects and removes cards whenever the board differs, including when it comes back online, and stops and waits for you if more than 25 changes are needed at once.',
        'When adding a new board, "Clear data in the device when adding" deletes all cards and access rules stored on the board (except its event record). The controller must be online or the device will not be added.',
        'Editing a device keeps the stored password unless you type a new one or tick clear.',
      ] },
      { h: 'Board check', items: [
        'Read-only comparison: counts of cards on the board and in AXSYS, then lists of "Missing from the board", "On the board but not in AXSYS" and "Different" cards (with the reason). "Done" closes without changing anything.',
        'Admins also get "Make the board match AXSYS": optionally limit to certain pins, review the planned removes and writes, then press "Apply changes now". "Turn on automatic sync" sits on the same panel (it then reads "Automatic sync: ON (turn off)"), and "Show log" lists every change that has been made.',
      ] },
      { h: 'Clear board data (eraser)', items: [
        'Erases every card and door rule stored on the board. Event records and everything in AXSYS are kept, and the door will let no cards in until cards are loaded again. This cannot be undone.',
      ] },
      { h: 'Replace board (refresh)', items: [
        'Re-provisions the board from AXSYS: door settings, schedules and every card. Choose "Wipe the board first (recommended)" to end up matching AXSYS exactly, or "Keep them, and add AXSYS\'s cards" to keep cards AXSYS does not know about.',
        'It runs as a background job with a progress line (wipe, door options, schedules, cards, read-back). Keep the window open for the result; it can take a minute or two on a busy board.',
      ] },
      { h: 'Delete device', items: [
        'The dialog lists exactly what will be removed (doors, readers, group links, access rules) and requires typing the device name. Event records are kept but no longer linked to the doors.',
        'The board at that IP is not changed: it keeps its cards and goes on opening doors, but AXSYS stops managing it. To swap a faulty board use Replace board; to wipe one use Clear board data.',
      ] },
      { h: 'Doors', items: [
        'Doors are grouped by controller (with its online dot and IP). The Hours column shows "24/7", or each schedule that limits the door with its summary — and a "not confirmed on the board" badge until the board has confirmed its copy.',
        'Status shows OPEN (held open), INTRA with the schedule name (held open by an intraday schedule), or Secure / Offline.',
        'Click a door for Door Actions: Remote Open (5s), Open for a duration (timed, up to days/hours/minutes, with a live countdown and "Secure now"), or "Set Normally Open (24/7)" / "Set Secure (close door)". Admins also get Intraday (a schedule that holds the door open during its hours only) and Edit Door.',
        'Edit Door sets Verification mode (Card only, Card + PIN, PIN only — Card+PIN and PIN need a keypad reader), Anti-passback timeout, "First card opens for the group" and "Require multiple cards (two-man rule)", plus Delete Door. "Advanced — door id" (admins) sets the site-wide Authorize Door Id used for per-door access rules; blank falls back to Door #.',
        '"+ Add Door" maps a door name to a door port on a C3-400 controller. Door # is the physical port on that controller.',
      ] },
    ],
  },
  readers: {
    title: 'Readers',
    intro: 'Readers are the physical card readers wired to a door on a C3-400 controller. AXSYS uses them to label which reader a swipe came from.',
    sections: [
      { h: 'The list', items: [
        'Columns: Name, Device, Door, # (reader number), TCP/IP and Dir (IN or OUT). Filter and sort under any heading; "Clear filters and sort" resets both.',
        'A reader must be linked to a door on its own C3-400, so the Controller list only offers C3-400 devices and the Door list shows only doors wired to the selected controller.',
      ] },
      { h: 'Add / Edit Reader', items: [
        'Reader Name, Controller and Door are required — "Save" stays unavailable until they are set. TCP/IP is optional and Direction is IN or OUT.',
        'Changing the Controller resets Door to the first door on the new controller.',
      ] },
      { h: 'Deleting a reader', items: [
        'The bin button removes the reader straight away — no confirmation is asked.',
      ] },
    ],
  },
  system: {
    title: 'System',
    intro: 'Admin settings that are not tied to one door: database backups, the site timezone, API health, card (Wiegand) formats, global access behaviour and departments. Only Admins can change these — other users see the cards read-only.',
    sections: [
      { h: 'Database Backup', items: [
        '"Backup now" requests a dump; it appears in the list within a minute. If scheduled backups are not enabled on the server the card says so (see INSTALL.md, section 8).',
        'The card shows the last backup time and size (or the failure reason), the nightly schedule with how many nightly and monthly dumps are kept, and the folder they are saved to on the server.',
        '"Change" edits the nightly time, Keep nightly and Keep monthly; "Save schedule" saves it and the backup service picks it up within a minute.',
        'Each dump in the list has a Download link. To restore, run tools/restore.sh on the server.',
      ] },
      { h: 'Site Timezone', items: [
        'Choose the site timezone and press Save. "Time there now" shows the current time in the chosen zone so you can check it before saving.',
        'Times in AXSYS follow this zone and switch for daylight saving automatically. Controller clocks are not changed.',
      ] },
      { h: 'API Health', items: [
        '"Open /health" loads the API health page in a new tab: database status, latency, memory usage, uptime and WebSocket client count.',
      ] },
      { h: 'Wiegand Format', items: [
        'Card numbers are validated against the active format before they are pushed to the controllers. The table lists each format with its bits, facility bits, card bits and the card range it allows; the default format is badged "default" and the one in use is badged "active".',
        'Admins can add a format with "Add format" (name, bits, facility bits). Formats that are active or the default cannot be deleted; others have a bin button.',
      ] },
      { h: 'Parameters', items: [
        'Duplicate cards: Reject (recommended) refuses a card number already issued to another token; Allow permits duplicates.',
        'Wiegand format: the active format used for card-number validation. Both dropdowns save as soon as you change them.',
      ] },
      { h: 'Department Management', items: [
        'Each chip shows the department name, its Person ID prefix and its ZK department number. Admins can add a department (name, Prefix (EX1), ZK no.), click the pencil to edit the prefix or ZK number, or click the × to delete it.',
        'The prefix fills in the Person ID automatically on the Personnel screen (for example prefix EX1 gives EX1-001, then EX1-002 and so on).',
      ] },
    ],
  },
  users: {
    title: 'User Management',
    intro: 'AXSYS sign-in accounts. Only Admins can open this screen; everyone else sees "Admin access required".',
    sections: [
      { h: 'Roles', items: [
        'Admin: everything, including User Management, System, device maintenance and backups.',
        'Operator: day-to-day work — people, cards, groups, schedules, readers, doors and logs.',
        'The User Management and System screens are hidden from the navigation for non-Admins.',
      ] },
      { h: 'The list', items: [
        'Columns: Username, Full Name, Email, Role and Two-step (whether the user signs in with a code from an authenticator app). Filter and sort under any heading; the row buttons edit the user and delete it.',
        'You cannot delete your own account: the bin button is disabled on your row (and refused if attempted). Deleting any other user asks to confirm.',
      ] },
      { h: 'Add / Edit User', items: [
        'Username, Full Name and Role are required. The Username cannot be changed once the account exists.',
        'Email is optional and is used for password-reset emails — leave it blank to disable email resets for that user.',
        'A new user needs a password of at least 8 characters, typed twice (Passwords do not match is shown if they differ). When editing, leave both password boxes blank to keep the existing password.',
        'The role dropdown offers Operator and Admin.',
      ] },
      { h: 'Two-step login', items: [
        'Each user turns it on from the shield button in the top bar: scan the QR code with Microsoft Authenticator (or another authenticator app), type the code it shows, and save the 10 backup codes.',
        'After that, signing in asks for the password and then the 6-digit code from the phone. A backup code works instead of a code, once each.',
        'If the server sets REQUIRE_2FA=true, everyone must use it: anyone without it is taken through the setup right after their password, and nobody can turn it off.',
        'Lost phone: the shield-with-a-cross button on the user\'s row resets their two-step login. They then sign in with their password and set it up again.',
      ] },
      { h: 'Password resets', items: [
        'Users reset a forgotten password from the sign-in screen: "Forgot password?" asks for a username or email address and sends a reset link to the address on the account.',
        'The link opens a Reset Password screen where the new password must be at least 8 characters. If email is not configured on the server the link is written to the API log instead.',
        'If a user has no email address, an Admin can set a new password for them here.',
      ] },
    ],
  },
};
