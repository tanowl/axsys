// In-app help, one entry per screen (key = the page key in App.jsx).
// Keep each entry short; the full user guide covers the detail.
export const HELP = {
  reports: {
    title: 'Home',
    intro: 'Door activity as it happens, plus searchable history and the record of changes made in AXSYS.',
    sections: [
      { h: 'What you can do', items: [
        'Live Monitor: watch swipes and door events arrive in real time.',
        'Access History: find past events. Use the filters under each heading and the date range; times are in the site timezone.',
        'Audit Log: see who changed what and when.',
        'Click a card number on an unregistered swipe to register that card to a person.',
      ] },
      { h: 'Good to know', items: [
        'An unregistered swipe means the board knew the card but AXSYS has no person for it.',
        'Old events are trimmed automatically once the log reaches its size limit.',
      ] },
    ],
  },
  persons: {
    title: 'Personnel',
    intro: 'Everyone who has cards. Each person has an ID, an address, one or more cards and the doors those cards open.',
    sections: [
      { h: 'What you can do', items: [
        'Add or edit a person and their cards. Click a row to edit; the arrow at the left shows the cards.',
        'Filter by typing under any heading, and sort with the arrows. "Clear filters and sort" resets the list.',
        'Import and Export move the list to and from a spreadsheet. The ZK export has one row per card.',
      ] },
      { h: 'Good to know', items: [
        'Access comes from the groups on each card.',
        'Changes here are saved in AXSYS. Whether they are sent to the door controllers depends on the system setting your administrator has chosen.',
        'Clear personnel (admins only) removes everyone but remembers each person\'s access by ID. Export first.',
      ] },
    ],
  },
  groups: {
    title: 'Access Groups',
    intro: 'A group is a set of doors and the schedule that says when they can be used. Give cards a group instead of setting doors one by one.',
    sections: [
      { h: 'What you can do', items: [
        'Create or edit a group: choose its doors and a schedule.',
        'Filter groups by name and sort by name, doors or schedule.',
      ] },
      { h: 'Good to know', items: [
        'Deleting a group removes that access from everyone in it, so you are asked to confirm first.',
        'Changing a group changes access for every card in it.',
      ] },
    ],
  },
  schedules: {
    title: 'Schedules',
    intro: 'The days and hours when a group\'s doors can be used, for example Pool Hours or Contractor Hours.',
    sections: [
      { h: 'What you can do', items: [
        'Create or edit a schedule with up to the daily time windows shown in the editor.',
        'Filter and sort the list from the headings.',
      ] },
      { h: 'Good to know', items: [
        '24/7 is the built-in schedule for always-on access.',
      ] },
    ],
  },
  devices: {
    title: 'Devices & Doors',
    intro: 'The door controllers on the network and the doors connected to them.',
    sections: [
      { h: 'What you can do', items: [
        'See whether each controller is online.',
        'Click a door for actions: open it, open it for a set time, hold it open, or edit it.',
        '"Check board" compares a controller\'s cards with AXSYS and changes nothing.',
      ] },
      { h: 'Good to know', items: [
        'Adding, clearing or replacing a controller is for administrators and affects live doors, so take care.',
        'The controller\'s own clock is not changed by AXSYS.',
      ] },
    ],
  },
  readers: {
    title: 'Readers',
    intro: 'The card readers attached to the controllers, and the door each one controls.',
    sections: [
      { h: 'What you can do', items: [
        'Add or edit a reader and choose its controller and door.',
        'Filter and sort from the headings.',
      ] },
    ],
  },
  system: {
    title: 'System',
    intro: 'Backups, the site timezone, card formats and system health. Administrators only.',
    sections: [
      { h: 'What you can do', items: [
        'Database Backup: see the last backup, download a copy, or back up now. Backups run every night.',
        'Site Timezone: choose the zone times are shown in. Daylight saving follows automatically.',
        'Card formats: set how card numbers are read.',
      ] },
      { h: 'Good to know', items: [
        'Restoring a backup is done on the server with tools/restore.sh, not from this screen.',
        'Download a backup now and then and keep it somewhere other than the server.',
      ] },
    ],
  },
  users: {
    title: 'User Management',
    intro: 'The people who can sign in to AXSYS. Administrators only.',
    sections: [
      { h: 'What you can do', items: [
        'Add users, change their role or reset a password.',
        'Filter and sort from the headings.',
      ] },
      { h: 'Good to know', items: [
        'You cannot delete the account you are signed in with.',
      ] },
    ],
  },
};
