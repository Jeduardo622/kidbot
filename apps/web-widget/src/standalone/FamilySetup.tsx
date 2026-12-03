import { useState } from 'react';
import { api } from './api.js';

export type Part=string|number|boolean|null;
export interface Intent { action:string; parts:Part[] }
interface Permission {state:string;epoch:number|null;availableReceiptId:string|null}
export interface Player { id:string;preset:string;ageBand:string;version:number;state:string;bindings:Record<string,number>;permissions:Record<string,Permission> }
export interface Setup {
  notice:{id:string;digest:string;text:string};
  receipts:{id:string;purposes:string[]}[];
  attempts:{id:string;state:string}[];
  children:Player[];
}
export const labels:Record<string,string>={core_play:'Core play',metadata_history:'Activity history',
  microphone_input:'Microphone input',speech_playback:'Speech playback',
  blue_fox:'Blue Fox',green_turtle:'Green Turtle',gold_owl:'Gold Owl',
  renewal_required:'Renewal required',core_required:'Core play required'};
export const display=(value:string)=>labels[value]??value.replaceAll('_',' ');
type StepUp=(action:string,parts:Part[])=>Promise<void>;
type Perform=(work:()=>Promise<void>)=>Promise<void>;

export function ConsentForm({setup,stepUp,perform,refresh}:{setup:Setup;stepUp:StepUp;perform:Perform;refresh:()=>Promise<void>}) {
  const [guardian,setGuardian]=useState(false),[chosen,setChosen]=useState<string[]>(['core_play']);
  const pending=setup.attempts.some(a=>a.state==='pending');
  const retrying=setup.attempts.some(a=>a.state==='verification_unavailable');
  return <section><h2>Consent</h2>
    <p className="notice-text">{setup.notice.text}</p>
    {setup.attempts[0] && <p role="status">{retrying?'The verifier is unavailable. Kidbot will retry your existing request.':pending?'Verification pending':'Verification '+display(setup.attempts[0].state)}</p>}
    {['renewal_required','expired'].includes(setup.attempts[0]?.state??'') && <p>Review the current notice and verify again. Then enable the covered permissions for each player in Players.</p>}
    <fieldset><legend>Choose what Kidbot may use</legend>
      <p>Core play is required to activate a player. You can withdraw a choice in Players.</p>
      {['metadata_history','microphone_input','speech_playback'].map(name=><label key={name}>
        <input type="checkbox" checked={chosen.includes(name)} onChange={e=>setChosen(e.target.checked?[...chosen,name]:chosen.filter(x=>x!==name))}/>{display(name)}</label>)}
    </fieldset>
    <label><input type="checkbox" checked={guardian} onChange={e=>setGuardian(e.target.checked)}/>I am the parent or legal guardian</label>
    <button disabled={!guardian||pending||retrying} onClick={()=>void perform(async()=>{
      await api('/parent/notices/acknowledge',{body:{noticeId:setup.notice.id,digest:setup.notice.digest}});
      await stepUp('consent.start',[setup.notice.id,setup.notice.digest,true,...chosen.slice().sort()]);
    })}>Verify parental consent</button> <button onClick={()=>void perform(refresh)}>Refresh status</button>
  </section>;
}

