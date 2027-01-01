import React, { useState, useEffect, useRef } from 'react';
import { siteToday } from '../lib/siteTime.js';
import { persons as personsApi, departments as deptsApi, groups as groupsApi, schedules as schedApi, mobile as mobileApi } from '../api.js';
import { useApi, useMutation } from '../hooks/useApi.js';
import { useAuth } from '../context/AuthContext.jsx';
import {
  Modal, SCHED_COLORS,
  LoadingSpinner, ErrorBanner, ConnectionStatus,
} from '../components/shared.jsx';

/* ── Dual-list group transfer (available ↔ assigned) ─────────── */
// Every door a person can open (own rules + groups on active cards), from the server.
// Falls back to the rule count for an older server that doesn't send door_count.
const doorCount = p => (p.door_count ?? (p.access || []).length);

function GroupTransfer({ groups = [], value = [], onAdd, onRemove }) {
  const [selAvail, setSelAvail] = useState([]);
  const [selAssigned, setSelAssigned] = useState([]);
  const ids = new Set(value);
  const available = groups.filter(g => !ids.has(g.id));
  const assigned  = groups.filter(g => ids.has(g.id));

  const toggle = (list, setList, id) =>
    setList(p => p.includes(id) ? p.filter(x => x !== id) : [...p, id]);

  const col = (header, list, selected, onToggle) => (
    <div style={{ flex:1, minWidth:0 }}>
      <div style={{ fontSize:12, fontWeight:700, textTransform:'uppercase', letterSpacing:'.05em', color:'var(--slate-400)', marginBottom:6 }}>{header} <span style={{ color:'var(--slate-300)' }}>({list.length})</span></div>
      <div style={{ height:180, overflow:'auto', border:'1px solid var(--border2)', borderRadius:8, padding:6, background:'var(--surface2)' }}>
        {list.length === 0
          ? <div style={{ color:'var(--slate-300)', fontSize:12, padding:8 }}>No {header.toLowerCase()}</div>
          : list.map(g => (
              <button type="button" key={g.id}
                onClick={() => onToggle(g.id)}
                style={{
                  display:'flex', width:'100%', justifyContent:'space-between', alignItems:'center', gap:6,
                  padding:'6px 8px', marginBottom:4, borderRadius:6, border:'1px solid var(--border)',
                  background: selected.includes(g.id) ? 'var(--indigo-light)' : 'var(--surface)',
                  color:'var(--slate-700)', fontSize:13, textAlign:'left',
                  borderColor: selected.includes(g.id) ? 'var(--indigo)' : 'var(--border)',
                }}>
                <span style={{ display:'flex', alignItems:'center', gap:6 }}>
                  <i className="ti ti-users-group" style={{ fontSize:13.5, color:'var(--slate-400)' }}/>
                  {g.name}
                </span>
                <span style={{ fontSize:12, color:'var(--slate-400)', fontFamily:'DM Mono' }}>{g.door_count ?? '0'}</span>
              </button>
            ))}
      </div>
    </div>
  );

  return (
    <div style={{ display:'flex', gap:10, alignItems:'stretch' }}>
      {col('Available', available, selAvail, id => toggle(selAvail, setSelAvail, id))}
      <div style={{ display:'flex', flexDirection:'column', justifyContent:'center', gap:6, flexShrink:0 }}>
        <button type="button" className="sm" title="Assign selected" disabled={!selAvail.length} onClick={() => { onAdd(selAvail); setSelAvail([]); }}><i className="ti ti-chevron-right"/></button>
        <button type="button" className="sm" title="Assign all" disabled={!available.length} onClick={() => { onAdd(available.map(g => g.id)); setSelAvail([]); }}><i className="ti ti-chevrons-right"/></button>
        <button type="button" className="sm" title="Unassign selected" disabled={!selAssigned.length} onClick={() => { onRemove(selAssigned); setSelAssigned([]); }}><i className="ti ti-chevron-left"/></button>
        <button type="button" className="sm" title="Unassign all" disabled={!assigned.length} onClick={() => { onRemove(assigned.map(g => g.id)); setSelAssigned([]); }}><i className="ti ti-chevrons-left"/></button>
      </div>
      {col('Assigned', assigned, selAssigned, id => toggle(selAssigned, setSelAssigned, id))}
    </div>
  );
}

