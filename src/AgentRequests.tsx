import { Check, Circle, Square, SquareCheck } from "lucide-react";
import { chatSessionId } from "./librechatSettingsContext";
import { PolicyMenu, type AccessOptions } from "./HubControls";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";

function isVisibleChat(sessionId: string) {
  const frame = document.querySelector<HTMLIFrameElement>(
    ".librechat-frame iframe",
  );
  return (
    !!frame?.getClientRects().length &&
    (chatSessionId(frame.contentWindow?.location)||frame.dataset.hubSession||"") === sessionId
  );
}

type Question = { id:string; header:string; prompt:string; options:string[]; descriptions:string[]; multiple:boolean; free:boolean };
type Card = {
  ticket: string;
  detail:
    | { kind: "command"; command: string; cwd: string; reason: string }
    | { kind: "tool"; name: string; input: string }
    | { kind: "input"|"form"; questions: Question[] };
};

function RequestCard({
  sessionId,
  card: { ticket, detail }, report,
}: {
  sessionId: string;
  card: Card;
  report:(message:string)=>void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);
  const sending=useRef(false);
  const [selected,select]=useState<Record<number,string[]>>({});
  const [text,edit]=useState<Record<number,string>>({});
  const answers=detail.kind==="input" || detail.kind==="form"?detail.questions.map((_,i)=>[...(selected[i]??[]),...(text[i]?.trim()?[text[i].trim()]:[])]):[];
  const decide = async (kind: "approve" | "deny" | "cancel" | "answer") => {
    if (sending.current || !isVisibleChat(sessionId)) return;
    sending.current=true;
    setBusy(true);
    try {
      await invoke("agent_decide", {
        sessionId,
        ticket,
        decision: kind === "answer" ? { kind, answers } : { kind },
      });
      report(kind==="answer"?"Answers sent":kind==="cancel"?"Cancellation sent":"Decision sent");
    } catch {
      report("Reply unconfirmed or expired. Check the conversation before continuing.");
      sending.current=false;
      setFailure(true);
      setBusy(false);
    }
  };
  return (
    <section tabIndex={-1} id={"agent-request-" + ticket} className="agent-request" aria-label="Agent request">
      {detail.kind === "tool" ? (
        <>
          <strong>
            Allow the agent to use <bdi>{detail.name}</bdi> once?
          </strong>
          <pre dir="ltr">{detail.input}</pre>
          <button type="button" disabled={busy} onClick={() => void decide("approve")}>
            Approve once
          </button>
          <button type="button" disabled={busy} onClick={() => void decide("deny")}>
            Deny
          </button>
        </>
      ) : detail.kind === "command" ? (
        <>
          <strong>Allow Codex to run this command outside the sandbox?</strong>
          <pre dir="ltr">{detail.command}</pre>
          <p>
            Working directory · <bdi>{detail.cwd}</bdi>
          </p>
          {detail.reason && (
            <p>
              Provider reason · <bdi>{detail.reason}</bdi>
            </p>
          )}
          <p>This command may change files and access the network.</p>
          <button type="button" disabled={busy} onClick={() => void decide("approve")}>
            Approve once
          </button>
          <button type="button" disabled={busy} onClick={() => void decide("deny")}>
            Deny
          </button>
        </>
      ) : (
        <>
          <strong>Waiting for your input</strong>
          {detail.questions.map(({id,header,prompt,options,descriptions,multiple,free},i)=>
            <fieldset key={id} disabled={busy}>
              <legend><small>{i+1}/{detail.questions.length} · {header} {multiple?"· Select all that apply":""}</small><br/>{prompt}</legend>
              <div role={multiple?"group":"radiogroup"} aria-label={prompt}>
              {options.map((option,j)=>{
                const chosen=selected[i]??[];
                const checked=chosen.includes(option);
                const Icon=multiple?(checked?SquareCheck:Square):(checked?Check:Circle);
                return <button type="button" className="hub-answer" key={option} role={multiple?"checkbox":"radio"} aria-checked={checked}
                  onClick={()=>{
                    if(!multiple) edit({...text,[i]:""});
                    select({...selected,[i]:multiple?(checked?chosen.filter(o=>o!==option):[...chosen,option]):[option]});
                  }}><Icon size={15}/><span>{option}<small>{descriptions[j]}</small></span></button>;
              })}
              </div>
              {free && <input aria-label={prompt} maxLength={1024} placeholder={options.length?"Other":"Your answer"}
                value={text[i]??""} onChange={e=>{
                  if(!multiple)select({...selected,[i]:[]});
                  edit({...text,[i]:e.target.value});
                }} onKeyDown={e=>{e.stopPropagation();if(e.key==="Enter")e.preventDefault();}}/>}
            </fieldset>)}
          <button className="hub-submit" type="button"
            disabled={
              busy || answers.some(a=>!a.length)
            }
            onClick={() => void decide("answer")}
          >
            Submit answers
          </button>
        </>
      )}
      <button type="button" disabled={busy} onClick={() => void decide("cancel")}>
        Cancel
      </button>
      {failure && (
        <p role="alert">
          This request could not be answered. It may have expired.
        </p>
      )}
    </section>
  );
}

