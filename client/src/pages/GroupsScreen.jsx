import React, { useState } from 'react';
import { groups as groupsApi, schedules as schedApi, doors as doorApi } from '../api.js';
import { useApi, useMutation } from '../hooks/useApi.js';
import { useTableTools } from '../components/TableTools.jsx';
import { Modal, LoadingSpinner, ErrorBanner, ConnectionStatus } from '../components/shared.jsx';

const COLORS = ['indigo','emerald','amber','sky','violet','rose','orange'];
const COLOR_MAP = {
  indigo:'#4f46e5', emerald:'#10b981', amber:'#f59e0b',
  sky:'#0ea5e9', violet:'#8b5cf6', rose:'#f43f5e', orange:'#ea580c'
};
const COLOR_BG = {
  indigo:'#eef2ff', emerald:'#d1fae5', amber:'#fef3c7',
  sky:'#e0f2fe', violet:'#ede9fe', rose:'#ffe4e6', orange:'#fff7ed'
};

/* ── Dual Listbox ────────────────────────────────────────────── */
function DualListbox({ allDoors, selectedIds, onChange }) {
  const [search, setSearch] = useState('');
  const selectedSet = new Set(selectedIds.map(Number));
  const available = allDoors.filter(d => !selectedSet.has(d.id) &&
    d.name.toLowerCase().includes(search.toLowerCase()));
  const selected  = allDoors.filter(d => selectedSet.has(d.id));
  const [leftSel,  setLeftSel]  = useState([]);
  const [rightSel, setRightSel] = useState([]);

  const moveRight = () => {
    onChange([...selectedIds, ...leftSel.map(Number)]);
    setLeftSel([]);
  };
  const moveLeft = () => {
    onChange(selectedIds.filter(id => !rightSel.includes(Number(id))));
    setRightSel([]);
  };
  const moveAll = () => { onChange(allDoors.map(d => d.id)); setLeftSel([]); };
  const removeAll = () => { onChange([]); setRightSel([]); };

  const toggleLeft  = id => setLeftSel(p  => p.includes(id)  ? p.filter(x => x !== id)  : [...p, id]);
  const toggleRight = id => setRightSel(p => p.includes(id) ? p.filter(x => x !== id) : [...p, id]);

  const listStyle = {
    border: '1px solid var(--border2)', borderRadius: 6, overflow: 'hidden',
    background: 'var(--surface)', flex: 1,
  };
  const itemStyle = (selected) => ({
    padding: '7px 12px', cursor: 'pointer', fontSize:13.5,
    background: selected ? 'var(--indigo-light)' : 'transparent',
    borderBottom: '1px solid var(--border)',
    color: selected ? 'var(--indigo)' : 'var(--slate-700)',
    userSelect: 'none',
  });

  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', gap: 8, alignItems: 'center' }}>
        {/* Available */}
        <div>
          <div style={{ fontSize:12, fontWeight: 700, color: 'var(--slate-400)', textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: 6 }}>
            Available Doors ({available.length})
          </div>
          <input placeholder="Search…" value={search} onChange={e => setSearch(e.target.value)}
            style={{ marginBottom: 4, fontSize:13 }} aria-label="Search available doors"/>
          <div style={{ ...listStyle, height: 240, overflowY: 'auto' }}>
            {available.map(d => (
              <div key={d.id} style={itemStyle(leftSel.includes(d.id))}
                onClick={() => toggleLeft(d.id)}
                onDoubleClick={() => { onChange([...selectedIds, d.id]); setLeftSel([]); }}>
                <div style={{ fontWeight: 500 }}>{d.name}</div>
                {d.device_name && <div style={{ fontSize:12, color: 'var(--slate-400)' }}>{d.device_name}</div>}
              </div>
            ))}
            {available.length === 0 && (
              <div style={{ padding: 16, textAlign: 'center', color: 'var(--slate-300)', fontSize:13 }}>
                {search ? 'No matches' : 'All doors selected'}
              </div>
            )}
          </div>
        </div>

        {/* Buttons */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'center' }}>
          <button onClick={moveAll} title="Add all" style={{ padding: '4px 8px', fontSize:14 }}>»</button>
          <button onClick={moveRight} disabled={leftSel.length === 0} className="primary sm"
            style={{ padding: '4px 10px' }}>›</button>
          <button onClick={moveLeft} disabled={rightSel.length === 0} className="danger sm"
            style={{ padding: '4px 10px' }}>‹</button>
          <button onClick={removeAll} title="Remove all" style={{ padding: '4px 8px', fontSize:14 }}>«</button>
        </div>

        {/* Selected */}
        <div>
          <div style={{ fontSize:12, fontWeight: 700, color: 'var(--slate-400)', textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: 6 }}>
            Selected Doors ({selected.length})
          </div>
          <div style={{ height: 28, marginBottom: 4 }}/>{/* spacer to align with search box */}
          <div style={{ ...listStyle, height: 240, overflowY: 'auto' }}>
            {selected.map(d => (
              <div key={d.id} style={itemStyle(rightSel.includes(d.id))}
                onClick={() => toggleRight(d.id)}
                onDoubleClick={() => { onChange(selectedIds.filter(id => id !== d.id)); setRightSel([]); }}>
                <div style={{ fontWeight: 500 }}>{d.name}</div>
                {d.device_name && <div style={{ fontSize:12, color: 'var(--slate-400)' }}>{d.device_name}</div>}
              </div>
            ))}
            {selected.length === 0 && (
              <div style={{ padding: 16, textAlign: 'center', color: 'var(--slate-300)', fontSize:13 }}>
                No doors selected
              </div>
            )}
          </div>
        </div>
      </div>
      <div style={{ fontSize:12, color: 'var(--slate-400)', marginTop: 4 }}>
        Click to select, double-click to move, or use the › ‹ buttons
      </div>
    </div>
  );
}

