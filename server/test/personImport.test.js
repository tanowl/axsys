'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const {
  parseCSV, detectLayout, buildPlan, autoUidMap, toCSV, templateRow, personToRows,
  personToZkRows, toZkCSV,
} = require('../lib/personImport');

// ── parseCSV ───────────────────────────────────────────────────────────────
test('parseCSV handles plain rows and a header line', () => {
  const rows = parseCSV('a,b,c\n1,2,3\n4,5,6\n');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { a: '1', b: '2', c: '3' });
});

test('parseCSV handles quoted fields (commas, quotes, CRLF, BOM)', () => {
  const rows = parseCSV('\uFEFFa,b,c\r\n"1,2","he said ""hi""","x\ny"\r\n');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { a: '1,2', b: 'he said "hi"', c: 'x\ny' });
});

test('parseCSV skips blank lines and empty records', () => {
  const rows = parseCSV('a,b\n\n1,2\n\n\n3,4\n');
  assert.equal(rows.length, 2);
});

test('parseCSV returns [] for empty input', () => {
  assert.deepEqual(parseCSV(''), []);
  assert.deepEqual(parseCSV('   \n\n'), []);
});

// ── detectLayout ───────────────────────────────────────────────────────────
test('detectLayout recognises the ZK Access export by Personnel ID', () => {
  const rows = parseCSV('Personnel ID,First Name,Last Name,Department Number,Department Name,Mobile Phone,Card Number\n912,Alex,Rivera,2,Example Estate,,1001\n');
  assert.equal(detectLayout(rows), 'zk');
});

test('detectLayout defaults to axsys for the canonical template', () => {
  const rows = parseCSV('uid,first_name,last_name\nX1,A,B\n');
  assert.equal(detectLayout(rows), 'axsys');
});

// ── buildPlan ──────────────────────────────────────────────────────────────
test('buildPlan merges multiple rows for one uid into one person with many tokens', () => {
  const rows = parseCSV([
    'uid,first_name,last_name,card_number,doors',
    'P1,Sarah,Chen,111,Test Door 1',
    'P1,Sarah,Chen,222,Test Door 2',
    'P2,Bob,Jones,333,',
  ].join('\n'));
  const { persons, errors } = buildPlan(rows);
  assert.equal(errors.length, 0);
  assert.equal(persons.length, 2);
  const p1 = persons.find(p => p.uid === 'P1');
  assert.equal(p1.tokens.length, 2);
  assert.equal(p1.doors.length, 2);
  assert.ok(p1.doors.includes('Test Door 1') && p1.doors.includes('Test Door 2'));
});

test('buildPlan dedupes duplicate cards on the same person', () => {
  const rows = parseCSV([
    'uid,first_name,last_name,card_number',
    'P1,Sarah,Chen,111',
    'P1,Sarah,Chen,111',
  ].join('\n'));
  const { persons } = buildPlan(rows);
  assert.equal(persons[0].tokens.length, 1);
});

test('buildPlan reports missing uid but keeps the rest', () => {
  const rows = parseCSV([
    'uid,first_name,last_name,card_number',
    ',No,Uid,111',
    'P2,Bob,Jones,222',
  ].join('\n'));
  const { persons, errors } = buildPlan(rows);
  assert.equal(errors.length, 1);
  assert.equal(persons.length, 1);
  assert.equal(persons[0].uid, 'P2');
});

test('buildPlan maps the ZK Access export layout', () => {
  const rows = parseCSV([
    'Personnel ID,First Name,Last Name,Department Number,Department Name,Mobile Phone,Card Number',
    '912,Alex,Rivera,2,1 Example Street,,1001',
    '1919,TH 19,Example Estate,4,2 Example Road,,1002',
  ].join('\n'));
  const { layout, persons } = buildPlan(rows);
  assert.equal(layout, 'zk');
  assert.equal(persons.length, 2);
  const alex = persons.find(p => p.uid === '912');
  assert.equal(alex.first_name, 'Alex');
  assert.equal(alex.last_name, 'Rivera');
  assert.equal(alex.department, '1 Example Street');
  assert.equal(alex.tokens[0].number, '1001');
  assert.equal(alex.tokens[0].type, 'card'); // ZK rows default to card
  // Board pin preserved from ZK: the raw personnel id IS the board pin
  // (verified in the ZKBio command log and board transactions). 912 → 912.
  assert.equal(alex.tokens[0].pin, '912');
  const th = persons.find(p => p.uid === '1919');
  assert.equal(th.tokens[0].pin, '1919');
});