/* ── Token / Card Modal ──────────────────────────────────────── */
// Cards are managed uniformly. The one exception is a phone (type 'mobile'): its number comes
// from the phone range and the phone is set up afterwards from the card list (PhoneSetupModal).
function TokenModal({ token, personId, onClose, onSaved }) {
  const blank = { type:'card', number:'', facility_code:'', label:'', status:'active', pin:'', schedule_override_id:'',
    issued_date: siteToday(), expiry_date:'' };
  const [f, setF] = useState(token ? {
    type: token.type || 'card', number: token.number, facility_code: token.facility_code || '',
    label: token.label || '', status: token.status,
    pin: token.pin != null ? String(token.pin) : '',
    schedule_override_id: token.schedule_override_id ? String(token.schedule_override_id) : '',
    issued_date: token.issued_date ? token.issued_date.slice(0,10) : '',
    expiry_date: token.expiry_date ? token.expiry_date.slice(0,10) : '',
  } : blank);
  const [selectedGroupIds, setSelectedGroupIds] = useState((token?.groups || []).map(g => g.id));
  const [save, { loading, error }] = useMutation();
  const { data: allGroups = [] } = useApi(() => groupsApi.list(), []);
  const { data: allScheds = [] } = useApi(() => schedApi.list(), []);
  const upd = k => e => setF({ ...f, [k]: e.target.value });
  const [kindError, setKindError] = useState(null);

  // Switching a new card to Phone fills in an unused phone number.
  const setKind = async kind => {
    setKindError(null);
    if (kind !== 'mobile') { setF(p => ({ ...p, type: kind })); return; }
    setF(p => ({ ...p, type: 'mobile', label: p.label || 'Phone' }));
    try {
      const n = await mobileApi.nextNumber();
      setF(p => (p.type === 'mobile' && !p.number ? { ...p, number: n.number, facility_code: n.facility_code } : p));
    } catch (err) {
      setKindError(err.message);
    }
  };

  const handleSave = async () => {
    await save(async () => {
      const payload = {
        ...f,
        facility_code: f.facility_code || null,
        expiry_date: f.expiry_date || null,
        group_ids: selectedGroupIds,
        schedule_override_id: f.schedule_override_id ? Number(f.schedule_override_id) : null,
      };
      if (token?.id) await personsApi.updateToken(personId, token.id, payload);
      else           await personsApi.addToken(personId, payload);
    });
    onSaved();
  };

  return (
    <Modal title={token?.id ? (f.type === 'mobile' ? 'Edit Phone' : 'Edit Card') : 'Add Card'} onClose={onClose}>
      <ErrorBanner error={error || kindError}/>
      {!token?.id && (
        <div className="field"><label htmlFor="card-kind">Kind</label>
          <select id="card-kind" name="type" value={f.type === 'mobile' ? 'mobile' : 'card'} onChange={e => setKind(e.target.value)}>
            <option value="card">Card or fob</option>
            <option value="mobile">Phone (Bluetooth door reader)</option>
          </select>
          {f.type === 'mobile' && <div style={{ fontSize:12, color:'var(--slate-400)', marginTop:2 }}>The phone gets this number like a card. After saving, use the <i className="ti ti-qrcode"/> button on the card to set up the phone.</div>}
        </div>
      )}
      <div className="field"><label htmlFor="card-label">Label</label><input id="card-label" name="label" value={f.label} onChange={upd('label')} placeholder="e.g. Access Card – Primary"/></div>
      <div className="grid2">
        <div className="field"><label htmlFor="card-facility-code">Facility Code</label><input id="card-facility-code" name="facility_code" value={f.facility_code} onChange={upd('facility_code')} placeholder="e.g. 12"/></div>
        <div className="field"><label htmlFor="card-number">Card Number</label><input id="card-number" name="number" value={f.number} onChange={upd('number')}/></div>
      </div>
      <div className="field"><label htmlFor="card-hours">Hours</label>
        <select id="card-hours" name="schedule_override_id" value={f.schedule_override_id} onChange={upd('schedule_override_id')}>
          <option value="">Use each group's hours (default)</option>
          {allScheds.map(sc => <option key={sc.id} value={String(sc.id)}>Always use: {sc.name}</option>)}
        </select>
        <div style={{ fontSize:12, color:'var(--slate-400)', marginTop:2 }}>Only changes doors whose group limits the hours (for example the pool and tennis court). Doors that are already 24/7 stay 24/7. Pick a 24-hour schedule to give this card pool and tennis at any time.</div>
      </div>
      <div className="grid3">
        <div className="field"><label htmlFor="card-issued">Issued</label><input id="card-issued" name="issued_date" type="date" value={f.issued_date} onChange={upd('issued_date')}/></div>
        <div className="field"><label htmlFor="card-expires">Expires</label><input id="card-expires" name="expiry_date" type="date" value={f.expiry_date} onChange={upd('expiry_date')}/></div>
        <div className="field"><label htmlFor="card-status">Status</label>
          <select id="card-status" name="status" value={f.status} onChange={upd('status')}>
            {['active','inactive','suspended','lost','expired'].map(s => <option key={s}>{s}</option>)}
          </select>
        </div>
      </div>

      {/* Group assignment — dual-list transfer */}
      <div className="field">
        <label>Access Groups</label>
        <GroupTransfer
          groups={allGroups}
          value={selectedGroupIds}
          onAdd={list => setSelectedGroupIds(p => [...new Set([...p, ...list])])}
          onRemove={list => setSelectedGroupIds(p => p.filter(x => !list.includes(x)))}
        />
        <div style={{ fontSize:12, color:'var(--slate-400)', marginTop:4 }}>Move groups to the right to give this card door access.</div>
      </div>

      {f.status === 'lost' && (
        <div style={{ background:'#fff5f5', border:'1px solid var(--rose)', borderRadius:6, padding:'8px 12px', fontSize:13, color:'var(--rose)', marginBottom:12 }}>
          <i className="ti ti-alert-triangle" style={{ marginRight:6 }}/>Lost cards are immediately blocked at all readers.
        </div>
      )}
      <div className="modal-actions">
        <button onClick={onClose}>Cancel</button>
        <button className="primary" onClick={handleSave} disabled={loading || !f.number}>
          {loading ? 'Saving…' : 'Save Card'}
        </button>
      </div>
    </Modal>
  );
}