/* ── Group Modal ─────────────────────────────────────────────── */
function GroupModal({ group, onClose, onSaved, allDoors, schedules }) {
  const [f, setF] = useState({
    name:        group?.name        || '',
    description: group?.description || '',
    schedule_id: group?.schedule_id || '',
    color:       group?.color       || 'indigo',
    door_ids:    group?.doors?.map(d => d.id) || [],
  });
  const [save, { loading, error }] = useMutation();

  const handleSave = async () => {
    await save(async () => {
      const payload = {
        name: f.name,
        description: f.description || null,
        schedule_id: f.schedule_id || null,
        color: f.color,
        door_ids: f.door_ids,
      };
      if (group?.id) await groupsApi.update(group.id, payload);
      else           await groupsApi.create(payload);
    });
    onSaved();
  };

  return (
    <Modal title={group ? `Edit — ${group.name}` : 'New Access Group'} onClose={onClose} wide>
      <ErrorBanner error={error}/>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 14 }}>
        <div className="field">
          <label htmlFor="group-name">Group Name</label>
          <input id="group-name" name="name" value={f.name} onChange={e => setF({ ...f, name: e.target.value })}
            placeholder="e.g. Residents, Staff, Contractors"/>
        </div>
        <div className="field">
          <label htmlFor="group-schedule">Access Schedule</label>
          <select id="group-schedule" name="schedule_id" value={f.schedule_id} onChange={e => setF({ ...f, schedule_id: Number(e.target.value) || '' })}>
            <option value="">— No schedule (always) —</option>
            {schedules.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </div>
      </div>
      <div className="field">
        <label htmlFor="group-description">Description (optional)</label>
        <input id="group-description" name="description" value={f.description} onChange={e => setF({ ...f, description: e.target.value })}
          placeholder="Brief description of who this group is for"/>
      </div>
      <div className="field">
        <label>Colour</label>
        <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
          {COLORS.map(c => (
            <button key={c} onClick={() => setF({ ...f, color: c })}
              style={{ width: 28, height: 28, padding: 0, borderRadius: '50%',
                background: COLOR_MAP[c],
                border: f.color === c ? '3px solid #1e293b' : '2px solid transparent' }}/>
          ))}
        </div>
      </div>

      <div className="divider"/>
      <div style={{ fontWeight: 600, fontSize:13.5, marginBottom: 10 }}>Door Access</div>
      <DualListbox
        allDoors={allDoors}
        selectedIds={f.door_ids}
        onChange={door_ids => setF({ ...f, door_ids })}
      />

      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20 }}>
        <button onClick={onClose}>Cancel</button>
        <button className="primary" onClick={handleSave} disabled={loading || !f.name}>
          {loading ? 'Saving…' : 'Save Group'}
        </button>
      </div>
    </Modal>
  );
}

/* ── Group Row — compact single-line card ────────────────────── */
// Show each group on one horizontal line: small icon + name, then the doors
// summary and other stats spread across the remaining width, with actions at
// the right. The generic "Imported from …" description is hidden.
function GroupRow({ g, onEdit, onDelete, deleting }) {
  const desc = g.description && !/^imported from\b/i.test(g.description.trim()) ? g.description : null;
  const doors = g.doors || [];
  const MAX_DOOR_CHIPS = 3;
  const doorPreview = doors.slice(0, MAX_DOOR_CHIPS);
  const extraDoors = doors.length - doorPreview.length;

  return (
    <div className="card card-pad group-row">
      <div className="group-row-id">
        <div className="group-row-icon" style={{ background: COLOR_BG[g.color] || '#eef2ff' }}>
          <i className="ti ti-users-group" style={{ color: COLOR_MAP[g.color] || '#4f46e5' }}/>
        </div>
        <div className="group-row-meta">
          <div className="group-row-name">{g.name}</div>
          {desc && <div className="group-row-desc">{desc}</div>}
        </div>
      </div>

      <span className="badge b-indigo group-row-chips">
        <i className="ti ti-door"/>{g.door_count} door{g.door_count !== 1 ? 's' : ''}
      </span>
      <span className="badge b-violet">
        <i className="ti ti-users"/>{g.person_count} member{g.person_count !== 1 ? 's' : ''}
      </span>
      {g.schedule_name
        ? <span className={`badge b-${g.schedule_color || 'slate'}`}>
            <i className="ti ti-clock"/>{g.schedule_name}
          </span>
        : <span className="badge b-emerald"><i className="ti ti-infinity"/>Always</span>
      }

      <div className="group-row-doors">
        {doors.length === 0 && <span className="group-row-doors-empty">No doors</span>}
        {doorPreview.map(d => (
          <span key={d.id} className="door-chip"><i className="ti ti-door"/>{d.name}</span>
        ))}
        {extraDoors > 0 && <span className="door-chip more">+{extraDoors} more</span>}
      </div>

      <div className="group-row-actions">
        <button className="sm" onClick={onEdit}><i className="ti ti-edit" style={{ marginRight: 4 }}/>Edit</button>
        <button className="sm danger" onClick={onDelete} disabled={deleting}><i className="ti ti-trash"/></button>
      </div>
    </div>
  );
}

