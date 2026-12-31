import { Toggle } from "./HubControls";
import {useEffect,useState} from 'react';

const key='xim3k.publicLinkPreviews';
export function useProfile(){
  const [name,set]=useState<string|null>();
  useEffect(()=>{
    let live=true;
    const change=(e:Event)=>{live=false;set((e as CustomEvent).detail)};
    window.addEventListener('profile-change',change);
    fetch('/api/xim3k/profile').then(r=>r.json()).then(data=>{if(live)set(data.name)}).catch(()=>{});
    return ()=>{live=false;window.removeEventListener('profile-change',change)};
  },[]);
  return name;
}
export function Profile({initial='',welcome=false}){
  const [value,set]=useState(initial);
  const [status,notify]=useState('');
  async function save(name:string){
    try{
      const r=await fetch('/api/xim3k/profile',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});
      if(!r.ok)throw Error();
      const saved=(await r.json()).name;
      set(saved);notify('Saved');
      window.dispatchEvent(new CustomEvent('profile-change',{detail:saved}));
    }catch{notify('Could not save your name.')}
  }
  return <form className="xim-profile bg-surface-primary border-border-light rounded-2xl border p-4" onSubmit={e=>{e.preventDefault();void save(value)}}>
    <label className="block font-medium">{welcome?'Welcome to Agents':'Display name'}
      <input className="border-border-medium my-2 block w-full rounded-lg border bg-transparent p-2" placeholder="What should we call you?" maxLength={64} value={value} onChange={e=>set(e.target.value)}/>
    </label>
    <p className="text-text-secondary text-xs">Optional - Stored only on this device</p>
    <button className="bg-surface-secondary mt-3 rounded-lg px-3 py-2" type="submit">{welcome?'Continue':'Save'}</button>
    <button className="px-3" type="button" onClick={()=>save('')}>{welcome?'Skip':'Reset'}</button>
    <span role="status">{status}</span>
  </form>
}
export default function Privacy(){
  const name=useProfile();
  const [enabled,set]=useState(localStorage.getItem(key)==='on');
  useEffect(()=>{
    const sync=()=>set(localStorage.getItem(key)==='on');
    window.addEventListener('storage',sync);
    return ()=>window.removeEventListener('storage',sync);
  },[]);
  return <div className="grid gap-5">
    {name!==undefined&&<Profile key={name} initial={name??''}/>}
    <label><Toggle label="Web previews" checked={enabled} onChange={value=>{set(value);localStorage.setItem(key,value?'on':'off')}}/> Web previews
      <p className="text-text-secondary mt-1 text-sm">Hovering a public link contacts the linked site to fetch its title or file details.</p>
    </label>
  </div>
}
