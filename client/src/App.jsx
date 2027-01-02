import React, { useState, useCallback, useEffect } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext.jsx';
import { useApi } from './hooks/useApi.js';
import { settings as settingsApi, schedules as schedApi, doors as doorApi, persons as personsApi, devices as devicesApi } from './api.js';
import { setSiteTz, onSiteTzChange } from './lib/siteTime.js';
import HelpPanel from './components/HelpPanel.jsx';
import TwoFactorModal from './components/TwoFactorModal.jsx';
import { ErrorBoundary } from './components/ErrorBoundary.jsx';

import LoginScreen      from './pages/LoginScreen.jsx';
import ResetPasswordScreen from './pages/ResetPasswordScreen.jsx';
import PersonnelScreen  from './pages/PersonnelScreen.jsx';
import ReportsScreen    from './pages/ReportsScreen.jsx';
import GroupsScreen     from './pages/GroupsScreen.jsx';
import { SchedulesScreen } from './pages/SchedulesScreen.jsx';
import { DevicesScreen } from './pages/DevicesScreen.jsx';
import { ReadersScreen } from './pages/ReadersScreen.jsx';
import { BoardSetupScreen } from './pages/BoardSetupScreen.jsx';
import { SystemScreen } from './pages/SystemScreen.jsx';
import { UserManagementScreen } from './pages/UserManagementScreen.jsx';

/* ── Navigation config — top tab bar ─────────────────────────── */
// A tab is either a single screen (`items: null`) or a dropdown of screens.
// Each item's key maps to a rendered screen; `admin:true` items only show for
// Admin users. User management lives under the System tab.
const TABS = [
  { key:'reports', label:'Logs',      icon:'ti-history',     items:null },
  { key:'persons', label:'Personnel', icon:'ti-users',      items:null },
  { key:'access',  label:'Access',    icon:'ti-users-group', items:[
      { key:'groups',    label:'Access Groups' },
      { key:'schedules', label:'Schedules'     },
  ] },
  { key:'system',  label:'System',    icon:'ti-database',   items:[
      { key:'devices', label:'Devices & Doors' },
      { key:'readers', label:'Readers'          },
      { key:'boardsetup', label:'Board setup', admin:true },
      { key:'system',  label:'System',        admin:true },
      { key:'users',   label:'User Management', admin:true },
  ] },
];
const PAGE_KEYS = new Set(TABS.flatMap(t => [t.key, ...(t.items || []).map(i => i.key)]));

// Which tab owns a given page key (a single tab, or one of a dropdown's items).
const tabOf = page => TABS.find(t => t.key === page || (t.items || []).some(i => i.key === page));

/* ── Inner app (authenticated) ──────────────────────────────── */
const DEFAULT_PAGE = 'reports';
const STORAGE_KEY  = 'axsys_page';

function getInitialPage() {
  // A hash like #/#/groups overrides persisted state (deep link / refresh).
  try {
    const h = window.location.hash.replace(/^#\/?/, '');
    if (h && PAGE_KEYS.has(h)) return h;
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored && PAGE_KEYS.has(stored)) return stored;
    return DEFAULT_PAGE;
  } catch {
    return DEFAULT_PAGE;
  }
}