/* ── Groups Screen ───────────────────────────────────────────── */
export default function GroupsScreen() {
  const { data: groups   = [], loading, error, refetch } = useApi(() => groupsApi.list(), []);
  const { data: doors    = [] } = useApi(() => doorApi.list(), []);
  const { data: schedules = [] } = useApi(() => schedApi.list(), []);
  const tt = useTableTools(groups, { name: { get: g => `${g.name} ${g.description || ''}` }, doors: { get: g => g.door_count, num: true }, schedule: { get: g => g.schedule_name } }, 'name');
  const [modal, setModal] = useState(null);
  const [del, { loading: deleting }] = useMutation();
  const [deleteError, setDeleteError] = useState('');

  const handleDelete = async id => {
    setDeleteError('');
    if (!window.confirm('Delete this group? Members will lose access.')) return;
    try {
      await del(() => groupsApi.delete(id));
      refetch();
    } catch (err) {
      setDeleteError(err.message.includes('foreign key')
        ? 'Cannot delete — remove all members first.'
        : err.message);
    }
  };

  if (loading) return <LoadingSpinner text="Loading access groups…"/>;

  return (
    <div>
      <div className="section-hd">
        <span className="section-title"><i className="ti ti-users-group"/>Access Groups:</span>
        <div className="section-actions">
          <button className="primary" onClick={() => setModal({})}>+ New Group</button>
          <ConnectionStatus/>
        </div>
      </div>
      <p style={{ color: 'var(--slate-400)', fontSize:13.5, marginBottom: 20 }}>
        Groups define which doors are accessible and when. Assign people to groups instead of managing door rules per person.
      </p>

      <ErrorBanner error={error} onRetry={refetch}/>
      {deleteError && <div className="error-banner" style={{ marginBottom: 16 }}><i className="ti ti-lock"/>{deleteError}<button className="xs ghost" style={{ marginLeft: 'auto' }} onClick={() => setDeleteError('')}>×</button></div>}

      {groups.length === 0 && !loading && (
        <div className="card card-pad" style={{ textAlign: 'center', color: 'var(--slate-400)', padding: 40 }}>
          <i className="ti ti-users-group" style={{ fontSize: 27, marginBottom: 8, display: 'block' }}/>
          No access groups yet. Create one to start managing access.
        </div>
      )}

      {groups.length > 0 && (
        <div style={{ display:'flex', alignItems:'center', gap:8, marginBottom:10, flexWrap:'wrap' }}>
          <input value={tt.filters.name || ''} onChange={e => tt.setFilter('name', e.target.value)} placeholder="Filter groups…" aria-label="Filter groups" style={{ width:220, fontSize:13 }}/>
          <span style={{ fontSize:13, color:'var(--slate-400)' }}>Sort:</span>
          {[['name','Name'],['doors','Doors'],['schedule','Schedule']].map(([k,l]) => (
            <button key={k} type="button" className={tt.sortKey === k ? 'sm primary' : 'sm ghost'} onClick={() => tt.requestSort(k)}
              title={tt.sortKey === k ? (tt.sortDir === 'asc' ? 'Ascending – click for descending' : 'Descending – click to clear') : `Sort by ${l}`}>
              {l}{tt.sortKey === k ? (tt.sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
            </button>
          ))}
          <span style={{ fontSize:13, color:'var(--slate-400)' }}>{tt.rows.length === tt.total ? `${tt.total} groups` : `Showing ${tt.rows.length} of ${tt.total}`}</span>
          {tt.active && <button className="xs ghost" onClick={tt.clear}><i className="ti ti-filter-off" style={{ marginRight:4 }}/>Clear filters and sort</button>}
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {tt.rows.map(g => (
          <GroupRow key={g.id} g={g} onEdit={() => setModal(g)} onDelete={() => handleDelete(g.id)} deleting={deleting}/>
        ))}
      </div>

      {modal !== null && (
        <GroupModal
          group={Object.keys(modal).length ? modal : null}
          allDoors={doors}
          schedules={schedules}
          onClose={() => setModal(null)}
          onSaved={() => { setModal(null); refetch(); }}
        />
      )}
    </div>
  );
}
