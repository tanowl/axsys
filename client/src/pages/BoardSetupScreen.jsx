import React, { useEffect, useRef, useState } from 'react';
import { boardSetup as api, devices as devApi } from '../api.js';
import { useApi } from '../hooks/useApi.js';
import { LoadingSpinner, ConnectionStatus } from '../components/shared.jsx';
import { loadPending, savePending } from '../lib/boardSetupPending.js';
import { useBoardTypes } from '../lib/boardTypes.js';

const mono = { fontFamily:'DM Mono', fontSize:13 };
const hint = { fontSize:12.5, color:'var(--slate-500)', marginTop:6, lineHeight:1.5 };
const Step = ({ n, title, children, innerRef, highlight }) => (
  <div ref={innerRef} className="card" style={{ padding:16, marginBottom:16, ...(highlight ? { border:'2px solid var(--indigo)' } : {}) }}>
    <div style={{ fontWeight:600, fontSize:14.5, marginBottom:10 }}><span className="badge b-indigo" style={{ marginRight:8 }}>{n}</span>{title}</div>
    {children}
  </div>
);

// "Please wait" with a spinning wheel, for the steps that take a while.
const Wait = ({ children }) => (
  <div role="status" style={{ display:'flex', alignItems:'center', gap:10, marginTop:12, padding:'10px 12px', borderRadius:8, background:'var(--indigo-light)', fontSize:13.5 }}>
    <i className="ti ti-loader-2" style={{ fontSize:20, color:'var(--indigo)', animation:'spin 1s linear infinite' }}/>
    <div>{children}</div>
    <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
  </div>
);

/* ── Board setup ─────────────────────────────────────────────────
   Find a controller on the network, give it an address, make it an AXSYS device, then hand over to
   Replace board on Devices & Doors. Each step can also be the last: a board that already has the
   right address goes straight to step 4. */
