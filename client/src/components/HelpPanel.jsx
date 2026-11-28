import React, { useEffect } from 'react';
import { HELP } from '../help/helpContent.js';

// Right-hand help panel for the current screen. Opened by the ? button in the header.
export default function HelpPanel({ page, onClose }) {
  const h = HELP[page] || HELP.reports;
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <aside role="complementary" aria-label="Help" style={{ position:'fixed', top:0, right:0, bottom:0, width:'min(380px, 100vw)', background:'var(--surface, #fff)', borderLeft:'1px solid var(--slate-200)', boxShadow:'-8px 0 24px rgba(0,0,0,.08)', zIndex:60, display:'flex', flexDirection:'column' }}>
      <div style={{ display:'flex', alignItems:'center', gap:8, padding:'14px 16px', borderBottom:'1px solid var(--slate-200)' }}>
        <i className="ti ti-help-circle" style={{ color:'var(--indigo)', fontSize:20 }}/>
        <div style={{ fontWeight:600, fontSize:15 }}>Help: {h.title}</div>
        <button className="ghost xs" style={{ marginLeft:'auto' }} onClick={onClose} aria-label="Close help"><i className="ti ti-x"/></button>
      </div>
      <div style={{ padding:16, overflowY:'auto', fontSize:14, lineHeight:1.55 }}>
        <p style={{ marginTop:0 }}>{h.intro}</p>
        {h.sections.map(sec => (
          <div key={sec.h} style={{ marginTop:14 }}>
            <div style={{ fontWeight:600, marginBottom:4 }}>{sec.h}</div>
            <ul style={{ margin:0, paddingLeft:20 }}>{sec.items.map(i => <li key={i} style={{ marginBottom:4 }}>{i}</li>)}</ul>
          </div>
        ))}
      </div>
    </aside>
  );
}