export function Players({setup,stepUp,perform,refresh}:{setup:Setup;stepUp:StepUp;perform:Perform;refresh:()=>Promise<void>}) {
  const [selected,setSelected]=useState(''),[age,setAge]=useState('7-9'),[preset,setPreset]=useState('blue_fox'),
    [covers,setCovers]=useState(false),[optional,setOptional]=useState<string[]>([]);
  const active=setup.children.find(c=>c.id===selected);
  const receipt=setup.receipts[0];
  function select(id:string) {
    const child=setup.children.find(c=>c.id===id);
    setSelected(id); setAge(child?.ageBand??'7-9');setPreset(child?.preset??'blue_fox');setCovers(false);setOptional([]);
  }
  return <section><h2>Players</h2>
    {setup.children.length>0 && <label>Manage player<select value={selected} onChange={e=>select(e.target.value)}>
      <option value="">New player</option>{setup.children.map(c=><option key={c.id} value={c.id}>{display(c.preset)} · {c.ageBand}</option>)}</select></label>}
    {!receipt && !active ? <p>Complete parental verification before creating a player.</p> :
      <><label>Age band<select value={age} onChange={e=>setAge(e.target.value)}>{['4-6','7-9','10-12'].map(v=><option key={v}>{v}</option>)}</select></label>
      <label>Player preset<select value={preset} onChange={e=>setPreset(e.target.value)}>{['blue_fox','green_turtle','gold_owl'].map(v=><option value={v} key={v}>{display(v)}</option>)}</select></label>
      {!active && <label><input type="checkbox" checked={covers} onChange={e=>setCovers(e.target.checked)}/>This consent covers this player</label>}
      {!active && receipt && receipt.purposes.length>1 && <fieldset><legend>Optional permissions for this player</legend>
        {receipt.purposes.filter(p=>p!=='core_play').map(p=><label key={p}><input type="checkbox" checked={optional.includes(p)}
          onChange={e=>setOptional(e.target.checked?[...optional,p]:optional.filter(v=>v!==p))}/>{display(p)}</label>)}
      </fieldset>}
      <button disabled={active?active.state!=='active':!covers} onClick={()=>void perform(()=>active?
        stepUp('profile.update',[active.id,active.version,age,preset]):
        stepUp('profile.create',[receipt!.id,age,preset,true,...['core_play',...optional.filter(p=>receipt!.purposes.includes(p))].sort()]))}>{active?'Save player changes':'Create player'}</button></>}
    {active && <fieldset><legend>Permissions for {display(active.preset)}</legend>{['core_play','metadata_history','microphone_input','speech_playback'].map(p=>{
      const scope=active.permissions[p],epoch=scope?.epoch,cover=scope?.availableReceiptId;
      const status=scope?.state==='verified'?'Enabled':scope?.state==='off'||!scope?'Off':display(scope.state);
      return <div key={p}><span>{display(p)} · {status}</span>{epoch &&
        <button onClick={()=>void perform(async()=>{await api('/parent/children/'+active.id+'/consent-revocations',
          {body:{purpose:p,expectedEpoch:epoch},idempotencyKey:crypto.randomUUID()});await refresh();})}>Withdraw {display(p)}</button>}
        {cover && scope.state!=='verified' && (active.state==='active'||p==='core_play') &&
          <button onClick={()=>void perform(()=>stepUp('profile.enable',[active.id,p,cover,active.version]))}>Enable {display(p)}</button>}</div>;
    })}</fieldset>}
  </section>;
}

