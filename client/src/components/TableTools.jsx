import React, { useState, useMemo } from 'react';

// Shared sort + filter for list screens (same behaviour as the Personnel list):
//   - a filter box and a sort button under each column heading
//   - sort cycles ascending -> descending -> off
//   - a "Showing x of y" line with Clear filters
// cols: { key: { get: row => value, num?: true } }  (get gives the text/number to filter and sort on)
const natCmp = (x, y) => String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' });

export function useTableTools(rows, cols, defaultSort = '') {
  const [filters, setFilters] = useState({});
  const [sortKey, setSortKey] = useState('');
  const [sortDir, setSortDir] = useState('asc');
  const setFilter = (k, v) => setFilters(f => ({ ...f, [k]: v }));
  const requestSort = k => {
    if (k !== sortKey) { setSortKey(k); setSortDir('asc'); }
    else if (sortDir === 'asc') setSortDir('desc');
    else { setSortKey(''); setSortDir('asc'); }
  };
  const clear = () => { setFilters({}); setSortKey(''); setSortDir('asc'); };
  const active = Object.values(filters).some(v => v) || !!sortKey;

  const out = useMemo(() => {
    const list = (rows || []).filter(r => Object.entries(filters).every(([k, q]) =>
      !q || !cols[k] || String(cols[k].get(r) ?? '').toLowerCase().includes(String(q).toLowerCase())));
    const key = sortKey || defaultSort;
    const col = cols[key];
    if (!col) return list;
    const cmp = col.num ? (x, y) => (Number(x) || 0) - (Number(y) || 0) : natCmp;
    return [...list].sort((a, b) => {
      const r = cmp(col.get(a) ?? '', col.get(b) ?? '');
      return sortKey && sortDir === 'desc' ? -r : r;
    });
  }, [rows, filters, sortKey, sortDir]); // cols is stable per screen

  return { rows: out, total: (rows || []).length, filters, setFilter, sortKey, sortDir, requestSort, clear, active };
}

// <th> with the heading, a filter box and a sort button.
export function SortTh({ t, k, label, placeholder, filterable = true, style }) {
  const on = t.sortKey === k;
  return (
    <th aria-sort={on ? (t.sortDir === 'asc' ? 'ascending' : 'descending') : 'none'} style={{ whiteSpace:'nowrap', ...style }}>
      <div>{label}</div>
      <div style={{ display:'flex', gap:4, marginTop:4, alignItems:'center' }}>
        {filterable && (
          <input value={t.filters[k] || ''} onChange={e => t.setFilter(k, e.target.value)}
            placeholder={placeholder || 'Filter…'} aria-label={`${label} filter`}
            style={{ flex:1, minWidth:0, fontSize:12, padding:'2px 6px', fontWeight:400 }}/>
        )}
        <button type="button" onClick={() => t.requestSort(k)} aria-label={`Sort by ${label}`}
          title={on ? (t.sortDir === 'asc' ? 'Sorted ascending – click for descending' : 'Sorted descending – click to clear') : `Sort by ${label}`}
          style={{ border:'1px solid var(--slate-200)', background: on ? 'var(--indigo-50, #eef2ff)' : 'transparent', borderRadius:4, padding:'1px 4px', cursor:'pointer', lineHeight:1, color: on ? 'var(--indigo)' : 'var(--slate-400)' }}>
          <i className={`ti ${!on ? 'ti-arrows-sort' : t.sortDir === 'asc' ? 'ti-sort-ascending' : 'ti-sort-descending'}`} style={{ fontSize:14 }}/>
        </button>
      </div>
    </th>
  );
}

// "Showing 12 of 116" + Clear filters, shown above a list.
export function TableCount({ t, noun = 'rows' }) {
  return (
    <div style={{ display:'flex', alignItems:'center', gap:10, fontSize:13, color:'var(--slate-400)', padding:'6px 12px' }}>
      <span>{t.rows.length === t.total ? `${t.total} ${noun}` : `Showing ${t.rows.length} of ${t.total} ${noun}`}</span>
      {t.active && <button className="xs ghost" onClick={t.clear}><i className="ti ti-filter-off" style={{ marginRight:4 }}/>Clear filters and sort</button>}
    </div>
  );
}
