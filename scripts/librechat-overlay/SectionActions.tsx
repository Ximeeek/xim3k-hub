import { useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import useNewChat from '~/hooks/Conversations/useNewChat';
import { FolderPlus, SquarePen, Folder } from 'lucide-react';

type Project = { _id: string; name: string };
export function sectionSpace(event: React.MouseEvent<HTMLElement>) {
  const target = event.target as HTMLElement;
  if (target.closest('a,button,input,li,[role=button],[role=menuitem],[role=dialog],[data-conversation-id]')) return;
  event.preventDefault();
  event.stopPropagation();
  event.currentTarget.querySelector('[data-section-actions]')?.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:event.clientX,clientY:event.clientY}));
}

export default function SectionActions({title,create}: {title:string;create?:()=>void}) {
  const panel = useRef<HTMLDivElement>(null);
  const {startNewChat,newConversation} = useNewChat();
  const navigate = useNavigate();
  const [,setSearch] = useSearchParams();
  const [projects,setProjects] = useState<Project[]>();
  const [filter,setFilter] = useState('');
  const [error,setError] = useState('');
  const choose = async () => {
    const list: Project[] = [];
    let cursor = '0';
    do {
      const response = await fetch('/api/projects?limit=200&cursor='+cursor);
      if (!response.ok) throw Error();
      const page = await response.json();
      list.push(...page.projects);
      cursor = page.nextCursor;
    } while (cursor);
    if(panel.current)panel.current.style.top=Math.max(6,Math.min(innerHeight-330,panel.current.getBoundingClientRect().top))+"px";
    setProjects(list);
    requestAnimationFrame(()=>panel.current?.querySelector('input')?.focus());
  };
  const chat = (id?:string) => {
    panel.current?.hidePopover();
    const params = new URLSearchParams();
    if (id) params.set('projectId',id);
    if (location.pathname.endsWith('/c/new')) setSearch(params,{replace:true,flushSync:true});
    else if (id) navigate('/c/new?'+params.toString());
    if (id) newConversation({template:{chatProjectId:id}});
    else startNewChat();
  };
  const visible = projects?.filter(p=>p.name.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  return <>
    <button data-section-actions type="button" aria-haspopup="dialog" className="text-text-secondary hover:bg-surface-hover flex h-8 min-w-0 flex-1 items-center rounded-lg px-2 text-sm font-medium" onClick={event=>(event.currentTarget.nextElementSibling?.nextElementSibling as HTMLElement)?.click()}
    onContextMenu={event=>{
      event.preventDefault();event.stopPropagation();
      const el=panel.current!;
      const box=event.currentTarget.getBoundingClientRect();
      setProjects(undefined); setFilter(''); setError('');
      el.style.left=Math.max(6,Math.min(innerWidth-282,event.clientX || box.left))+'px';
      el.style.top=Math.max(6,Math.min(innerHeight-(create?70:118),event.clientY || box.bottom+3))+'px';
      el.showPopover();
      requestAnimationFrame(()=>el.querySelector('button')?.focus());
    }}>{title}</button>
    <div popover="auto" role="dialog" aria-label={title} ref={panel} className="xim-section-menu bg-surface-primary text-text-primary border-border-light fixed m-0 overflow-auto rounded-xl border p-1.5 text-sm shadow-xl">
      {create ? <button onClick={()=>{panel.current?.hidePopover();create()}}><FolderPlus size={16}/>New project</button>
       : projects ? <>
          <input className="border-border-medium w-full rounded-lg border bg-transparent p-2" aria-label="Search projects" placeholder="Search projects" value={filter} onChange={e=>setFilter(e.target.value)}/>
          {visible?.map(p=><button key={p._id} onClick={()=>chat(p._id)}><Folder size={16}/>{p.name}</button>)}
          {!visible?.length && <p className="p-3">{projects.length?'No matches':'No projects yet'}</p>}
        </> : <>
          <button onClick={()=>chat()}><SquarePen size={16}/>New chat without a project</button>
          <button onClick={()=>void choose().catch(()=>setError('Could not load projects'))}><Folder size={16}/>New chat in project…</button>
          {error}
        </>}
    </div>
  </>;
}
