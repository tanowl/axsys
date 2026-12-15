import React, { useEffect, useMemo, useRef, useState } from 'react';
import { HELP } from '../help/helpContent.js';

const norm = s => String(s || '').toLowerCase();

// A search matches when every whitespace-separated word appears somewhere in
// the section heading or its items ("forgot password" → the one section about it).
function searchHelp(query) {
  const toks = norm(query).split(/\s+/).filter(Boolean);
  if (!toks.length) return [];
  const hits = [];
  for (const [pageKey, entry] of Object.entries(HELP)) {
    const head = norm(`${entry.title} ${entry.intro}`);
    if (toks.every(t => head.includes(t))) {
      hits.push({ page: pageKey, section: null, h: null, title: entry.title, snippet: entry.intro });
    }
    (entry.sections || []).forEach((sec, idx) => {
      const items = sec.items || [];
      if (!toks.every(t => norm(`${sec.h} ${items.join(' ')}`).includes(t))) return;
      const snippet = items.find(it => toks.some(t => norm(it).includes(t))) || items[0] || '';
      hits.push({ page: pageKey, section: idx, h: sec.h, title: entry.title, snippet });
    });
  }
  return hits;
}

const secId = (page, idx) => `help-sec-${page}-${idx}`;
const clip  = (s, n = 140) => { const t = String(s || ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// Right-hand help panel for the current screen. Opened by the ? button in the
// header. Shows the entry for the screen you are on, searches every entry, and
// jumps straight to the section a result belongs to.
export default function HelpPanel({ page, onClose }) {
  const [query, setQuery] = useState('');
  const [jump,  setJump]  = useState(null);   // { page, section } picked from the search results
  const [flash, setFlash] = useState(null);   // id of the section to highlight after a jump
  const bodyRef = useRef(null);

  // Moving to another screen drops any cross-screen jump.
  useEffect(() => { setJump(null); setFlash(null); }, [page]);

  // Escape clears a search first, then closes the panel.
  const queryRef = useRef(query);
  queryRef.current = query;
  useEffect(() => {
    const onKey = e => {
      if (e.key !== 'Escape') return;
      if (queryRef.current) setQuery(''); else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Scroll a jumped-to section into view and flash it briefly.
  useEffect(() => {
    if (!flash) return;
    const el = document.getElementById(flash);
    if (el && el.scrollIntoView) el.scrollIntoView({ block:'start', behavior:'smooth' });
    const t = setTimeout(() => setFlash(null), 1600);
    return () => clearTimeout(t);
  }, [flash]);

  // Every screen in App.jsx should have an entry; warn (once per page) if not.
  useEffect(() => {
    if (page && !HELP[page]) console.warn(`[HelpPanel] No help entry for screen "${page}" — showing ${HELP.reports.title} help instead.`);
  }, [page]);

  const hits      = useMemo(() => searchHelp(query), [query]);
  const searching = !!query.trim();
  const shownKey  = jump?.page || page;
  const h         = HELP[shownKey] || HELP.reports;
  const onOtherScreen = !!jump && jump.page !== page && !searching;

  const go = hit => {
    setJump({ page: hit.page, section: hit.section });
    setQuery('');
    if (hit.section == null) {
      if (bodyRef.current) bodyRef.current.scrollTop = 0;
    } else {
      setFlash(secId(hit.page, hit.section));
    }
  };
  return (
    <aside role="complementary" aria-label="Help" style={{ position:'fixed', top:0, right:0, bottom:0, width:'min(380px, 100vw)', background:'var(--surface, #fff)', borderLeft:'1px solid var(--slate-200)', boxShadow:'-8px 0 24px rgba(0,0,0,.08)', zIndex:60, display:'flex', flexDirection:'column' }}>
      <div style={{ display:'flex', alignItems:'center', gap:8, padding:'14px 16px', borderBottom:'1px solid var(--slate-200)' }}>
        <i className="ti ti-help-circle" style={{ color:'var(--indigo)', fontSize:20 }}/>
        <div style={{ fontWeight:600, fontSize:15 }}>Help: {h.title}</div>
        <button className="ghost xs" style={{ marginLeft:'auto' }} onClick={onClose} aria-label="Close help"><i className="ti ti-x"/></button>
      </div>

      {/* Search across every help entry */}
      <div style={{ padding:'10px 16px', borderBottom:'1px solid var(--slate-200)' }}>
        <div style={{ position:'relative' }}>
          <i className="ti ti-search" style={{ position:'absolute', left:10, top:'50%', transform:'translateY(-50%)', color:'var(--slate-400)', fontSize:14 }}/>
          <input
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search all help…"
            aria-label="Search all help"
            style={{ width:'100%', paddingLeft:30 }}
          />
          {searching && (
            <button className="ghost xs" onClick={() => setQuery('')} aria-label="Clear search"
              style={{ position:'absolute', right:4, top:'50%', transform:'translateY(-50%)' }}>
              <i className="ti ti-x"/>
            </button>
          )}
        </div>
        {onOtherScreen && (
          <div style={{ marginTop:8, fontSize:12.5, color:'var(--slate-500)' }}>
            From search — not this screen.{' '}
            <button className="ghost xs" onClick={() => { setJump(null); setFlash(null); }}>
              Back to {HELP[page]?.title || page}
            </button>
          </div>
        )}
      </div>

      <div ref={bodyRef} style={{ padding:16, overflowY:'auto', fontSize:14, lineHeight:1.55 }}>
        {searching ? (
          <>
            <div style={{ fontSize:12.5, color:'var(--slate-500)', marginBottom:10 }}>
              {hits.length
                ? `${hits.length} match${hits.length === 1 ? '' : 'es'} for “${query.trim()}”`
                : `Nothing in help matches “${query.trim()}”.`}
            </div>
            {hits.map(hit => (
              <button
                key={`${hit.page}-${hit.section ?? 'intro'}`}
                onClick={() => go(hit)}
                style={{ display:'block', width:'100%', textAlign:'left', padding:'10px 12px', marginBottom:8, background:'var(--surface2, #f8fafc)', border:'1px solid var(--slate-200)', borderRadius:8, cursor:'pointer', font:'inherit' }}>
                <div style={{ fontSize:12.5, color:'var(--indigo)', fontWeight:600 }}>{hit.title}</div>
                {hit.h && <div style={{ fontWeight:600, fontSize:13.5, color:'var(--slate-800)', marginTop:2 }}>{hit.h}</div>}
                <div style={{ fontSize:13, color:'var(--slate-600)', marginTop:2 }}>{clip(hit.snippet)}</div>
              </button>
            ))}
          </>
        ) : (
          <>
            <p style={{ marginTop:0 }}>{h.intro}</p>
            {h.sections.map((sec, idx) => {
              const id  = secId(shownKey, idx);
              const lit = flash === id;
              return (
                <div key={sec.h} id={id} style={{ margin:'14px -10px 0', padding:'6px 10px', borderRadius:8, scrollMarginTop:12, background: lit ? 'var(--indigo-light, #eef2ff)' : 'transparent', transition:'background 0.6s ease' }}>
                  <div style={{ fontWeight:600, marginBottom:4 }}>{sec.h}</div>
                  <ul style={{ margin:0, paddingLeft:20 }}>{sec.items.map(i => <li key={i} style={{ marginBottom:4 }}>{i}</li>)}</ul>
                </div>
              );
            })}
          </>
        )}
      </div>
    </aside>
  );
}
