import React, { useEffect, useRef } from 'react';

export const TOKEN_TYPES = [
  { value:'card',      label:'Prox Card',   icon:'ti-credit-card',   color:'#4f46e5', bg:'#eef2ff' },
  { value:'fob',       label:'Key Fob',     icon:'ti-key',           color:'#059669', bg:'#d1fae5' },
  { value:'pin',       label:'PIN Code',    icon:'ti-123',           color:'#d97706', bg:'#fef3c7' },
  { value:'mobile',    label:'Mobile',      icon:'ti-device-mobile', color:'#8b5cf6', bg:'#ede9fe' },
  { value:'biometric', label:'Biometric',   icon:'ti-fingerprint',   color:'#db2777', bg:'#fce7f3' },
  { value:'vehicle',   label:'Vehicle Tag', icon:'ti-car',           color:'#0ea5e9', bg:'#e0f2fe' },
];

export const DAYS = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];

export const SCHED_COLORS = {
  emerald:'b-emerald', indigo:'b-indigo', sky:'b-sky',
  amber:'b-amber', violet:'b-violet', rose:'b-rose',
};

export const ACCESS_LEVELS = [
  'Level 1 – General','Level 2 – Staff','Level 3 – Management',
  'Level 4 – Security','Level 5 – Admin',
];

// Event categories. The live feed groups swipes + violations, while
// System Online/Offline is tracked separately.
export const EVENT_CATEGORIES = {
  normal:    ['Access Granted','Remote Unlock','Door Open','Door Closed','Interlock Active'],
  exception: ['Access Denied','Card Not Found','Unknown Card','Door Forced','Door Held Open'],
  alarm:     ['Alarm Triggered','Tamper Alert'],
  system:    ['System Online','System Offline'],
};
export const CAT_OF = {};
for (const [cat, types] of Object.entries(EVENT_CATEGORIES)) {
  for (const t of types) CAT_OF[t] = cat;
}
// Hardware is_alarm flags win, so a Door Forced raised as a true alarm still
// lands in the Alarm category.
export function catOf(e) {
  return (e.is_alarm ? 'alarm' : CAT_OF[e.event_type]) || 'normal';
}

export function evBadge(type) {
  if (type === 'Unknown Card')                                    return 'b-orange';
  if (type.includes('Granted'))                                   return 'b-emerald';
  if (type.includes('Denied') || type.includes('Not Found'))      return 'b-amber';
  if (type.includes('Forced') || type.includes('Alarm') || type.includes('Tamper')) return 'b-rose';
  return 'b-indigo';
}

const modalStack = [];   // newest window last: Esc closes only that one
export function Modal({ title, onClose, children, wide, noBackdropClose }) {
  const closeRef = useRef(onClose); closeRef.current = onClose;
  const downOnBackdrop = useRef(false);
  useEffect(() => {
    const me = {}; modalStack.push(me);
    const onKey = e => { if (e.key === 'Escape' && modalStack[modalStack.length - 1] === me) closeRef.current(); };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); const i = modalStack.indexOf(me); if (i >= 0) modalStack.splice(i, 1); };
  }, []);
  // Close on a click outside only when the press also started outside, so dragging to select text and
  // letting go over the dark background no longer closes the window.
  return (
    <div className="modal-overlay"
      onMouseDown={e => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={e => { if (!noBackdropClose && downOnBackdrop.current && e.target === e.currentTarget) onClose(); downOnBackdrop.current = false; }}>
      <div className="modal" style={wide ? { width: 700 } : {}}>
        <div className="modal-hd">
          <span className="modal-title">{title}</span>
          <button className="ghost" onClick={onClose} style={{ padding:'4px 8px', fontSize:15, lineHeight:1 }}>×</button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function TokenTypeIcon({ type, size = 26 }) {
  const tt = TOKEN_TYPES.find(t => t.value === type) || TOKEN_TYPES[0];
  return (
    <div className="token-icon" style={{ width:size, height:size, background:tt.bg }}>
      <i className={`ti ${tt.icon}`} style={{ color:tt.color, fontSize:size * 0.55 }} />
    </div>
  );
}

export function ScheduleGrid({ schedule }) {
  return (
    <div style={{ display:'grid', gridTemplateColumns:'repeat(7,1fr)', gap:4, marginTop:8 }}>
      {DAYS.map(d => {
        const day = schedule.days?.[d];
        return (
          <div key={d} style={{ textAlign:'center' }}>
            <div style={{ fontSize:12, fontWeight:700, color:'var(--slate-400)', textTransform:'uppercase', marginBottom:3 }}>{d}</div>
            {day?.enabled
              ? <div style={{ background:'var(--indigo-light)', border:'1px solid rgba(79,70,229,.2)', color:'var(--indigo)', borderRadius:4, padding:'2px 0', fontSize:12, fontFamily:'DM Mono' }}>
                  {day.start}<br/>{day.end}
                </div>
              : <div style={{ background:'var(--slate-100)', border:'1px solid var(--border)', color:'var(--slate-300)', borderRadius:4, padding:'2px 0', fontSize:12 }}>—</div>}
          </div>
        );
      })}
    </div>
  );
}

export function LoadingSpinner({ text = 'Loading…' }) {
  return (
    <div className="loading-spinner">
      <i className="ti ti-loader-2" style={{ fontSize:16, animation:'spin 1s linear infinite' }}/>
      {text}
      <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
    </div>
  );
}

export function ErrorBanner({ error, onRetry }) {
  if (!error) return null;
  return (
    <div className="error-banner">
      <i className="ti ti-alert-circle"/>
      {error}
      {onRetry && <button className="xs" style={{ marginLeft:'auto' }} onClick={onRetry}>Retry</button>}
    </div>
  );
}

// Connection status pill shown on every screen header (replaces the old
// app-level status bar). Decorative for now — always reports connected.
export function ConnectionStatus({ label = 'Connected' }) {
  return (
    <div className="conn-status" style={{ display:'flex', alignItems:'center', gap:6, fontSize:13, color:'#059669' }}>
      <div style={{ width:7, height:7, borderRadius:'50%', background:'var(--emerald)', boxShadow:'0 0 0 3px rgba(16,185,129,.2)' }}/>
      {label}
    </div>
  );
}

export function genUID() {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length:9 }, (_, i) => i === 4 ? '-' : c[Math.floor(Math.random() * c.length)]).join('');
}

export function exportCSV(rows, filename) {
  if (!rows.length) return;
  const keys = Object.keys(rows[0]);
  const csv = [keys.join(','), ...rows.map(r => keys.map(k => JSON.stringify(r[k] ?? '')).join(','))].join('\n');
  const a = document.createElement('a');
  a.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);
  a.download = filename;
  a.click();
}