/* ── Phone setup (QR code for the phone page) ────────────────── */
const codeLife = min => {
  const [n, unit] = min % 1440 === 0 ? [min / 1440, 'day'] : min % 60 === 0 ? [min / 60, 'hour'] : [min, 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
};

function PhoneSetupModal({ token, onClose, onMoved }) {
  const { data: st, loading, error, refetch } = useApi(() => mobileApi.token(token.id), [token.id]);
  const [make, { loading: making, error: makeError }] = useMutation();
  const [code, setCode] = useState(null);
  const [copied, setCopied] = useState(false);
  const [moved, setMoved] = useState(null);      // the reply to "Move to new phone"
  const used = st && st.number_used;             // a phone had this number, so another one needs a new number
  const base = `${window.location.origin}${import.meta.env.BASE_URL}`;

  const makeCode = async () => {
    try { setCode(await make(() => mobileApi.enrolCode(token.id, base))); } catch (_) { /* shown in the banner */ }
    refetch();
  };
  const move = async () => {
    const old = st.device_name ? `"${st.device_name}"` : 'The phone set up before';
    if (!window.confirm(`Set up a different phone?\n\n${old} will stop opening doors, and this card gets a new number. Its access groups, hours and expiry stay the same.`)) return;
    try {
      const r = await make(() => mobileApi.move(token.id, base));
      setCode(r); setMoved(r);
    } catch (_) { /* shown in the banner */ }
    refetch();
  };
  const close = () => { onClose(); if (moved) onMoved(); };   // the card list still shows the old number
  const copy = async () => {
    try { await navigator.clipboard.writeText(code.url); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch (_) {}
  };
  const when = d => (d ? new Date(d).toLocaleString() : '');

  return (
    <Modal title={`Set up phone — ${token.label || 'Phone'}`} onClose={close}>
      <ErrorBanner error={error || makeError}/>
      {loading && <LoadingSpinner/>}
      {st && !st.enabled && (
        <p>Phone setup is not switched on for this server. An administrator needs to set <code>MOBILE_ISSUER_KEY</code> (see docs/BLE-PILOT.md).</p>
      )}
      {st && st.enabled && (<>
        <p style={{ marginTop:0 }}>Card number <b style={{ fontFamily:'DM Mono' }}>{st.card || token.number}</b>.{' '}
          {st.enrolled
            ? <>Set up on <b>{st.device_name || 'a phone'}</b> on {when(st.enrolled_at)}, valid until {when(st.not_after)} (the phone renews it by itself).</>
            : 'No phone set up yet.'}
        </p>
        {!code && !used && (
          <p>Make a one-time setup code, then scan it with the phone (Chrome on Android). The code works once{st.code_pending_until ? `; the last one is valid until ${when(st.code_pending_until)}` : ''}.</p>
        )}
        {used && !code && (
          <div style={{ fontSize:13, color:'var(--slate-400)' }}>For a different phone, or after the app was reinstalled, press <b>Move to new phone</b>. The old phone stops opening doors.</div>
        )}
        {moved && (
          <div style={{ marginBottom:10, padding:'8px 12px', borderRadius:6, fontSize:13, background: moved.sync_off.length ? '#fef3c7' : '#d1fae5', color: moved.sync_off.length ? '#92400e' : '#065f46' }}>
            {moved.sync_off.length
              ? <><b>The old phone may still open doors.</b> Automatic sync is off for {moved.sync_off.join(', ')}. An admin needs to go to <b>System → Devices &amp; Doors</b>, open <b>Board sync</b> and press <b>Apply changes now</b>.</>
              : <>The old phone stops opening doors as soon as the boards update, normally within a minute.</>}
          </div>
        )}
        {code && (
          <div style={{ textAlign:'center' }}>
            <img src={code.qr} alt="Setup QR code" width={240} height={240} style={{ imageRendering:'pixelated', background:'#fff', padding:6, borderRadius:8 }}/>
            <div style={{ fontSize:13, color:'var(--slate-400)', margin:'6px 0' }}>Scan with the phone's camera, or send the link. Works once, within {codeLife(code.minutes)}.</div>
            <button className="xs" onClick={copy}><i className="ti ti-copy"/> {copied ? 'Copied' : 'Copy link'}</button>
          </div>
        )}
      </>)}
      <div className="modal-actions">
        <button onClick={close}>Close</button>
        {st && st.enabled && used && !code && (
          <button className="primary" onClick={move} disabled={making}>{making ? 'Moving…' : 'Move to new phone'}</button>
        )}
        {st && st.enabled && !used && (
          <button className="primary" onClick={makeCode} disabled={making}>{making ? 'Making…' : code ? 'Make a new code' : 'Make setup code'}</button>
        )}
      </div>
    </Modal>
  );
}

/* ── Person Modal ────────────────────────────────────────────── */
function PersonModal({ person, onClose, onSaved, onChanged, openCard }) {
  const blank = { uid: '', first_name:'', last_name:'', phone:'', email:'',
                  dept_id:'', appt:'', address:'', tokens:[] };
  const [f, setF] = useState(person ? {
    uid: person.uid, first_name: person.first_name, last_name: person.last_name,
    phone: person.phone || '', email: person.email || '', dept_id: person.dept_id || '',
    appt: person.appt || '', address: person.address || '',
    tokens: person.tokens || [],
  } : blank);
  const [tokenModal, setTokenModal] = useState(() => {   // arrived from Access History: start on the new card's edit dialog
    const t = openCard && ((person && person.tokens) || []).find(x => String(x.number) === String(openCard));
    return t ? { mode: 'edit', token: t } : null;
  });
  const [save, { loading, error }]  = useMutation();
  useEffect(() => { if (person?.tokens) setF(p => ({ ...p, tokens: person.tokens })); }, [person?.tokens]);   // card changes show without closing
  const [delCard, { loading: deletingCard }] = useMutation();
  const { data: depts = [], loading: deptsLoading } = useApi(() => deptsApi.list(), []);
  const safeDepts = depts || [];
  const upd = k => e => setF({ ...f, [k]: e.target.value });

  // A NEW person's Person ID comes from the department: picking one shows the next
  // number as a preview (e.g. 1WR-051). The server assigns the real number when the
  // person is saved, so nothing is used up if the form is cancelled.
  const [uidNote, setUidNote] = useState('');
  const uidAsk = useRef(0);
  const onDeptChange = async (e) => {
    const dept_id = e.target.value;
    setF(prev => ({ ...prev, dept_id }));
    if (person) return;
    const ask = ++uidAsk.current;
    setF(prev => ({ ...prev, uid: '' }));
    setUidNote(dept_id ? 'Working out the next number…' : '');
    if (!dept_id) return;
    try {
      const { uid } = await personsApi.nextUid(dept_id);
      if (ask !== uidAsk.current) return;
      setF(prev => ({ ...prev, uid: uid || '' }));
      setUidNote('');
    } catch (_) {
      if (ask === uidAsk.current) setUidNote('This department has no Person ID prefix: set one under System → Departments.');
    }
  };

  const handleSave = async () => {
    if (!person && !f.uid) {
      window.alert(uidNote && f.dept_id ? uidNote : 'Choose a department: the Person ID is numbered from it.');
      return;
    }
    if (person && !String(f.uid || '').trim()) {
      window.alert('The Person ID cannot be blank.');
      return;
    }
    await save(async () => {
      const payload = {
        uid: person ? f.uid : undefined, first_name: f.first_name, last_name: f.last_name,
        phone: f.phone || null, email: f.email || null,
        dept_id: f.dept_id || null, appt: f.appt || null, address: f.address || null,
        tokens: person ? undefined : f.tokens,
      };
      if (person?.id) {
        await personsApi.update(person.id, payload);
      } else {
        await personsApi.create(payload);
      }
    });
    onSaved();
  };

  const handleDeleteCard = async (tid) => {
    if (!window.confirm('Delete this card?')) return;
    await delCard(() => personsApi.deleteToken(person.id, tid));
    (onChanged || onSaved)();
  };

  return (
    <Modal title={person ? `Edit — ${person.first_name} ${person.last_name}` : 'Add Person'} onClose={onClose} wide noBackdropClose>
      <ErrorBanner error={error}/>
      {deptsLoading
        ? <div style={{padding:'40px',textAlign:'center',color:'var(--slate-400)'}}><i className="ti ti-loader-2" style={{fontSize:20}}/><div style={{marginTop:8}}>Loading…</div></div>
        : <>

      {/* UID bar */}
      <div style={{ display:'flex', alignItems:'center', gap:10, padding:'8px 12px', background:'var(--indigo-light)', borderRadius:6, marginBottom:16, border:'1px solid rgba(79,70,229,.15)' }}>
        <i className="ti ti-fingerprint" style={{ color:'var(--indigo)', fontSize:14 }}/>
        <span style={{ fontSize:12, color:'var(--slate-500)', fontWeight:500, textTransform:'uppercase', letterSpacing:'.05em' }}>Person ID</span>
        {person ? <>
          <span style={{ fontFamily:'DM Mono', fontSize:14, fontWeight:500, color:'var(--indigo)', flex:1 }}>{f.uid}</span>
          <input value={f.uid} onChange={e => setF({ ...f, uid: e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g,'') })}
            style={{ width:120, fontFamily:'DM Mono', fontSize:13.5, textAlign:'center', letterSpacing:'.05em' }}
            maxLength={9} id="person-uid" name="uid" aria-label="Person ID"/>
        </> : <>
          <span style={{ fontFamily:'DM Mono', fontSize:14, fontWeight:500, color:'var(--indigo)' }}>{f.uid}</span>
          <span style={{ fontSize:12.5, color: uidNote.startsWith('This') ? 'var(--rose)' : 'var(--slate-500)', flex:1 }}>
            {uidNote || (f.uid ? 'assigned when you save' : 'choose a department below')}
          </span>
        </>}
      </div>

      <div className="grid2">
        <div className="field"><label htmlFor="person-first-name">First Name</label><input id="person-first-name" name="first_name" value={f.first_name} onChange={upd('first_name')}/></div>
        <div className="field"><label htmlFor="person-last-name">Last Name</label><input id="person-last-name" name="last_name" value={f.last_name} onChange={upd('last_name')}/></div>
      </div>
      <div className="field"><label htmlFor="person-address">Address</label><input id="person-address" name="address" value={f.address} onChange={upd('address')} placeholder="Street, Suburb, State Postcode"/></div>
      <div className="grid2">
        <div className="field"><label htmlFor="person-appt">Apartment / Suite</label><input id="person-appt" name="appt" value={f.appt} onChange={upd('appt')}/></div>
        <div className="field"><label htmlFor="person-dept">Department</label>
          <select id="person-dept" name="dept_id" value={f.dept_id} onChange={onDeptChange}>
            <option value="">— Select —</option>
            {safeDepts.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </div>
      </div>
      <div className="grid2">
        <div className="field"><label htmlFor="person-phone">Phone</label><input id="person-phone" name="phone" value={f.phone} onChange={upd('phone')}/></div>
        <div className="field"><label htmlFor="person-email">Email</label><input id="person-email" name="email" value={f.email} onChange={upd('email')}/></div>
      </div>

      {/* Cards */}
      <div className="divider"/>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:12 }}>
        <span style={{ fontWeight:600, fontSize:13.5 }}>Cards / Credentials</span>
        {person ? (
          <button className="sm" onClick={() => setTokenModal({ mode:'add' })}>+ Add Card</button>
        ) : (
          <button className="sm" onClick={() => setTokenModal({ mode:'new' })}>+ Add Card</button>
        )}
      </div>
      {f.tokens.length === 0 && <div style={{ color:'var(--slate-400)', fontSize:13.5, paddingBottom:4 }}>No cards assigned.</div>}
      {f.tokens.map((t, i) => (
        <div key={t.id || i} style={{ display:'flex', alignItems:'center', gap:10, marginBottom:6, padding:'8px 12px', background:'var(--surface2)', borderRadius:8, border:'1px solid var(--border)' }}>
          <div className="token-icon" style={{ width:26, height:26, background:'var(--indigo-light)' }}><i className={`ti ${t.type === 'mobile' ? 'ti-device-mobile' : 'ti-credit-card'}`} style={{ color:'var(--indigo)', fontSize:14 }}/></div>
          <span style={{ flex:1, fontSize:13.5 }}>{t.label || (t.type === 'mobile' ? 'Phone' : 'Card')}</span>
          {(t.groups && t.groups.length > 0)
            ? <span className="badge b-indigo" style={{ fontSize:12 }}>{t.groups.length} group{t.groups.length !== 1 ? 's' : ''}</span>
            : <span className="badge b-slate" style={{ fontSize:12 }}>No group</span>
          }
          <span style={{ fontFamily:'DM Mono', fontSize:13, color:'var(--slate-400)' }}>{t.number}</span>
          <span className={`badge ${t.status==='active' ? 'b-emerald' : t.status==='lost' ? 'b-rose' : 'b-slate'}`}>{t.status}</span>
          {!person
            ? <button className="ghost xs" onClick={() => setF({ ...f, tokens: f.tokens.filter((_,j) => j!==i) })}>×</button>
            : (
              <div style={{ display:'flex', gap:4 }}>
                {t.type === 'mobile' && <button className="ghost xs" title="Set up phone" onClick={() => setTokenModal({ mode:'phone', token:t })}><i className="ti ti-qrcode"/></button>}
                <button className="ghost xs" title="Edit card" onClick={() => setTokenModal({ mode:'edit', token:t })}><i className="ti ti-edit"/></button>
                <button className="ghost xs" style={{ color:'var(--rose)' }} title="Delete card" disabled={deletingCard} onClick={() => handleDeleteCard(t.id)}><i className="ti ti-trash"/></button>
              </div>
            )
          }
        </div>
      ))}

      <div className="modal-actions">
        <button onClick={onClose}>Cancel</button>
        <button className="primary" onClick={handleSave} disabled={loading || !f.first_name || !f.last_name}>
          {loading ? 'Saving…' : 'Save Person'}
        </button>
      </div>

      {/* Inline card builder for new persons (not yet saved, so no person ID) */}
      {tokenModal?.mode === 'new' && (
        <Modal title="Add Card" onClose={() => setTokenModal(null)}>
          <NewTokenInline
            onAdd={tok => { setF(p => ({ ...p, tokens: [...p.tokens, tok] })); setTokenModal(null); }}
            onClose={() => setTokenModal(null)}
          />
        </Modal>
      )}
      {/* API-connected card modal for existing persons: add (null) or edit (existing) */}
      {tokenModal?.mode === 'phone' && person?.id && (
        <PhoneSetupModal token={tokenModal.token} onClose={() => setTokenModal(null)} onMoved={() => (onChanged || onSaved)()}/>
      )}

      {(tokenModal?.mode === 'add' || tokenModal?.mode === 'edit') && person?.id && (
        <TokenModal
          token={tokenModal.token || null}
          personId={person.id}
          onClose={() => setTokenModal(null)}
          onSaved={() => { setTokenModal(null); (onChanged || onSaved)(); }}
        />
      )}
      </>}
    </Modal>
  );
}

