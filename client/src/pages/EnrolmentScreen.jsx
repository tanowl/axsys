import React, { useState } from 'react';
import { siteToday } from '../lib/siteTime.js';
import { enrol as enrolApi, persons as personsApi } from '../api.js';
import { useApi, useMutation } from '../hooks/useApi.js';

/* ── EnrolmentScreen ───────────────────────────────────────── */
export function EnrolmentScreen({ persons: personsProp = [] }) {
  const { data: enrolReaders=[] } = useApi(() => enrolApi.readers(), []);
  const [step,           setStep]           = useState(1);
  const [selectedPerson, setSelectedPerson] = useState(null);
  const [selectedReader, setSelectedReader] = useState(null);
  const [scanState,      setScanState]      = useState('idle');
  const [capturedNum,    setCapturedNum]     = useState('');
  const [capturedFacility,setCapturedFacility]=useState('12');
  const [tokenLabel,     setTokenLabel]     = useState('');
  const [search,         setSearch]         = useState('');
  const [done,           setDone]           = useState(false);
  const persons = personsProp;
  const [save, { loading: saving }] = useMutation();
  const pollRef = React.useRef(null);

  const startScan = async () => {
    setScanState('waiting');
    await enrolApi.start(selectedReader.id);
    let attempts = 0;
    pollRef.current = setInterval(async () => {
      attempts++;
      try {
        const res = await enrolApi.poll(selectedReader.id);
        if (res.ready) {
          clearInterval(pollRef.current);
          setCapturedNum(res.card_number);
          setScanState('received');
          setStep(4);
        }
      } catch (_) {}
      if (attempts > 60) { clearInterval(pollRef.current); setScanState('timeout'); }
    }, 1000);
  };
  const cancelScan = () => { clearInterval(pollRef.current); setScanState('idle'); };
  React.useEffect(() => () => clearInterval(pollRef.current), []);

  const finish = async () => {
    await save(async () => {
      await personsApi.addToken(selectedPerson.id, {
        type: 'card', number: capturedNum, facility_code: capturedFacility || null,
        label: tokenLabel || `${selectedPerson.first_name} Card`,
        status: 'active', issued_date: siteToday(),
      });
    });
    setDone(true);
  };

  const reset = () => { setStep(1);setSelectedPerson(null);setScanState('idle');setCapturedNum('');setTokenLabel('');setDone(false);setSearch(''); };
  const filteredPersons = persons.filter(p => `${p.uid} ${p.first_name} ${p.last_name}`.toLowerCase().includes(search.toLowerCase()));

  if (done) return (
    <div>
      <div className="section-hd"><span className="section-title"><i className="ti ti-scan"/>Card Enrolment:</span></div>
      <div style={{maxWidth:480,margin:'40px auto',textAlign:'center'}}>
        <div style={{width:64,height:64,borderRadius:'50%',background:'var(--emerald-light)',display:'flex',alignItems:'center',justifyContent:'center',margin:'0 auto 16px'}}>
          <i className="ti ti-check" style={{color:'var(--emerald)',fontSize:27}}/>
        </div>
        <div style={{fontSize:15,fontWeight:600,marginBottom:8}}>Card Enrolled Successfully</div>
        <div style={{color:'var(--slate-400)',marginBottom:24}}>Card <span style={{fontFamily:'DM Mono'}}>{capturedNum}</span> assigned to <strong>{selectedPerson?.first_name} {selectedPerson?.last_name}</strong>.</div>
        <button className="primary" onClick={reset}>Enrol Another Card</button>
      </div>
    </div>
  );

  return (
    <div>
      <div className="section-hd"><span className="section-title"><i className="ti ti-scan"/>Card Enrolment:</span>
        <span style={{fontSize:13,color:'var(--slate-400)'}}>Assign a new card via TCP/IP reader</span>
      </div>
      <div style={{maxWidth:580}}>
        {/* Step 1 */}
        <div className={`enrol-step${step===1?' active':step>1?' done':''}`}>
          <div className="enrol-num">{step>1?<i className="ti ti-check" style={{fontSize:13.5}}/>:'1'}</div>
          <div style={{flex:1}}>
            <div style={{fontWeight:600,fontSize:13.5,marginBottom:step===1?10:0}}>Select Person</div>
            {step===1&&<>
              <input placeholder="Search by name or ID…" value={search} onChange={e=>setSearch(e.target.value)} style={{marginBottom:8}} aria-label="Search personnel"/>
              <div style={{maxHeight:200,overflowY:'auto',border:'1px solid var(--border)',borderRadius:6,background:'var(--surface)'}}>
                {filteredPersons.map(p=>(
                  <div key={p.id} onClick={()=>{setSelectedPerson(p);setStep(2);}}
                    style={{display:'flex',alignItems:'center',gap:10,padding:'10px 14px',cursor:'pointer',borderBottom:'1px solid var(--border)'}}
                    onMouseEnter={e=>e.currentTarget.style.background='var(--surface2)'} onMouseLeave={e=>e.currentTarget.style.background=''}>
                    <div style={{width:30,height:30,borderRadius:'50%',background:'var(--indigo-light)',display:'flex',alignItems:'center',justifyContent:'center',fontSize:12,fontWeight:700,color:'var(--indigo)',flexShrink:0}}>{p.first_name?.[0]}{p.last_name?.[0]}</div>
                    <div style={{flex:1}}><div style={{fontWeight:500,fontSize:13.5}}>{p.first_name} {p.last_name}</div><div style={{fontSize:12,color:'var(--slate-400)'}}>{p.dept_name}</div></div>
                    <span className="uid-pill">{p.uid}</span>
                  </div>
                ))}
              </div>
            </>}
            {step>1&&selectedPerson&&<div style={{fontSize:13.5,color:'var(--slate-600)'}}>{selectedPerson.first_name} {selectedPerson.last_name} <span className="uid-pill" style={{marginLeft:4}}>{selectedPerson.uid}</span></div>}
          </div>
        </div>

        {/* Step 2 */}
        {step>=2&&<div className={`enrol-step${step===2?' active':step>2?' done':''}`}>
          <div className="enrol-num">{step>2?<i className="ti ti-check" style={{fontSize:13.5}}/>:'2'}</div>
          <div style={{flex:1}}>
            <div style={{fontWeight:600,fontSize:13.5,marginBottom:step===2?10:0}}>Select Enrolment Reader</div>
            {step===2&&<>
              <div style={{marginBottom:10}}>{enrolReaders.map(r=>(
                <label key={r.id} className="check-label" style={{marginBottom:6,padding:'10px 12px',background:selectedReader?.id===r.id?'var(--surface)':'',borderRadius:6,border:'1px solid '+(selectedReader?.id===r.id?'var(--indigo)':'var(--border)')}}>
                  <input type="radio" name="reader" checked={selectedReader?.id===r.id} onChange={()=>setSelectedReader(r)} style={{width:'auto'}}/>
                  <span style={{fontWeight:500}}>{r.name}</span>
                  <span style={{fontFamily:'DM Mono',fontSize:12,color:'var(--slate-400)',marginLeft:'auto'}}>{r.ip}</span>
                </label>
              ))}</div>
              <div className="field"><label htmlFor="enrol-token-label">Token Label (optional)</label><input id="enrol-token-label" name="label" value={tokenLabel} onChange={e=>setTokenLabel(e.target.value)} placeholder="e.g. Main Entry Card"/></div>
              <button className="primary" disabled={!selectedReader} onClick={()=>{setStep(3);startScan();}}>Start Scan</button>
            </>}
            {step>2&&<div style={{fontSize:13.5,color:'var(--slate-600)'}}>{selectedReader?.name}</div>}
          </div>
        </div>}

        {/* Step 3 */}
        {step===3&&<div className="enrol-step active">
          <div className="enrol-num">3</div>
          <div style={{flex:1}}>
            <div style={{fontWeight:600,fontSize:13.5,marginBottom:12}}>Present Card to Reader</div>
            {scanState==='waiting'&&<>
              <div className="scan-pulse">
                <div className="scan-icon-wrap"><div className="scan-ring"/><div className="scan-icon"><i className="ti ti-credit-card" style={{color:'#fff',fontSize:20}}/></div></div>
                <div style={{fontSize:13.5,fontWeight:600,color:'var(--indigo)'}}>Waiting for card read…</div>
                <div style={{fontSize:13,color:'var(--slate-400)'}}>Present card to <strong>{selectedReader?.name}</strong></div>
              </div>
              <button onClick={cancelScan}>Cancel</button>
            </>}
            {scanState==='timeout'&&<div style={{color:'var(--rose)',fontSize:13.5}}>Timed out. <button className="sm" onClick={startScan}>Try again</button></div>}
          </div>
        </div>}

        {/* Step 4 */}
        {step===4&&<div className="enrol-step active">
          <div className="enrol-num">3</div>
          <div style={{flex:1}}>
            <div style={{fontWeight:600,fontSize:13.5,marginBottom:12}}>Confirm & Save</div>
            <div style={{background:'var(--emerald-light)',border:'1px solid var(--emerald)',borderRadius:8,padding:'12px 16px',marginBottom:16}}>
              <div style={{fontSize:13,color:'#059669',fontWeight:600,marginBottom:4}}><i className="ti ti-check" style={{marginRight:6}}/>Card Read Successfully</div>
              <div style={{fontFamily:'DM Mono',fontSize:14,color:'var(--slate-800)'}}>{capturedNum}</div>
            </div>
            <div className="grid2">
              <div className="field"><label htmlFor="enrol-card-number">Card Number</label><input id="enrol-card-number" name="number" value={capturedNum} onChange={e=>setCapturedNum(e.target.value)} style={{fontFamily:'DM Mono'}}/></div>
              <div className="field"><label htmlFor="enrol-facility-code">Facility Code</label><input id="enrol-facility-code" name="facility_code" value={capturedFacility} onChange={e=>setCapturedFacility(e.target.value)}/></div>
            </div>
            <div className="field"><label htmlFor="enrol-final-token-label">Token Label</label><input id="enrol-final-token-label" name="label" value={tokenLabel||`${selectedPerson?.first_name} Card`} onChange={e=>setTokenLabel(e.target.value)}/></div>
            <div style={{padding:'12px 14px',background:'var(--surface2)',borderRadius:8,border:'1px solid var(--border)',marginBottom:16,fontSize:13.5}}>
              <div style={{color:'var(--slate-500)',marginBottom:4}}>Assigning to:</div>
              <div style={{fontWeight:600}}>{selectedPerson?.first_name} {selectedPerson?.last_name}</div>
              <div style={{fontSize:13,color:'var(--slate-400)'}}>{selectedPerson?.dept_name} · <span style={{fontFamily:'DM Mono'}}>{selectedPerson?.uid}</span></div>
            </div>
            <div style={{display:'flex',gap:8}}>
              <button onClick={()=>{setScanState('idle');setStep(3);startScan();}}>Re-scan</button>
              <button className="primary" onClick={finish} disabled={saving}>{saving?'Saving…':'Save Card & Finish'}</button>
            </div>
          </div>
        </div>}
      </div>
    </div>
  );
}
