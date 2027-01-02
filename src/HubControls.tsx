import { useId, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Eye, FilePenLine, Globe, LockKeyhole, Shield, ShieldAlert, ShieldCheck } from "lucide-react";
import "./hub-controls.css";

export function confirmHub(message: string, accept = "Continue", doc = document, notice = false) {
  return new Promise<boolean>(resolve => {
    const modal = doc.createElement("dialog");
    modal.className = "hub-dialog";
    const text = doc.createElement("p");
    text.textContent = message;
    modal.setAttribute("aria-label", message);
    const footer = doc.createElement("footer");
    const button = (label: string, value: string) => {
      const el = doc.createElement("button");
      el.type = "button";
      el.textContent = label;
      el.onclick = () => modal.close(value);
      footer.append(el);
    };
    if (!notice) button("Cancel", "cancel");
    button(accept, "ok");
    modal.append(text, footer);
    modal.onclose = () => { modal.remove(); resolve(modal.returnValue === "ok"); };
    modal.onclick = event => { if (event.target === modal) modal.close(); };
    doc.body.append(modal);
    modal.showModal();
  });
}

export function Toggle({label, checked, onChange}: {label:string; checked:boolean; onChange:(value:boolean)=>void}) {
  return <button type="button" className="hub-switch" role="switch" aria-label={label}
    aria-checked={checked} onClick={() => onChange(!checked)}><span/></button>;
}

type Option = {value:string; label:string; hint?:string; icon?:ReactNode};
export function Choices({label, options, value, onChange, trigger, disabled}: {
  label:string; options:Option[]; value:string; onChange:(value:string,doc:Document)=>void; trigger?:ReactNode; disabled?:boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [expanded,setExpanded] = useState(false);
  const selected = options.find(item => item.value === value);
  const open = () => {
    const menu=panel.current!, button=target.current!;
    if (menu.matches(":popover-open")) { menu.hidePopover(); return; }
    const rect=button.getBoundingClientRect();
    const view=button.ownerDocument.defaultView!;
    menu.showPopover();
    menu.style.left=Math.max(8,Math.min(rect.left,view.innerWidth-menu.offsetWidth-8))+"px";
    menu.style.top=Math.max(8,rect.top>menu.offsetHeight+10 ? rect.top-menu.offsetHeight-6 :
      Math.min(view.innerHeight-menu.offsetHeight-8,rect.bottom+6))+"px";
    (menu.querySelector<HTMLElement>('[aria-checked="true"]') ?? menu.querySelector("button"))?.focus();
  };
  return <>
    <button ref={target} type="button" disabled={disabled} aria-label={label} aria-haspopup="menu" aria-expanded={expanded}
      aria-controls={id} title={label} className={trigger ? "hub-shield" : "hub-choice"} onClick={open}
      onKeyDown={e=>{if(e.key==="ArrowDown"){e.preventDefault();open();}}}>
      {trigger || <>{selected?.label || label}<ChevronDown size={14}/></>}
    </button>
    <div ref={panel} id={id} popover="auto" role="menu" aria-label={label} className="hub-choices"
      onToggle={e=>setExpanded(e.currentTarget.matches(":popover-open"))}
      onKeyDown={e=>{
        const menu=e.currentTarget;
        const buttons=Array.from(menu.querySelectorAll("button"));
        const index=buttons.indexOf(menu.ownerDocument.activeElement as HTMLButtonElement);
        if(e.key==="Escape" || e.key==="Tab"){ menu.hidePopover(); target.current?.focus(); return; }
        if(!["ArrowUp","ArrowDown","Home","End"].includes(e.key))return;
        e.preventDefault();
        buttons[e.key==="Home"?0:e.key==="End"?buttons.length-1:(index+(e.key==="ArrowUp"?-1:1)+buttons.length)%buttons.length]?.focus();
      }}>
      {options.map(item=><button type="button" role="menuitemradio" key={item.value} aria-checked={item.value===value}
        onClick={event=>{
          panel.current?.hidePopover(); target.current?.focus();
          onChange(item.value,event.currentTarget.ownerDocument);
        }}>{item.icon}<span>{item.label}{item.hint && <small>{item.hint}</small>}</span>
        {item.value===value && <Check size={15}/>}</button>)}
    </div>
  </>;
}

export type AccessOptions = {modes:string[]; selected:string};
export function PolicyMenu({kind, options, disabled, change, account="this provider", defaults=false}: {
  kind:string; account?:string; options:AccessOptions; disabled?:boolean; change:(policy:string)=>void; defaults?:boolean;
}) {
  const choices = [
    {value:"readOnly", label:"Read-only", icon:<Eye size={16}/>, hint:"Codex read-only sandbox. No escalation or Hub delegation."},
    {value:"ask",label:"Ask for approval",icon:<ShieldCheck size={16}/>,hint:kind==="codex"?"Workspace writes allowed. Ask before escalation.":kind==="claude"?"Claude permissions and existing tool rules apply.":"Review ACP tool requests. No OS sandbox."},
    {value:"edits",label:"Auto-approve edits",icon:<FilePenLine size={16}/>,hint:"Claude accepts file edits and basic file commands."},
    {value:"autoReview",label:"Auto-review",icon:<LockKeyhole size={16}/>,hint:kind==="codex"?"Codex reviews approval requests for risk.":"Claude reviews tool risk. Requires an eligible account."},
    {value:"workspaceNetwork",label:"Workspace + network",icon:<Globe size={16}/>,hint:"Allow network access in the Codex workspace sandbox."},
    {value:"full",label:"Full access",icon:<ShieldAlert size={16} color="#e37657"/>,hint:"No routine approval prompts for this chat."},
  ].filter(item=>options.modes.includes(item.value) && (!defaults || item.value!=="full"));
  const active=choices.find(item=>item.value===options.selected);
  if (!choices.length) return <button type="button" className="hub-shield" title="No supported local policy for this CLI" disabled><Shield size={17}/></button>;
  return <Choices options={choices} value={options.selected} disabled={disabled}
    label={disabled?(active?.label ?? "Permissions")+" · Stop the active run to change access":active ? active.label+" · "+active.hint:"Restricted execution unavailable. Chat blocked."}
    trigger={defaults?undefined:<Shield size={17} color={options.selected==="full"?"#ea795d":options.selected==="readOnly"?"#4ebea2":undefined}/>}
    onChange={async(next,doc)=>{
      if(next==="full" && !await confirmHub("Allow "+account+" in this chat to run commands, access the network and change files outside this workspace with your Windows permissions? Access ends on restart or provider switch.","Allow full access",doc))return;
      change(next);
    }}/>;
}