/* Lightweight card builder for new (unsaved) persons */
function NewTokenInline({ onAdd, onClose }) {
  const [f, setF] = useState({ type:'card', number:'', facility_code:'', label:'', status:'active',
    issued_date: siteToday(), expiry_date:'', group_ids: [] });
  const [selectedGroupIds, setSelectedGroupIds] = useState([]);
  const { data: allGroups = [] } = useApi(() => groupsApi.list(), []);
  const upd = k => e => setF({ ...f, [k]: e.target.value });
  return <>
    <div className="field"><label htmlFor="newtoken-label">Label</label><input id="newtoken-label" name="label" value={f.label} onChange={upd('label')} placeholder="e.g. Access Card – Primary"/></div>
    <div className="grid2">
      <div className="field"><label htmlFor="newtoken-facility-code">Facility Code</label><input id="newtoken-facility-code" name="facility_code" value={f.facility_code} onChange={upd('facility_code')}/></div>
      <div className="field"><label htmlFor="newtoken-number">Card Number</label><input id="newtoken-number" name="number" value={f.number} onChange={upd('number')}/></div>
    </div>
    <div className="grid2">
      <div className="field"><label htmlFor="newtoken-issued">Issued</label><input id="newtoken-issued" name="issued_date" type="date" value={f.issued_date} onChange={upd('issued_date')}/></div>
      <div className="field"><label htmlFor="newtoken-expires">Expires</label><input id="newtoken-expires" name="expiry_date" type="date" value={f.expiry_date} onChange={upd('expiry_date')}/></div>
    </div>
    <div className="field">
      <label>Access Groups</label>
      <GroupTransfer
        groups={allGroups}
        value={selectedGroupIds}
        onAdd={list => setSelectedGroupIds(p => [...new Set([...p, ...list])])}
        onRemove={list => setSelectedGroupIds(p => p.filter(x => !list.includes(x)))}
      />
    </div>
    <div className="modal-actions">
      <button onClick={onClose}>Cancel</button>
      <button className="primary" onClick={() => onAdd({ ...f, group_ids: selectedGroupIds, id: 'new-' + Date.now() })} disabled={!f.number}>Add</button>
    </div>
  </>;
}