test('buildPlan parses active flag', () => {
  const rows = parseCSV([
    'uid,first_name,last_name,active',
    'A,One,Two,1',
    'B,Three,Four,0',
    'C,Five,Six,',
  ].join('\n'));
  const { persons } = buildPlan(rows);
  assert.equal(persons.find(p => p.uid === 'A').active, 1);
  assert.equal(persons.find(p => p.uid === 'B').active, 0);
  assert.equal(persons.find(p => p.uid === 'C').active, 1); // blank = active
});

// ── toCSV / template / personToRows ────────────────────────────────────────
test('toCSV round-trips through parseCSV', () => {
  const rows = [
    { uid: 'P1', first_name: 'Sarah', last_name: 'Chen', appt: '', address: 'Apt 4, Main Rd', department: 'Ops', phone: '', email: '', active: '1', card_number: '111', card_type: 'card', card_label: '', card_status: 'active', facility_code: '', doors: 'Door A, Door B', schedule: '' },
  ];
  const csv = toCSV(rows);
  const back = parseCSV(csv);
  assert.equal(back.length, 1);
  assert.equal(back[0].address, 'Apt 4, Main Rd');
  assert.equal(back[0].doors, 'Door A, Door B');
  assert.equal(back[0].uid, 'P1');
});

test('templateRow has the canonical headers', () => {
  const row = templateRow();
  const csv = toCSV([row]);
  assert.match(csv.split('\r\n')[0], /^uid,first_name,last_name,appt,address,department,phone,email,active,card_number,card_type,card_label,card_status,facility_code,personnel_id,doors,schedule$/);
});

test('personToZkRows / toZkCSV emit the ZK import layout', () => {
  const p = {
    first_name: 'Alex', last_name: 'Rivera', phone: '0400',
    dept_name: 'Example Estate', dept_number: 2,
    tokens: [{ pin: 214, number: '1001' }],
  };
  const rows = personToZkRows(p);
  assert.equal(rows[0]['Personnel ID'], '214');
  assert.equal(rows[0]['Department Number'], '2');
  assert.equal(rows[0]['Card Number'], '1001');
  const csv = toZkCSV(rows);
  assert.match(csv.split('\r\n')[0],
    /^Personnel ID,First Name,Last Name,Department Number,Department Name,Mobile Phone,Card Number$/);
  assert.match(csv, /^214,Alex,Rivera,2,Example Estate,0400,1001$/m);
});

test('personToRows includes the per-card personnel_id (board pin)', () => {
  const rows = personToRows({ uid: 'EX1-008', first_name: 'Unit', last_name: '08', tokens: [{ number: '1001', pin: 165, type: 'card', status: 'active' }] });
  assert.equal(rows[0].personnel_id, '165');
});

test('personToRows emits one row per token and a card-less row for no tokens', () => {
  const person = {
    uid: 'P1', first_name: 'Sarah', last_name: 'Chen', appt: '', address: '',
    dept_name: 'Ops', phone: '', email: '', active: 1,
    access: [{ door_name: 'Test Door 1', schedule_name: '24 / 7' }],
    tokens: [
      { number: '111', type: 'card', label: 'Main', status: 'active', facility_code: '' },
      { number: '222', type: 'fob', label: 'Spare', status: 'active', facility_code: '' },
    ],
  };
  const rows = personToRows(person);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].card_number, '111');
  assert.equal(rows[1].card_number, '222');
  assert.equal(rows[0].doors, 'Test Door 1');

  const noTok = personToRows({ ...person, tokens: [] });
  assert.equal(noTok.length, 1);
  assert.equal(noTok[0].card_number, '');
});

// ── UID mapping (lib/zkUidMap + autoUidMap) ────────────────────────────────
const { buildUidMap, classifyUnit } = require('../lib/zkUidMap');