export interface Device {id:string;childId:string;platform:string;state:string;version:number;activatedAtMs:number;lastForegroundAtMs:number}
interface Review {reviewId:string;version:number;phrase:string;platform:string;expiresAtMs:number}
export function Devices({setup,devices,accountVersion,stepUp,perform,refresh}:{setup:Setup;devices:Device[];accountVersion:number;stepUp:StepUp;perform:Perform;refresh:()=>Promise<void>}) {
  const [code,setCode]=useState(''),[review,setReview]=useState<Review|null>(null),[selected,setSelected]=useState(''),
    [revoke,setRevoke]=useState<{path:string;version:number;name:string}|null>(null);
  const active=setup.children.filter(c=>c.state==='active');
  return <section><h2>Devices</h2>{active.length===0?<p>Create a player with current consent to activate a device.</p>:<>
    <label>Device code<input autoComplete="off" spellCheck={false} value={code} maxLength={11} onChange={e=>{setCode(e.target.value);setReview(null);}}/></label>
    <button onClick={()=>void perform(async()=>{
      setReview(await api<Review>('/parent/activation-reviews',{body:{code}}));setSelected(active[0]!.id);
    })}>Review device</button>
    {review && <fieldset><legend>Match this device</legend><p>Compare the phrase on both screens before pressing Confirm on the device.</p>
      <strong>{review.phrase}</strong><p>{review.platform} · expires {new Date(review.expiresAtMs).toLocaleTimeString()}</p>
      <p>Setup code {code}</p>
      <label>Player for this device<select value={selected} onChange={e=>setSelected(e.target.value)}>{active.map(c=><option value={c.id} key={c.id}>{display(c.preset)}</option>)}</select></label>
      <p>Approval signs this parent session out. Finish setup on the device in front of you.</p>
      <button onClick={()=>void perform(()=>stepUp('device.activate',[review.reviewId,review.version,selected]))}>Approve device</button></fieldset>}</>}
    <h3>Activated devices</h3>{devices.length===0?<p>No devices have been activated.</p>:<ul>{devices.map(d=><li key={d.id}>
      {display(setup.children.find(c=>c.id===d.childId)?.preset??'Player')} · {d.platform} · {d.state}
      <p>Activated {new Date(d.activatedAtMs).toLocaleString()}. Last played {new Date(d.lastForegroundAtMs).toLocaleString()}.</p>
      {d.state==='active' && <button onClick={()=>void perform(async()=>{
        await api('/parent/devices/'+d.id+'/revoke',{body:{expectedVersion:d.version}});await refresh();
      })}>Revoke device</button>}</li>)}</ul>}
    {devices.some(d=>d.state==='active') && <fieldset><legend>Revoke multiple devices</legend>
      {active.filter(p=>devices.some(d=>d.childId===p.id && d.state==='active')).map(p=>
        <button key={p.id} onClick={()=>setRevoke({path:'/parent/children/'+p.id+'/revoke-devices',version:p.version,name:display(p.preset)})}>Revoke all devices for {display(p.preset)}</button>)}
      <button onClick={()=>setRevoke({path:'/parent/revoke-devices',version:accountVersion,name:'this family'})}>Revoke all family devices</button>
      {revoke && <div><p>Every device for {revoke.name} will need activation again.</p>
        <button onClick={()=>void perform(async()=>{await api(revoke.path,{body:{expectedVersion:revoke.version}});setRevoke(null);await refresh();})}>Confirm device revocation</button>
        <button onClick={()=>setRevoke(null)}>Keep devices</button></div>}
    </fieldset>}
  </section>;
}

export function intentCommand(intent:Intent) {
  const p=intent.parts;
  switch(intent.action){
    case 'consent.start': return {label:'Confirm consent request',summary:p.slice(3).map(String).map(display).join(', '),path:'/parent/consent-attempts',
      body:{noticeId:p[0],digest:p[1],relationship:p[2],purposes:p.slice(3)}};
    case 'profile.create': return {label:'Confirm player',summary:display(String(p[2]))+' · '+p[1],path:'/parent/children',
      body:{receiptId:p[0],ageBand:p[1],preset:p[2],coversChild:p[3],purposes:p.slice(4)}};
    case 'profile.update': return {label:'Confirm player changes',summary:display(String(p[3]))+' · '+p[2],path:'/parent/children/'+p[0],
      method:'PATCH' as const,body:{expectedVersion:p[1],ageBand:p[2],preset:p[3]}};
    case 'profile.enable': return {label:'Confirm permission',summary:display(String(p[1])),path:'/parent/children/'+p[0]+'/purposes',
      body:{purpose:p[1],receiptId:p[2],expectedVersion:p[3]}};
    case 'device.activate': return {label:'Confirm activation',summary:'Confirm only if this is the device you just reviewed.',path:'/parent/activation-reviews/'+p[0]+'/approve',
      body:{expectedVersion:p[1],childId:p[2]}};
    default:return null;
  }
}