/* ── Personnel Screen ────────────────────────────────────────── */
export default function PersonnelScreen({ schedules = [] }) {
  const { currentUser } = useAuth();
  const { data: persons = [], loading, error, refetch } = useApi(() => personsApi.list(), []);
  const [modal,    setModal]     = useState(null);
  const [expanded, setExpanded]  = useState({});
  const [openUid] = useState(() => { try { return sessionStorage.getItem('axsys.openPerson') || ''; } catch (_) { return ''; } });   // set by Access History
  const [filters,  setFilters]   = useState(openUid ? { uid: openUid } : {});
  const [openCardNo, setOpenCardNo] = useState('');   // card to open for editing once the person's window is up
  const [tokenModal, setTokenModal] = useState(null); // { personId }
  const [remove, { loading: removing }] = useMutation();
  const [sortKey, setSortKey] = useState('');
  const [sortDir, setSortDir] = useState('asc');
  const [importing, setImporting]  = useState(false);
  const [importError, setImportError] = useState('');
  useEffect(() => {   // coming from Access History: show that person, opened
    if (!openUid || !persons || !persons.length) return;
    const p = persons.find(x => x.uid === openUid);
    let card = '';
    try { card = sessionStorage.getItem('axsys.openCard') || ''; sessionStorage.removeItem('axsys.openCard'); } catch (_) {}
    if (p && card) { setOpenCardNo(card); setModal(p); }
    else if (p) setExpanded(s => ({ ...s, [p.id]: true }));
    try { sessionStorage.removeItem('axsys.openPerson'); } catch (_) {}
  }, [persons, openUid]);
  const isAdmin = currentUser?.role === 'Admin';
  const [clearState, setClearState] = useState(null); // { info, exported, typed, busy, error, done }
  const openClear = async () => {
    try { setClearState({ info: await personsApi.clearPreview(), exported: false, typed: '' }); }
    catch (err) { window.alert(err.message); }
  };
  const clearExport = async () => {
    try { await personsApi.export(); setClearState(c => ({ ...c, exported: true, error: null })); }
    catch (err) { setClearState(c => ({ ...c, error: err.message })); }
  };
  const clearGo = async () => {
    setClearState(c => ({ ...c, busy: true, error: null }));
    try { const r = await personsApi.clearAll(clearState.info.confirm); setClearState(c => ({ ...c, busy: false, done: r })); refetch(); }
    catch (err) { setClearState(c => ({ ...c, busy: false, error: err.message })); }
  };
  const [importResult, setImportResult] = useState(null); // report from POST /import
  const [importPreview, setImportPreview] = useState(null); // { csv, fileName, report }
  const [autoMap, setAutoMap] = useState(false); // generic Unit/TH/WTH → EX1/EX3/EX2 scheme; off by default (use a mapping file for your own IDs)
  const fileRef = React.useRef(null);
  const mapFileRef = React.useRef(null);

  const canEdit = currentUser?.role === 'Admin' || currentUser?.role === 'Operator';

  const addrOf = p => [p.appt, p.address].filter(Boolean).join(' ');
  // double space after the unit part, e.g. "Unit 01  1 Example Street"
  const fmtAddr = t => t.replace(/^(unit|apt|apartment|suite|th)\s+(\S+)\s+(?=\S)/i, '$1 $2  ');
  // Per-column text used by the search input under each column heading.
  const COLUMN_TEXT = {
    uid:     p => p.uid || '',
    name:    p => `${p.first_name} ${p.last_name}`,
    appt:    p => addrOf(p),
    dept:    p => p.dept_name || '',
    contact: p => `${p.email || ''} ${p.phone || ''}`,
    access:  p => String(doorCount(p)),
    cards:   p => (p.tokens || []).map(t => `${t.number || ''} ${t.label || ''}`).join(' '),
  };

  // Apply each column's filter that has text typed in it.
  const filtered = (persons || []).filter(p =>
    Object.keys(COLUMN_TEXT).every(key => {
      const q = (filters[key] || '').trim().toLowerCase();
      return !q || (COLUMN_TEXT[key](p) || '').toLowerCase().includes(q);
    })
  );

  const setFilter = (key, value) => setFilters(f => ({ ...f, [key]: value }));

  // cycle: ascending -> descending -> none (falls back to name order)
  const requestSort = key => {
    if (key !== sortKey) { setSortKey(key); setSortDir('asc'); }
    else if (sortDir === 'asc') setSortDir('desc');
    else { setSortKey(''); setSortDir('asc'); }
  };
  const natCmp = (x, y) => String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' });

  const SORT_COLS = {
    uid: { get: p => (p.uid || '').toLowerCase(), cmp: natCmp },
    name: { get: p => `${p.last_name} ${p.first_name}`.toLowerCase(), cmp: natCmp },
    appt: { get: p => addrOf(p).toLowerCase(), cmp: natCmp },
    dept: { get: p => (p.dept_name || '').toLowerCase(), cmp: natCmp },
    contact: { get: p => `${p.email || ''} ${p.phone || ''}`.toLowerCase(), cmp: natCmp },
    access: { get: p => doorCount(p), cmp: (x, y) => x - y },
    cards: { get: p => (p.tokens || []).length, cmp: (x, y) => x - y },
  };
  const sorted = [...filtered].sort((a, b) => {
    const col = SORT_COLS[sortKey] || SORT_COLS.name;
    const r = col.cmp(col.get(a), col.get(b)) || SORT_COLS.name.cmp(SORT_COLS.name.get(a), SORT_COLS.name.get(b));
    return sortKey && sortDir === 'desc' ? -r : r;
  });

  const handleDelete = async id => {
    if (!window.confirm('Delete this person and all their cards and access rules?')) return;
    await remove(() => personsApi.delete(id));
    refetch();
  };

  // ── Bulk import / export ──────────────────────────────────────
  const handleTemplate = async () => {
    try { await personsApi.template(); }
    catch (err) { window.alert(err.message); }
  };
  const handleExport = async () => {
    try { await personsApi.export(); }
    catch (err) { window.alert(err.message); }
  };
  const handleExportZk = async () => {
    try { await personsApi.exportZk(); }
    catch (err) { window.alert(err.message); }
  };

  // Step 1 — pick a file, run a dry-run preview (with auto-map if enabled).
  const handleImportFile = async e => {
    const file = e.target.files && e.target.files[0];
    e.target.value = ''; // allow re-selecting the same file
    if (!file) return;
    setImportError('');
    setImporting(true);
    try {
      const text = await file.text();
      const report = await personsApi.importCsv(text, { dryRun: true, autoMap });
      setImportPreview({ csv: text, fileName: file.name, report, mapCsv: null, mapName: '' });
    } catch (err) {
      setImportError(err.message);
    } finally {
      setImporting(false);
    }
  };

  // Optional: a mapping file (old Personnel ID → new ID) re-runs the preview with it.
  const handleMapFile = async e => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file || !importPreview) return;
    setImportError('');
    setImporting(true);
    try {
      const text = await file.text();
      const report = await personsApi.importCsv(importPreview.csv, { dryRun: true, autoMap, uidMapCsv: text });
      setImportPreview({ ...importPreview, report, mapCsv: text, mapName: file.name });
    } catch (err) {
      setImportError(err.message);
    } finally {
      setImporting(false);
    }
  };

  // Step 2 — confirm: run the real import (same options as the preview).
  const handleConfirmImport = async () => {
    if (!importPreview) return;
    setImportError('');
    setImporting(true);
    try {
      const report = await personsApi.importCsv(importPreview.csv, { autoMap, uidMapCsv: importPreview.mapCsv || undefined });
      setImportPreview(null);
      setImportResult(report);
      refetch();
    } catch (err) {
      setImportError(err.message);
    } finally {
      setImporting(false);
    }
  };

  if (loading) return <LoadingSpinner text="Loading personnel…"/>;

  const stop = e => e.stopPropagation();

  return (
    <div className="screen-fill">
      <div className="section-hd">
        <span className="section-title"><i className="ti ti-users"/>Personnel:</span>
        <span style={{ fontSize:13, color:'var(--slate-400)' }}>{filtered.length} of {persons.length || 0} people</span>
        <div className="section-actions">
          {canEdit && (
            <>
              <button className="ghost" onClick={handleTemplate} title="Download a CSV template with the import columns">
                <i className="ti ti-file-download" style={{ marginRight:6 }}/>Template
              </button>
              <button className="ghost" onClick={() => fileRef.current && fileRef.current.click()} disabled={importing}>
                <i className="ti ti-upload" style={{ marginRight:6 }}/>{importing ? 'Importing…' : 'Import'}
              </button>
              <input ref={fileRef} type="file" accept=".csv,text/csv" style={{ display:'none' }} onChange={handleImportFile}/>
            </>
          )}
          <button className="ghost" onClick={handleExport} title="Download personnel (AXSYS format)">
            <i className="ti ti-file-export" style={{ marginRight:6 }}/>Export
          </button>
          <button className="ghost" onClick={handleExportZk} title="Download personnel in ZK Access format (one row per card, with its Personnel ID) for re-import into ZK Access">
            <i className="ti ti-file-export" style={{ marginRight:6 }}/>Export (ZK)
          </button>
          {isAdmin && (
            <button className="ghost" onClick={openClear} title="Remove all people (keeps groups, doors, schedules; remembers each person's access by ID)">
              <i className="ti ti-trash" style={{ marginRight:6 }}/>Clear personnel
            </button>
          )}
          {canEdit && <button className="primary" onClick={() => setModal({})}>+ Add Person</button>}
          <ConnectionStatus/>
        </div>
      </div>

      <ErrorBanner error={error} onRetry={refetch}/>

      <div className="card">
        <div style={{ display:'flex', alignItems:'center', gap:10, fontSize:13, color:'var(--slate-400)', padding:'6px 12px' }}>
          <span>{sorted.length === (persons || []).length ? `${sorted.length} people` : `Showing ${sorted.length} of ${(persons || []).length} people`}</span>
          {(sortKey || Object.values(filters).some(v => v)) && (
            <button className="xs ghost" onClick={() => { setFilters({}); setSortKey(''); setSortDir('asc'); }}>
              <i className="ti ti-filter-off" style={{ marginRight:4 }}/>Clear filters and sort
            </button>
          )}
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th style={{ width:32 }}></th>
                {[
                  ['uid', 'Person ID', 'Filter ID…'], ['name', 'Name', 'Filter name…'], ['appt', 'Address', 'Filter address…'],
                  ['dept', 'Department', 'Filter dept…'], ['contact', 'Contact', 'Filter email/phone…'],
                  ['access', 'Access', 'Filter doors…'], ['cards', 'Cards', 'Card number…'],
                ].map(([key, label, ph]) => (
                  <th key={key} aria-sort={key === sortKey ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                    style={{ whiteSpace:'nowrap', textAlign:'center' }}>
                    <div style={{ display:'flex', alignItems:'center', justifyContent:'center' }}>{label}</div>
                    <div style={{ display:'flex', gap:4, marginTop:4, alignItems:'center' }}>
                      <input
                        value={filters[key] || ''}
                        onChange={e => setFilter(key, e.target.value)}
                        onClick={stop}
                        placeholder={ph}
                        aria-label={`${label} filter`}
                        style={{ flex:1, minWidth:0, fontSize:12, padding:'2px 6px', fontWeight:400 }}
                      />
                      <button type="button" onClick={e => { stop(e); requestSort(key); }}
                        title={key === sortKey ? (sortDir === 'asc' ? 'Sorted ascending – click for descending' : 'Sorted descending – click to clear') : `Sort by ${label}`}
                        aria-label={`Sort by ${label}`}
                        style={{ border:'1px solid var(--slate-200)', background: key === sortKey ? 'var(--indigo-50, #eef2ff)' : 'transparent', borderRadius:4, padding:'1px 4px', cursor:'pointer', lineHeight:1, color: key === sortKey ? 'var(--indigo)' : 'var(--slate-400)' }}>
                        <i className={`ti ${key !== sortKey ? 'ti-arrows-sort' : sortDir === 'asc' ? 'ti-sort-ascending' : 'ti-sort-descending'}`} style={{ fontSize:14 }}/>
                      </button>
                    </div>
                  </th>
                ))}
                <th style={{ width:80 }}></th>
              </tr>
            </thead>
            <tbody>
              {sorted.map(p => {
                const isEx = !!expanded[p.id];
                const nTokens = (p.tokens || []).length;
                return (
                  <React.Fragment key={p.id}>
                    <tr style={{ cursor:'pointer' }} onClick={() => setModal(p)}>
                      <td onClick={e => { stop(e); setExpanded(s => ({ ...s, [p.id]: !s[p.id] })); }} style={{ cursor:'pointer', textAlign:'center' }}>
                        <i className={`ti ${isEx ? 'ti-chevron-down' : 'ti-chevron-right'}`} style={{ color:'var(--slate-400)', fontSize:14 }}/>
                      </td>
                      <td><span className="uid-pill">{p.uid || '—'}</span></td>
                      <td>
                        <div style={{ display:'flex', alignItems:'center', gap:10 }}>
                          <div>
                            <div style={{ fontWeight:600, fontSize:13.5 }}>{p.first_name} {p.last_name}</div>
                          </div>
                        </div>
                      </td>
                      <td style={{ fontSize:13, whiteSpace:'pre-wrap' }}>{fmtAddr(addrOf(p)) || '—'}</td>
                      <td><span className="badge b-violet">{p.dept_name || '—'}</span></td>
                      <td>
                        <div style={{ fontSize:13, color:'var(--slate-500)' }}>{p.email}</div>
                        <div style={{ fontSize:13, color:'var(--slate-400)' }}>{p.phone}</div>
                      </td>
                      <td><span style={{ fontSize:13, color:'var(--slate-500)' }} title="Doors from this person's own rules plus the groups on their active cards">{doorCount(p)} door{doorCount(p) !== 1 ? 's' : ''}</span></td>
                      <td>
                        {nTokens > 0 ? (
                          <span className="badge b-indigo"><i className="ti ti-credit-card" style={{ fontSize:12 }}/>{nTokens} card{nTokens !== 1 ? 's' : ''}</span>
                        ) : (
                          <span style={{ color:'var(--slate-300)', fontSize:12 }}>none</span>
                        )}
                      </td>
                      <td onClick={stop}>
                        {canEdit && (
                          <div style={{ display:'flex', gap:4 }}>
                            <button className="ghost xs" onClick={() => setModal(p)} title="Edit"><i className="ti ti-edit"/></button>
                            <button className="ghost xs" style={{ color:'var(--rose)' }} onClick={() => handleDelete(p.id)} disabled={removing}><i className="ti ti-trash"/></button>
                          </div>
                        )}
                      </td>
                    </tr>

                    {isEx && (
                      <tr>
                        <td colSpan={9} style={{ padding:0, background:'var(--surface2)', borderBottom:'2px solid var(--indigo-light)' }}>
                          <div style={{ padding:'16px 20px 16px 54px' }}>
                            <div className="grid2" style={{ gap:20 }}>
                              {/* Access rules */}
                              <div>
                                <div style={{ fontWeight:700, fontSize:13.5, color:'var(--slate-800)', marginBottom:8, textTransform:'uppercase', letterSpacing:'.05em' }}>Door Access Rules</div>
                                {(p.access||[]).length === 0 && <div style={{ color:'var(--slate-300)', fontSize:13 }}>No rules.</div>}
                                {(p.access||[]).map((a, i) => {
                                  const s = schedules.find(x => x.id === a.schedule_id);
                                  return (
                                    <div key={i} style={{ display:'flex', alignItems:'center', gap:8, marginBottom:6, padding:'8px 10px', background:'var(--surface)', borderRadius:6, border:'1px solid var(--border)' }}>
                                      <i className="ti ti-door" style={{ color:'var(--slate-300)', fontSize:14 }}/>
                                      <span style={{ flex:1, fontSize:13, fontWeight:500 }}>{a.door_name}</span>
                                      <span className="badge b-indigo" style={{ fontSize:12 }}>{(a.access_level||'').split('–')[0].trim()}</span>
                                      {s && <span className={`badge ${SCHED_COLORS[s.color]||'b-slate'}`} style={{ fontSize:12 }}><i className="ti ti-clock" style={{ fontSize:12 }}/>{s.name}</span>}
                                    </div>
                                  );
                                })}
                              </div>
                              {/* Cards */}
                              <div>
                                <div style={{ display:'flex', justifyContent:'space-between', marginBottom:8 }}>
                                  <span style={{ fontWeight:700, fontSize:13.5, color:'var(--slate-800)', textTransform:'uppercase', letterSpacing:'.05em' }}>Cards / Credentials</span>
                                  {canEdit && <button className="xs" onClick={() => setTokenModal({ personId:p.id })}>+ Card</button>}
                                </div>
                                {(p.tokens||[]).length === 0 && <div style={{ color:'var(--slate-300)', fontSize:13 }}>No cards.</div>}
                                {(p.tokens||[]).map(t => {
                                  const expired = t.expiry_date && new Date(t.expiry_date) < new Date();
                                  return (
                                    <div key={t.id} style={{ display:'flex', alignItems:'center', gap:8, marginBottom:6, padding:'8px 10px',
                                      background: t.status==='lost' ? '#fff5f5' : expired ? '#fffbeb' : 'var(--surface)',
                                      borderRadius:6, border:`1px solid ${t.status==='lost'?'#fca5a5':expired?'#fde68a':'var(--border)'}` }}>
                                      <div className="token-icon" style={{ width:26, height:26, background:'var(--indigo-light)' }}><i className="ti ti-credit-card" style={{ color:'var(--indigo)', fontSize:14 }}/></div>
                                      <div style={{ flex:1 }}>
                                        <div style={{ fontSize:13, fontWeight:600 }}>{t.label || 'Card'}</div>
                                        <div style={{ fontSize:12, color:'var(--slate-400)', fontFamily:'DM Mono' }}>{t.facility_code ? `${t.facility_code} · ` : ''}{t.number}</div>
                                      </div>
                                      {(t.groups && t.groups.length > 0)
                                        ? <span className="badge b-indigo" style={{ fontSize:12 }}><i className="ti ti-users-group" style={{ fontSize:12 }}/>{t.groups.slice(0,3).map(g => g.name).join(', ')}{t.groups.length > 3 ? '…' : ''}</span>
                                        : <span className="badge b-slate" style={{ fontSize:12 }}>No group</span>
                                      }
                                      <span className={`badge ${t.status==='active'?'b-emerald':t.status==='lost'?'b-rose':'b-slate'}`} style={{ fontSize:12 }}>
                                        {expired && t.status==='active' ? 'expired' : t.status}
                                      </span>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {modal !== null && (
        <PersonModal
          person={Object.keys(modal).length ? ((persons || []).find(x => x.id === modal.id) || modal) : null}
          onClose={() => { setModal(null); setOpenCardNo(''); }}
          onSaved={() => { setModal(null); setOpenCardNo(''); refetch(); }}
          onChanged={() => refetch({ quiet: true })}
          openCard={openCardNo}
        />
      )}

      {tokenModal !== null && (
        <TokenModal
          token={null}
          personId={tokenModal.personId}
          onClose={() => setTokenModal(null)}
          onSaved={() => { setTokenModal(null); refetch(); }}
        />
      )}

      {importError && <ErrorBanner error={importError}/>}

      {importPreview !== null && (
        <Modal title={`Import preview — ${importPreview.fileName}`} onClose={() => setImportPreview(null)} wide>
          <div style={{ padding:'16px 20px' }}>
            <div style={{ fontSize:13, color:'var(--slate-500)', marginBottom:12 }}>
              Format detected: {importPreview.report.layout === 'zk' ? 'Vendor export' : 'AXSYS template'}
              {importPreview.report.uidMapped && ` · ${importPreview.report.uidMapCount} personnel ids mapped`}
            </div>
            <label style={{ display:'flex', alignItems:'center', gap:8, fontSize:13.5, marginBottom:14, cursor:'pointer' }}>
              <input type="checkbox" checked={autoMap}
                onChange={async e => {
                  const next = e.target.checked;
                  setAutoMap(next);
                  setImporting(true);
                  try {
                    const report = await personsApi.importCsv(importPreview.csv, { dryRun: true, autoMap: next, uidMapCsv: importPreview.mapCsv || undefined });
                    setImportPreview({ ...importPreview, report });
                  } catch (err) { setImportError(err.message); }
                  finally { setImporting(false); }
                }}/>
              <b>Map imported personnel IDs to AXSYS UIDs</b>
              <span style={{ color:'var(--slate-400)', fontSize:12 }}>
                (generic scheme: Unit→EX1, TH→EX3, WTH→EX2 — leave off if you use a mapping file)
              </span>
            </label>
            <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:14, fontSize:13.5 }}>
              <b>Mapping file</b>
              <span style={{ color:'var(--slate-400)', fontSize:12 }}>(optional CSV: old_pin → proposed_uid)</span>
              <button className="ghost sm" onClick={() => mapFileRef.current && mapFileRef.current.click()} disabled={importing}>
                {importPreview.mapName || 'Choose file…'}
              </button>
              {importPreview.mapName && (
                <button className="ghost xs" title="Remove mapping file" onClick={async () => {
                  setImporting(true);
                  try {
                    const report = await personsApi.importCsv(importPreview.csv, { dryRun: true, autoMap });
                    setImportPreview({ ...importPreview, report, mapCsv: null, mapName: '' });
                  } catch (err) { setImportError(err.message); }
                  finally { setImporting(false); }
                }}><i className="ti ti-x"/></button>
              )}
              <input ref={mapFileRef} type="file" accept=".csv,text/csv" style={{ display:'none' }} onChange={handleMapFile}/>
            </div>
            <div style={{ display:'flex', gap:16, marginBottom:14 }}>
              {[
                [importPreview.report.persons.length, 'people planned'],
                [importPreview.report.persons.reduce((n, p) => n + (p.card_count || 0), 0), 'cards'],
                ...(importPreview.report.matchedExisting ? [[importPreview.report.matchedExisting, 'already in AXSYS']] : []),
                ...((importPreview.report.unmapped || []).length ? [[importPreview.report.unmapped.length, 'skipped, no new ID']] : []),
                [importPreview.report.errors.length, 'row errors'],
              ].map(([n, label]) => (
                <div key={label} style={{ textAlign:'center', minWidth:72, padding:'10px 14px', background:'var(--surface2)', borderRadius:8, border:'1px solid var(--border)' }}>
                  <div style={{ fontSize:16, fontWeight:700, color:'var(--indigo)' }}>{n}</div>
                  <div style={{ fontSize:12, color:'var(--slate-500)', marginTop:2 }}>{label}</div>
                </div>
              ))}
            </div>
            <div style={{ maxHeight:260, overflow:'auto', border:'1px solid var(--border)', borderRadius:8, background:'var(--surface2)' }}>
              <table style={{ width:'100%', fontSize:13 }}>
                <thead>
                  <tr style={{ textAlign:'left', color:'var(--slate-500)', fontSize:12, textTransform:'uppercase' }}>
                    <th style={{ padding:'6px 10px' }}>New UID</th>
                    <th style={{ padding:'6px 10px' }}>Name</th>
                    <th style={{ padding:'6px 10px' }}>Department</th>
                    <th style={{ padding:'6px 10px' }}>Cards</th>
                  </tr>
                </thead>
                <tbody>
                  {importPreview.report.persons.map((p, i) => (
                    <tr key={i} style={{ borderTop:'1px solid var(--border)' }}>
                      <td style={{ padding:'5px 10px', fontFamily:'DM Mono' }}>{p.uid}</td>
                      <td style={{ padding:'5px 10px' }}>{p.first_name} {p.last_name}</td>
                      <td style={{ padding:'5px 10px' }}>{p.department || '—'}</td>
                      <td style={{ padding:'5px 10px', fontFamily:'DM Mono', fontSize:12 }}>
                        {(p.cards || []).map(c => `${c.number}${c.pin ? ' → pin ' + c.pin : ''}`).join(' · ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {importPreview.report.errors.length > 0 && (
              <div style={{ maxHeight:120, overflow:'auto', border:'1px solid var(--border)', borderRadius:8, background:'var(--surface2)', marginTop:10 }}>
                {importPreview.report.errors.map((er, i) => (
                  <div key={i} style={{ padding:'5px 10px', borderBottom:'1px solid var(--border)', fontSize:13, color:'var(--rose)' }}>
                    {er.row > 0 ? `Row ${er.row}: ` : ''}{er.message}
                  </div>
                ))}
              </div>
            )}
            <div className="modal-actions">
              <button className="ghost" onClick={() => setImportPreview(null)}>Cancel</button>
              <button className="primary" onClick={handleConfirmImport} disabled={importing}>
                {importing ? 'Importing…' : `Import ${importPreview.report.persons.length} people`}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {importResult !== null && (
        <Modal title="Import complete" onClose={() => setImportResult(null)} wide>
          <div style={{ padding:'16px 20px' }}>
            <div style={{ display:'flex', gap:16, marginBottom:16 }}>
              {[
                [importResult.created, 'created'],
                [importResult.updated, 'updated'],
                [importResult.tokens_added, 'cards added'],
                ...(importResult.cards_replaced ? [[importResult.cards_replaced, 'cards replaced']] : []),
                [importResult.errors.length, 'row errors'],
              ].map(([n, label]) => (
                <div key={label} style={{ textAlign:'center', minWidth:72, padding:'10px 14px', background:'var(--surface2)', borderRadius:8, border:'1px solid var(--border)' }}>
                  <div style={{ fontSize:16, fontWeight:700, color:'var(--indigo)' }}>{n}</div>
                  <div style={{ fontSize:12, color:'var(--slate-500)', marginTop:2 }}>{label}</div>
                </div>
              ))}
            </div>
            <div style={{ fontSize:13, color:'var(--slate-500)', marginBottom:12 }}>
              Format detected: {importResult.layout === 'zk' ? 'Vendor export' : 'AXSYS template'}
            </div>
            {importResult.errors.length > 0 && (
              <div style={{ maxHeight:220, overflow:'auto', border:'1px solid var(--border)', borderRadius:8, background:'var(--surface2)' }}>
                {importResult.errors.map((er, i) => (
                  <div key={i} style={{ padding:'7px 10px', borderBottom:'1px solid var(--border)', fontSize:13, color:'var(--rose)' }}>
                    {er.row > 0 ? `Row ${er.row}: ` : ''}{er.message}
                  </div>
                ))}
              </div>
            )}
            <div style={{ display:'flex', gap:8, marginTop:16, justifyContent:'flex-end' }}>
              <button className="primary" onClick={() => setImportResult(null)}>Done</button>
            </div>
          </div>
        </Modal>
      )}

      {clearState && (
        <Modal title="Clear personnel" onClose={() => setClearState(null)}>
          <div style={{ padding:'16px 20px', fontSize:13.5, lineHeight:1.5 }}>
            {clearState.done ? (
              <>
                <p><strong>{clearState.done.removed}</strong> people removed. Access remembered for <strong>{clearState.done.remembered}</strong>; it is re-applied when each Person ID is imported or added again.</p>
                <div style={{ textAlign:'right' }}><button className="primary" onClick={() => setClearState(null)}>Done</button></div>
              </>
            ) : (
              <>
                <p>This removes <strong>{clearState.info.persons}</strong> people and their <strong>{clearState.info.cards}</strong> cards from AXSYS.
                  Groups, doors, schedules, departments and settings are kept, and each person's groups and door rules are remembered by Person ID.
                  Nothing is sent to the boards. Past events stay but are no longer linked to a person.</p>
                <p style={{ marginBottom:6 }}><strong>Step 1.</strong> Download a backup export.</p>
                <button className="ghost" onClick={clearExport}><i className="ti ti-file-export" style={{ marginRight:6 }}/>{clearState.exported ? 'Downloaded – download again' : 'Download export'}</button>
                <p style={{ margin:'14px 0 6px', opacity: clearState.exported ? 1 : .45 }}><strong>Step 2.</strong> Type <code>{clearState.info.confirm}</code> to confirm.</p>
                <input value={clearState.typed} disabled={!clearState.exported} onChange={e => setClearState(c => ({ ...c, typed: e.target.value }))} placeholder={clearState.info.confirm} style={{ width:'100%' }}/>
                {clearState.error && <p style={{ color:'var(--red, #c0392b)' }}>{clearState.error}</p>}
                <div className="modal-actions">
                  <button className="ghost" onClick={() => setClearState(null)}>Cancel</button>
                  <button className="danger" disabled={!clearState.exported || clearState.typed !== clearState.info.confirm || clearState.busy} onClick={clearGo}>
                    {clearState.busy ? 'Clearing…' : 'Clear personnel'}
                  </button>
                </div>
              </>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