test('classifyUnit maps Unit/WTH/TH labels to the right prefixes', () => {
  assert.deepEqual(classifyUnit('Unit 08'), { prefix: 'EX1', num: 8, hi: 50 });
  assert.deepEqual(classifyUnit('WTH 05'), { prefix: 'EX2', num: 5, hi: 22 });
  assert.deepEqual(classifyUnit('TH 19'), { prefix: 'EX3', num: 19, hi: 28 });
  assert.equal(classifyUnit('Alex Rivera'), null);
  assert.equal(classifyUnit(''), null);
});

test('UID prefixes honour UID_PREFIX_* env overrides', () => {
  const keys = ['UID_PREFIX_UNIT', 'UID_PREFIX_WTH', 'UID_PREFIX_TH', 'UID_PREFIX_STAFF'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  process.env.UID_PREFIX_UNIT = 'U1';
  process.env.UID_PREFIX_WTH = 'W1';
  process.env.UID_PREFIX_TH = 'T1';
  process.env.UID_PREFIX_STAFF = 'SVC';
  try {
    assert.equal(classifyUnit('Unit 08').prefix, 'U1');
    assert.equal(classifyUnit('WTH 05').prefix, 'W1');
    assert.equal(classifyUnit('TH 19').prefix, 'T1');
    const { map } = buildUidMap([{ pin: '1', name: 'Jordan' }]);
    assert.equal(map['1'], 'SVC-001');
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('buildUidMap maps unit credentials to one uid and staff to contractors', () => {
  const persons = [
    { pin: '108', name: 'Unit 08' },   // pool card
    { pin: '165', name: 'Unit 08' },   // fob 1
    { pin: '166', name: 'Unit 08' },   // fob 2
    { pin: '292', name: 'Unit 08' },   // remote 1
    { pin: '293', name: 'Unit 08' },   // remote 2
    { pin: '912', name: 'Alex' },      // contractor
    { pin: '907', name: 'Jordan' },    // contractor
  ];
  const { map, units, staff } = buildUidMap(persons);
  assert.equal(map['108'], 'EX1-008');
  assert.equal(map['165'], 'EX1-008');
  assert.equal(map['292'], 'EX1-008');
  assert.equal(units['EX1-008'].length, 5); // all five credentials merge
  assert.equal(map['907'], 'STF-001');      // sorted by pin: 907 before 912
  assert.equal(map['912'], 'STF-002');
  assert.equal(staff.length, 2);
});

test('buildUidMap respects the finite unit ranges', () => {
  const persons = [
    { pin: '101', name: 'Unit 50' },
    { pin: '505', name: 'WTH 22' },
    { pin: '52430', name: 'TH 28' },
  ];
  const { map } = buildUidMap(persons);
  assert.equal(map['101'], 'EX1-050');
  assert.equal(map['505'], 'EX2-022');
  assert.equal(map['52430'], 'EX3-028');
});

test('autoUidMap returns a map for ZK layout and null for axsys', () => {
  const zk = parseCSV('Personnel ID,First Name,Last Name\n108,Unit 08,Pool\n165,Unit 08,Fob\n907,Jordan,Lee\n');
  const m = autoUidMap(zk);
  assert.equal(m['108'], 'EX1-008');
  assert.equal(m['165'], 'EX1-008');
  assert.equal(m['907'], 'STF-001');

  const axsys = parseCSV('uid,first_name,last_name\nP1,A,B\n');
  assert.equal(autoUidMap(axsys), null);
});

test('buildPlan with uidMap merges multiple cards onto the mapped uid', () => {
  const rows = parseCSV([
    'Personnel ID,First Name,Last Name,Card Number',
    '108,Unit 08,Example Court,1001',
    '165,Unit 08,Fob One,1002',
    '166,Unit 08,Fob Two,1003',
  ].join('\n'));
  const { layout, persons, errors } = buildPlan(rows, {
    uidMap: { '108': 'EX1-008', '165': 'EX1-008', '166': 'EX1-008' },
  });
  assert.equal(layout, 'zk');
  assert.equal(errors.length, 0);
  assert.equal(persons.length, 1);
  assert.equal(persons[0].uid, 'EX1-008');
  assert.equal(persons[0].tokens.length, 3);
  assert.equal(persons[0].first_name, 'Unit 08');
  // Each card keeps its own ZK board pin (the raw personnel id — verified
  // against the ZKBio command log / acc_transaction) — deleting one card never
  // touches the others, and the board state matches ZK exactly.
  const pins = persons[0].tokens.map(t => t.pin).sort();
  assert.deepEqual(pins, ['108', '165', '166']);
});

// ── Re-importing an old ZK export into already-converted data ────────────────
const { existingUidMap, splitUnmapped } = require('../lib/personImport');
{
  const zk = parseCSV([
    'Personnel ID,First Name,Last Name,Department Number,Department Name,Mobile Phone,Card Number',
    '4981962,Unit 08,,1,Residents,,1111',     // pin already on 1WR-01
    '1396197,Unit 08,,1,Residents,,2222',     // card already on 1WR-01 (pin differs)
    '9990001,Unit 99,,1,Residents,,3333',     // unknown everywhere
  ].join('\n'));
  const existing = [
    { pin: 4981962, number: '1111', uid: '1WR-01' },
    { pin: 5, number: '2222', uid: '1WR-01' },
  ];

  test('existingUidMap maps an old Personnel ID to the person already holding its pin or card', () => {
    const m = existingUidMap(zk, existing);
    assert.deepEqual(m, { '4981962': '1WR-01', '1396197': '1WR-01' });
  });

  test('existingUidMap is empty for non-ZK layouts', () => {
    const rows = parseCSV('uid,first_name,last_name,card_number\n1WR-01,A,B,1111');
    assert.deepEqual(existingUidMap(rows, existing), {});
  });

  test('existingUidMap applied to the plan, matched rows merge into the dwelling person and the rest are unmapped', () => {
    const plan = buildPlan(zk, { uidMap: existingUidMap(zk, existing) });
    const { ok, unmapped } = splitUnmapped(plan.persons);
    assert.deepEqual(ok.map(p => p.uid), ['1WR-01']);
    assert.equal(ok[0].tokens.length, 2);
    assert.deepEqual(unmapped.map(p => p.uid), ['9990001']);
  });
}

// ── Mapping file (old Personnel ID -> new person ID) ─────────────────────────
const { parseUidMapCsv } = require('../lib/personImport');
test('parseUidMapCsv reads old_pin/proposed_uid, skips blanks, rejects bad ids', () => {
  const r = parseUidMapCsv('old_pin,proposed_uid,flags\n101,1WR-001,\n102,,decide later\n103,1wr-4,\n104,CON-001,\n');
  assert.deepEqual(r.map, { '101': '1WR-001', '104': 'CON-001' });
  assert.equal(r.errors.length, 1);
});
test('parseUidMapCsv needs both columns', () => {
  const r = parseUidMapCsv('a,b\n1,2\n');
  assert.deepEqual(r.map, {});
  assert.equal(r.errors.length, 1);
});
test('parseUidMapCsv keeps the first of conflicting duplicates', () => {
  const r = parseUidMapCsv('old_pin,proposed_uid\n7,1WR-001\n7,1WR-002\n');
  assert.deepEqual(r.map, { '7': '1WR-001' });
  assert.equal(r.errors.length, 1);
});

// ── personAccess ───────────────────────────────────────────────────────────
test('buildSnapshots keys access by uid and skips people with none', () => {
  const { buildSnapshots } = require('../lib/personAccess');
  const s = buildSnapshots(
    [{ id: 1, uid: '1WR-001' }, { id: 2, uid: '1WR-002' }, { id: 3, uid: '' }],
    [{ person_id: 1, card: '1117177', group_id: 5 }],
    [{ person_id: 1, door_id: 2, schedule_id: 1, access_level: 'L' }, { person_id: 3, door_id: 1, schedule_id: 1, access_level: 'L' }]
  );
  assert.equal(s.length, 1);
  assert.deepEqual(s[0], { uid: '1WR-001', groups: [{ card: '1117177', group_id: 5 }], rules: [{ door_id: 2, schedule_id: 1, access_level: 'L' }] });
});

test('parseCSV skips the one-cell title line of a ZKBio export', () => {
  const { parseCSV, detectLayout } = require('../lib/personImport');
  const rows = parseCSV('"Person",\n"Personnel ID","First Name","Last Name","Card Number",\n"101","Unit 01","Pool","123",\n');
  assert.equal(rows.length, 1);
  assert.equal(detectLayout(rows), 'zk');
  assert.equal(rows[0]['Personnel ID'], '101');
});