export function AgentRequests({ sessionId, target }: { sessionId: string; target?: {ticket?:string} }) {
  const [notice,report]=useState("");
  useEffect(()=>{
    if(!notice || notice.includes("unconfirmed"))return;
    const timeout=setTimeout(()=>report(""),4000);
    return ()=>clearTimeout(timeout);
  },[notice]);
  const [cards, setCards] = useState<Card[]>([]);
  useEffect(() => {
    if (!sessionId) return;
    let closed = false,
      revision = 0;
    async function refresh() {
      const current = ++revision;
      const result = await invoke<Card[]>("agent_requests", {
        sessionId,
      }).catch(() => null);
      if (closed || revision!==current)return;
      if(!result){report("Could not refresh requests. Waiting for the provider.");return;}
      if(result.length)report("");
      setCards(result);
    }
    const subscription = listen<string>("agent-requests", (e) => {
      if (e.payload === sessionId) void refresh();
    }).then((unlisten) => {
      if (!closed) void refresh();
      return unlisten;
    });
    return () => {
      closed = true;
      void subscription.then((dispose) => dispose());
    };
  }, [sessionId]);
  const live = cards.some(card => card.ticket === target?.ticket);
  useEffect(() => {
    if (!live || !target?.ticket) return;
    const card = document.querySelector<HTMLIFrameElement>(".librechat-frame iframe")?.contentDocument?.getElementById("agent-request-" + target.ticket);
    card?.scrollIntoView({block:"nearest"});
    card?.focus({preventScroll:true});
  }, [live, target]);
  return cards.length || notice ? (
    <div className="agent-requests" aria-live="polite">
      {notice && <small role="status">{notice} <button type="button" onClick={()=>report("")}>Dismiss</button></small>}
      {cards.map((card) => (
        <RequestCard report={report} key={card.ticket} card={card} sessionId={sessionId} />
      ))}
    </div>
  ) : null;
}

export function AccessSelector({account, sessionId, providerId, kind, running, project, onDraft}: {
  account:string;sessionId:string;providerId:string;kind:string;running:boolean;
  project:()=>Promise<string>;onDraft:(policy:string)=>void;
}) {
  const alive = useRef(true);
  useEffect(()=>{alive.current=true; return ()=>{alive.current=false};},[]);
  const [options,setOptions]=useState<AccessOptions>();
  const [pending,setPending]=useState(false);
  const [message,setMessage]=useState("");
  useEffect(()=>{
    let closed=false;
    void (async()=>{
      const projectId=await project();
      const available=await invoke<AccessOptions>("agent_access_options",{providerId,projectId});
      if(sessionId) available.selected=await invoke<string>("agent_access",{sessionId,providerId});
      if(!closed)setOptions(available);
    })().catch(()=>{if(!closed)setMessage("Access unavailable");});
    return ()=>{closed=true;};
  },[providerId,sessionId,project]);
  async function change(policy:string){
    if(!alive.current || !options || running || !isVisibleChat(sessionId))return;
    setPending(true);
    try {
      if(sessionId)await invoke("agent_access",{sessionId,providerId,policy});
      else onDraft(policy);
      setOptions({...options,selected:policy});
      setMessage("");
    } catch {setMessage("Access unchanged. Stop active operations first.");}
    finally {setPending(false);}
  }
  return <>{options && <PolicyMenu account={account} kind={kind} options={options} disabled={pending||running} change={change}/>}
    {message && <small role="alert">{message}</small>}</>;
}