function InnerApp() {
  const { currentUser, logout } = useAuth();
  const [page, setPageState] = useState(getInitialPage);

  // Persist the active screen so a refresh returns to the same place.
  // Reflect the change in the URL hash and history so back/forward work too.
  const setPage = useCallback((next) => {
    setPageState(next);
    try { localStorage.setItem(STORAGE_KEY, next); } catch (_) {}
    try { history.replaceState(null, '', `#${next}`); } catch (_) {}
  }, []);

  const [helpOpen, setHelpOpen] = useState(false);

  const [twoFactorOpen, setTwoFactorOpen] = useState(false);

  // Controllers that are offline (checked as often as the Devices list refreshes).
  const [downDevices, setDownDevices] = useState([]);
  useEffect(() => {
    let on = true;
    const load = () => devicesApi.alerts().then(d => { if (on) setDownDevices(Array.isArray(d) ? d : []); }).catch(() => {});
    load();
    const t = setInterval(load, 10000);
    return () => { on = false; clearInterval(t); };
  }, []);

  // Site timezone: load once; re-render when it changes so times reformat.
  const [, setTzTick] = useState(0);
  useEffect(() => {
    settingsApi.all().then(d => setSiteTz(d?.parameters?.site_timezone)).catch(() => {});
    return onSiteTzChange(() => setTzTick(t => t + 1));
  }, []);

  useEffect(() => {
    const onHash = () => setPageState(window.location.hash.replace(/^#\/?/, '') || DEFAULT_PAGE);
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Shared data loaded once at the top level
  const { data: schedules = [] } = useApi(() => schedApi.list(), []);
  const { data: doors      = [] } = useApi(() => doorApi.list(),  []);
  const { data: persons    = [], refetch: refetchPersons } = useApi(() => personsApi.list(), []);
  const { data: devices = [] } = useApi(() => devicesApi.list(), []);

  const isAdmin = currentUser?.role === 'Admin';
  const initials = currentUser?.name?.split(' ').map(w => w[0]).join('').slice(0,2).toUpperCase() || '??';

  const screens = {
    persons:   <ErrorBoundary><PersonnelScreen schedules={schedules} doors={doors}/></ErrorBoundary>,
    groups:    <ErrorBoundary><GroupsScreen/></ErrorBoundary>,
    schedules: <ErrorBoundary><SchedulesScreen/></ErrorBoundary>,
    devices:   <ErrorBoundary><DevicesScreen/></ErrorBoundary>,
    boardsetup: <ErrorBoundary>{isAdmin && <BoardSetupScreen/>}</ErrorBoundary>,
    readers:   <ErrorBoundary><ReadersScreen/></ErrorBoundary>,
    reports:   <ErrorBoundary><ReportsScreen persons={persons} devices={devices} schedules={schedules}/></ErrorBoundary>,
    users:     <ErrorBoundary><UserManagementScreen/></ErrorBoundary>,
    system:    <ErrorBoundary><SystemScreen/></ErrorBoundary>,
  };

  const activeTab = tabOf(page);

  return (
    <div style={{ display:'flex', flexDirection:'column', height:'100vh', width:'100%', overflow:'hidden' }}>
      {/* Top tab bar — replaces the sidebar for more horizontal space */}
      <header className="tabbar">
        <div className="tabbar-logo"><i className="ti ti-lock-access"/>AXSYS</div>
        <nav className="tabbar-tabs">
          {TABS.map(tab => {
            const active = activeTab?.key === tab.key;
            const visibleItems = (tab.items || []).filter(i => !i.admin || isAdmin);
            // Single-screen tab: click to switch.
            if (!tab.items) {
              return (
                <button key={tab.key} className={`tabbar-tab${active ? ' active' : ''}`} onClick={() => setPage(tab.key)}>
                  <i className={`ti ${tab.icon}`}/>{tab.label}
                </button>
              );
            }
            // Dropdown tab.
            return (
              <DropdownTab
                key={tab.key}
                tab={tab}
                page={page}
                isAdmin={isAdmin}
                visibleItems={visibleItems}
                onSelect={setPage}
              />
            );
          })}
        </nav>
        <div className="tabbar-user">
          {downDevices.length > 0 && (
            <button className="badge b-rose" style={{ border:0, cursor:'pointer', marginRight:8 }} onClick={() => setPage('devices')}
              title={downDevices.map(d => `${d.name}: offline ${d.minutes} min`).join('\n')}>
              <i className="ti ti-plug-connected-x" style={{ marginRight:4 }}/>{downDevices.length === 1 ? `${downDevices[0].name} offline` : `${downDevices.length} controllers offline`}
            </button>
          )}
          <div className="nav-user-avatar">{initials}</div>
          <div className="tabbar-user-meta">
            <div className="tabbar-user-name">{currentUser?.name}</div>
            <div className="tabbar-user-role">{currentUser?.role}</div>
          </div>
          <button className="ghost tabbar-logout" onClick={() => setHelpOpen(o => !o)} title="Help for this screen" aria-label="Help" aria-pressed={helpOpen}>
            <i className="ti ti-help-circle"/>
          </button>
          <button className="ghost tabbar-logout" onClick={() => setTwoFactorOpen(true)} title="Two-step login" aria-label="Two-step login">
            <i className="ti ti-shield-lock"/>
          </button>
          <button className="ghost tabbar-logout" onClick={logout} title="Sign out">
            <i className="ti ti-logout"/>
          </button>
        </div>
      </header>

      {/* Main content — now spans the full width */}
      <div className="content-area">{(screens[page] || screens.reports)}</div>
      {helpOpen && <HelpPanel page={page} onClose={() => setHelpOpen(false)}/>}
      {twoFactorOpen && <TwoFactorModal onClose={() => setTwoFactorOpen(false)}/>}
    </div>
  );
}

/* ── Dropdown tab: a tab that expands into a menu of screens ── */
function DropdownTab({ tab, page, visibleItems, onSelect }) {
  const [open, setOpen] = useState(false);
  const active = visibleItems.some(i => i.key === page) || tab.key === page;
  const ref = React.useRef(null);

  // Close the menu on an outside click.
  useEffect(() => {
    if (!open) return;
    const onDoc = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  const currentLabel = visibleItems.find(i => i.key === page)?.label || tab.label;

  return (
    <div className="tabbar-dropdown" ref={ref}>
      <button
        className={`tabbar-tab${active ? ' active' : ''}`}
        onClick={() => setOpen(o => !o)}
        aria-haspopup="menu"
        aria-expanded={open}>
        <span className="tabbar-tab-label">{currentLabel}</span>
        <i className={`ti ti-chevron-down tabbar-caret${open ? ' open' : ''}`}/>
      </button>
      {open && (
        <div className="tabbar-menu" role="menu">
          {visibleItems.map(item => (
            <button
              key={item.key}
              role="menuitem"
              className={`tabbar-menu-item${page === item.key ? ' active' : ''}`}
              onClick={() => { onSelect(item.key); setOpen(false); }}>
              {item.label}
              {page === item.key && <i className="ti ti-check"/>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── Root ────────────────────────────────────────────────────── */
export default function App() {
  return (
    <AuthProvider>
      <AppGate/>
    </AuthProvider>
  );
}

function AppGate() {
  const { currentUser } = useAuth();
  // Emailed reset links point at /?token=... — show the reset screen first so
  // it works whether or not the visitor is currently signed in.
  const resetToken = new URLSearchParams(window.location.search).get('token');
  if (resetToken) return <ResetPasswordScreen token={resetToken}/>;
  return currentUser ? <InnerApp/> : <LoginScreen/>;
}