export function BoardSetupScreen() {
  const { data: status, loading } = useApi(() => api.status(), []);
  const { data: devices = [] } = useApi(() => devApi.list(), []);
  const bt = useBoardTypes();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [found, setFound] = useState(null);
  const [typedIp, setTypedIp] = useState('');
  const [password, setPassword] = useState('');
  const [board, setBoard] = useState(null);          // the board being set up, as it described itself
  const [to, setTo] = useState({ ip:'', mask:'', gateway:'' });
  const [waiting, setWaiting] = useState(null);      // { ip, mac, since }: address sent, restart pending
  const [ready, setReady] = useState('');            // the board's address once it is final
  const [target, setTarget] = useState('');          // AXSYS device id, or 'new'
  const [newName, setNewName] = useState('');
  const [done, setDone] = useState(null);            // the /assign answer
  const [connected, setConnected] = useState(false);
  const [pending, setPendingState] = useState(loadPending);   // address changed, step 4 not saved yet
  const setPending = p => { savePending(p); setPendingState(p); };
  const lastStep = useRef(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const run = async (label, fn) => {
    setError(''); setBusy(label);
    try { return await fn(); }
    catch (e) { if (alive.current) setError(e.message || 'Something went wrong'); return null; }
    finally { if (alive.current) setBusy(''); }
  };
  const restart = () => { setBoard(null); setWaiting(null); setReady(''); setDone(null); setConnected(false); setTarget(''); setNewName(''); };

  const find = () => run('find', async () => { restart(); setFound(await api.find()); });
  const choose = ip => run(`read ${ip}`, async () => {
    restart();
    const b = await api.identify(ip, password);
    const net = status?.network || {};
    setBoard(b);
    setTo({ ip: b.at === status?.factoryIp ? '' : b.at, mask: net.mask || b.mask || '255.255.255.0', gateway: net.gateway || b.gateway || '' });
    setTarget(b.device ? String(b.device.id) : '');
  });
  const send = () => {
    if (!window.confirm(`Change the address of board ${board.serial}?\n\n${board.at}  →  ${to.ip}\n\nIt keeps using ${board.at} until you restart it.${board.connected ? `\n\nAXSYS is connected to this board now. Its doors keep working for cards, but AXSYS can't reach it again until you finish these steps.` : ''}`)) return;
    run('send', async () => {
      const r = await api.address({ ip: board.at, serial: board.serial, to: to.ip, mask: to.mask, gateway: to.gateway, password });
      setPending({ serial: board.serial, ip: to.ip, mac: r.mac, model: board.model, doors: board.doors, firmware: board.firmware });
      setWaiting({ ip: to.ip, mac: r.mac, since: Date.now() });
    });
  };

  // After the address is sent: watch for the board to come up there.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting || ready) return undefined;
    setSlow(false);
    let stop = false;
    (async () => {
      while (!stop) {
        try { if ((await api.back(waiting.ip, waiting.mac)).back) { if (!stop) setReady(waiting.ip); return; } } catch (_) { /* keep looking */ }
        if (!stop && Date.now() - waiting.since > 180000) setSlow(true);
        await new Promise(r => setTimeout(r, 3000));
      }
    })();
    return () => { stop = true; };
  }, [waiting, ready]);

  // Pick up a board left at step 3 or 4, e.g. after looking at another page.
  const resume = () => {
    restart(); setError('');
    setBoard({ ...pending, at: pending.ip });
    setTo({ ip: pending.ip, mask: status?.network?.mask || '', gateway: status?.network?.gateway || '' });
    setWaiting({ ip: pending.ip, mac: pending.mac, since: Date.now() });
  };
  // The last step appears below the others: bring it into view so it isn't missed.
  useEffect(() => { if (ready) lastStep.current?.scrollIntoView({ behavior:'smooth', block:'center' }); }, [ready]);

  const assign = () => run('assign', async () => {
    setDone(await api.assign({ ip: ready, serial: board.serial, password, ...(target === 'new' ? { name: newName } : { deviceId: Number(target) }) }));
    if (pending?.serial === board.serial) setPending(null);
  });
  useEffect(() => {
    if (!done?.followed || connected) return undefined;
    let stop = false;
    (async () => {
      while (!stop) {
        try { if ((await api.connected(ready)).connected) { if (!stop) setConnected(true); return; } } catch (_) { /* keep looking */ }
        await new Promise(r => setTimeout(r, 3000));
      }
    })();
    return () => { stop = true; };
  }, [done, connected, ready]);

  const openReplace = () => {
    try { sessionStorage.setItem('axsys_replace_board', String(done.deviceId)); } catch (_) {}
    window.location.hash = '#/devices';
  };

  if (loading) return <LoadingSpinner text="Loading…"/>;
  const controllers = bt.withFeature(devices || [], 'replace');
  const deviceAtTo = controllers.find(d => d.ip === to.ip);
  return (
    <div>
      <div className="section-hd">
        <span className="section-title"><i className="ti ti-plug-connected"/>Board setup:</span>
        <div className="section-actions"><ConnectionStatus/></div>
      </div>
      <div style={{ color:'var(--slate-500)', fontSize:13.5, marginBottom:16 }}>Find a controller on this network, set its address and load it from AXSYS. Use it for a new board, or one that has been factory reset.</div>
      {error && <div className="error-banner" style={{ marginBottom:16 }}><i className="ti ti-alert-circle"/>{error}<button className="xs ghost" style={{ marginLeft:'auto' }} onClick={() => setError('')}>×</button></div>}

      {status?.available && !done && (pending || ready) && <div className="error-banner" style={{ marginBottom:16 }}>
        <i className="ti ti-alert-triangle"/>
        {board ? (ready ? <span><b>Not finished yet.</b> Choose which device this board is in step 4, then press Save.</span>
            : <span><b>Not finished yet.</b> Restart the board (step 3), then choose which device it is and press Save.</span>)
          : <><span><b>Board {pending.serial} isn't finished.</b> It was given the address {pending.ip} but not saved as an AXSYS device.</span>
              <button className="sm" style={{ marginLeft:'auto' }} disabled={!!busy} onClick={resume}>Continue</button>
              <button className="xs ghost" title="Forget this reminder" onClick={() => setPending(null)}>×</button></>}
      </div>}

      {!status?.available ? (
        <div className="card" style={{ padding:16 }}>
          <b>Board setup is not switched on for this server.</b>
          <div style={hint}>Add <code>:docker-compose.boardsetup.yml</code> to the end of <code>COMPOSE_FILE</code> in <code>.env</code>, then run <code>docker compose up -d</code>.</div>
        </div>
      ) : <>
        <Step n="1" title="Find the board">
          <div style={{ display:'flex', gap:8, alignItems:'flex-end', flexWrap:'wrap' }}>
            <button className="primary" disabled={!!busy} onClick={find}><i className="ti ti-search" style={{ marginRight:6 }}/>{busy === 'find' ? 'Looking…' : 'Find boards'}</button>
            <div className="field" style={{ margin:0 }}><label htmlFor="bs-ip">or type its address</label><input id="bs-ip" value={typedIp} onChange={e => setTypedIp(e.target.value.trim())} placeholder="192.168.x.x"/></div>
            <button disabled={!!busy || !typedIp} onClick={() => choose(typedIp)}>{busy === `read ${typedIp}` ? 'Reading…' : 'Use this'}</button>
            <div className="field" style={{ margin:0 }}><label htmlFor="bs-pw">Board password (if it has one)</label><input id="bs-pw" type="password" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)}/></div>
          </div>
          <div style={hint}>This server is {status.network?.ip}. A new or reset board starts at {status.factoryIp}. Connect one new board at a time.</div>
          {busy === 'find' && <Wait><b>Please wait.</b> Looking for boards on the network…</Wait>}
          {busy.startsWith('read ') && <Wait><b>Please wait.</b> Reading the board at {busy.slice(5)}…</Wait>}
          {found && busy !== 'find' && (found.boards.length ? (
            <table style={{ marginTop:12 }}><thead><tr><th>Address</th><th>Hardware address</th><th>In AXSYS</th><th style={{ width:120 }}/></tr></thead>
              <tbody>{found.boards.map(b => (
                <tr key={b.ip + b.mac}>
                  <td style={mono}>{b.ip} {b.factory && <span className="badge b-orange">Factory address</span>}</td>
                  <td style={mono}>{b.mac}</td>
                  <td>{b.device ? <>{b.device.name} <span className={`badge ${b.connected ? 'b-emerald' : 'b-amber'}`}>{b.connected ? 'Connected' : 'Not connected'}</span></> : 'Not set up'}</td>
                  <td>{b.shared ? <span style={{ color:'var(--rose)', fontSize:12.5 }}>Two boards share this address. Unplug one.</span>
                    : <button className="sm" disabled={!!busy} onClick={() => choose(b.ip)}>{busy === `read ${b.ip}` ? 'Reading…' : 'Choose'}</button>}</td>
                </tr>))}</tbody></table>
          ) : <div style={{ ...hint, marginTop:12 }}>No ZKTeco boards found ({found.others} other devices answered). Check the board's power and the lights on its network socket, then try again.</div>)}
        </Step>

        {board && <Step n="2" title="Set its address">
          <div className="grid2" style={{ marginBottom:10, fontSize:13.5 }}>
            <div>Serial number: <b style={mono}>{board.serial}</b><br/>Model: {board.model || '?'}{board.doors ? `, ${board.doors} doors` : ''}</div>
            <div>Address now: <b style={mono}>{board.at}</b><br/>Firmware: {board.firmware || '?'}</div>
          </div>
          {board.ip && board.ip !== board.at && !waiting && <div style={hint}>It already has {board.ip} stored and will use it after a restart.</div>}
          <div style={{ display:'flex', gap:8, alignItems:'flex-end', flexWrap:'wrap' }}>
            {[['ip','New address'],['mask','Subnet mask'],['gateway','Gateway']].map(([k, label]) => (
              <div className="field" style={{ margin:0 }} key={k}><label htmlFor={`bs-${k}-new`}>{label}</label><input id={`bs-${k}-new`} value={to[k]} disabled={!!waiting || !!ready} onChange={e => setTo({ ...to, [k]: e.target.value.trim() })}/></div>
            ))}
            {!waiting && !ready && <button className="primary" disabled={!!busy || !to.ip || to.ip === board.at} onClick={send}>{busy === 'send' ? 'Sending…' : 'Send to board'}</button>}
            {!waiting && !ready && board.at !== status.factoryIp && <button disabled={!!busy} onClick={() => setReady(board.at)}>Keep {board.at}</button>}
          </div>
          {busy === 'send' && <Wait><b>Please wait.</b> Sending the new address and checking the board has stored it…</Wait>}
          {!waiting && !ready && deviceAtTo && to.ip !== board.at && <div style={hint}>{to.ip} is {deviceAtTo.name}'s address in AXSYS. That's right if this board replaces it.</div>}
        </Step>}

        {waiting && <Step n="3" title="Restart the board">
          {ready ? <div style={{ color:'var(--emerald)', fontWeight:600 }}><i className="ti ti-circle-check" style={{ marginRight:6 }}/>The board is back at {ready}.</div> : <>
            <div>The board has stored its new address. <b>Unplug its power for 10 seconds, then plug it back in.</b> Leave the network cable connected.</div>
            <Wait><b>Please wait.</b> Watching for the board at {waiting.ip}. It can take a minute or two to start up, and this page carries on by itself.</Wait>
            {slow && <div style={{ ...hint, color:'var(--rose)' }}>It hasn't appeared after 3 minutes. Check its power and network lights. If it is still at its old address, press Find boards and send the address again.</div>}
          </>}
        </Step>}

        {ready && <Step n="4" title={done ? 'Which device is it?' : 'Last step: which device is it?'} innerRef={lastStep} highlight={!done}>
          {!done ? <><div style={{ display:'flex', gap:8, alignItems:'flex-end', flexWrap:'wrap' }}>
            <div className="field" style={{ margin:0, minWidth:260 }}><label htmlFor="bs-target">AXSYS device</label>
              <select id="bs-target" value={target} onChange={e => setTarget(e.target.value)}>
                <option value="">Choose…</option>
                {controllers.map(d => <option key={d.id} value={d.id}>{d.name} ({d.ip})</option>)}
                <option value="new">A new device</option>
              </select></div>
            {target === 'new' && <div className="field" style={{ margin:0 }}><label htmlFor="bs-name">Name</label><input id="bs-name" value={newName} onChange={e => setNewName(e.target.value)} placeholder="e.g. Pool gates"/></div>}
            <button className="primary" disabled={!!busy || !target || (target === 'new' && !newName.trim())} onClick={assign}>{busy === 'assign' ? 'Checking the board…' : 'Save'}</button>
          </div>
          {busy === 'assign' && <Wait><b>Please wait.</b> Checking it is the right board and saving it…</Wait>}</> : <>
            <div style={{ fontWeight:600 }}>{done.name} is now board {board.serial} at {ready}.</div>
            {done.warning && <div style={{ ...hint, color:'var(--rose)' }}>{done.warning}</div>}
            {!done.followed ? <div style={{ ...hint, color:'var(--rose)' }}>AXSYS won't connect to it from here: {done.reason}.</div>
              : connected ? <div style={{ marginTop:10 }}>
                  <div style={{ color:'var(--emerald)', marginBottom:10 }}><i className="ti ti-circle-check" style={{ marginRight:6 }}/>AXSYS is connected to it, and it shows as online.</div>
                  <button className="primary" onClick={openReplace}>Load its cards and settings…</button>
                  <div style={hint}>Opens Replace board, which writes the cards, schedules and door settings AXSYS has for {done.name}. {target === 'new' && 'Add its doors first.'}</div>
                </div>
              : <Wait><b>Please wait.</b> AXSYS is connecting to the board. This usually takes less than a minute…</Wait>}
          </>}
        </Step>}
      </>}
    </div>
  );
}
