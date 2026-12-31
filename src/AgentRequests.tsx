import { chatSessionId } from "./librechatSettingsContext";
import { PolicyMenu, type AccessOptions } from "./HubControls";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";

function isVisibleChat(sessionId: string) {
  const frame = document.querySelector<HTMLIFrameElement>(
    ".librechat-frame iframe",
  );
  return (
    !!frame?.getClientRects().length &&
    chatSessionId(frame.contentWindow?.location) === sessionId
  );
}

type Question = { prompt: string; options: string[]; free: boolean };
type Card = {
  ticket: string;
  detail:
    | { kind: "command"; command: string; cwd: string; reason: string }
    | { kind: "tool"; name: string; input: string }
    | { kind: "input"; questions: Question[] };
};

function RequestCard({
  sessionId,
  card: { ticket, detail },
}: {
  sessionId: string;
  card: Card;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);
  const [answers, setAnswers] = useState<string[]>([]);
  const decide = async (kind: "approve" | "deny" | "cancel" | "answer") => {
    if (busy || !isVisibleChat(sessionId)) return;
    setBusy(true);
    try {
      await invoke("agent_decide", {
        sessionId,
        ticket,
        decision: kind === "answer" ? { kind, answers } : { kind },
      });
    } catch {
      setFailure(true);
      setBusy(false);
    }
  };
  return (
    <section tabIndex={-1} id={"agent-request-" + ticket} className="agent-request" aria-label="Agent request">
      {detail.kind === "tool" ? (
        <>
          <strong>
            Allow Claude to use <bdi>{detail.name}</bdi> once?
          </strong>
          <pre dir="ltr">{detail.input}</pre>
          <button disabled={busy} onClick={() => void decide("approve")}>
            Approve once
          </button>
          <button disabled={busy} onClick={() => void decide("deny")}>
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
          <button disabled={busy} onClick={() => void decide("approve")}>
            Approve once
          </button>
          <button disabled={busy} onClick={() => void decide("deny")}>
            Deny
          </button>
        </>
      ) : (
        <>
          <strong>Codex needs your input</strong>
          {detail.questions.map(({ prompt, options, free }, i) => {
            const update = (value: string) =>
              setAnswers((old) => {
                const next = [...old];
                next[i] = value;
                return next;
              });
            return (
              <fieldset key={i} disabled={busy}>
                <legend>{prompt}</legend>
                {options.map((option, j) => (
                  <label key={j}>
                    <input
                      type="radio"
                      name={ticket + i}
                      checked={answers[i] === option}
                      onChange={() => update(option)}
                    />
                    {option}
                  </label>
                ))}
                {free && (
                  <input
                    aria-label={prompt}
                    maxLength={1024}
                    placeholder="Your answer"
                    value={answers[i] ?? ""}
                    onChange={(e) => update(e.target.value)}
                  />
                )}
              </fieldset>
            );
          })}
          <button
            disabled={
              busy || detail.questions.some((_, i) => !answers[i]?.trim())
            }
            onClick={() => void decide("answer")}
          >
            Submit answers
          </button>
        </>
      )}
      <button disabled={busy} onClick={() => void decide("cancel")}>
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
  const [cards, setCards] = useState<Card[]>([]);
  useEffect(() => {
    if (!sessionId) return;
    let closed = false,
      revision = 0;
    async function refresh() {
      const current = ++revision;
      const result = await invoke<Card[]>("agent_requests", {
        sessionId,
      }).catch(() => []);
      if (!closed && revision === current) setCards(result);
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
    const card = document.getElementById("agent-request-" + target.ticket);
    card?.scrollIntoView({block:"nearest"});
    card?.focus({preventScroll:true});
  }, [live, target]);
  return cards.length ? (
    <div className="agent-requests" aria-live="polite">
      {cards.map((card) => (
        <RequestCard key={card.ticket} card={card} sessionId={sessionId} />
      ))}
    </div>
  ) : null;
}

export function AccessSelector({sessionId, providerId, kind, running, project, onDraft}: {
  sessionId:string;providerId:string;kind:string;running:boolean;
  project:()=>Promise<string>;onDraft:(policy:string)=>void;
}) {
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
    if(!options || running || !isVisibleChat(sessionId))return;
    setPending(true);
    try {
      if(sessionId)await invoke("agent_access",{sessionId,providerId,policy});
      else onDraft(policy);
      setOptions({...options,selected:policy});
      setMessage("");
    } catch {setMessage("Access unchanged. Stop active operations first.");}
    finally {setPending(false);}
  }
  return <>{options && <PolicyMenu kind={kind} options={options} disabled={pending||running} change={change}/>}
    {message && <small role="alert">{message}</small>}</>;
}
