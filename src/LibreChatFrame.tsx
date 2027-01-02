import { confirmHub } from "./HubControls";
import { BudgetButton, LiveActions, TaskManager, useRadar } from "./AgentRadar";
import { off, type Budget } from "./agentBudget";
import { HubCommands } from "./HubCommands";
import { AccessSelector, AgentRequests } from "./AgentRequests";
import { useAppUpdates } from "./AppUpdates";
import { desktopLinks } from "./webLinks";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { findSession, titleFromPrompt, usableProvider, type SkillSuggestProgress } from "./agentModel";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { File, Folder, LoaderCircle, Shield, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { AgentStore } from "./agentStore";
import { createPortal } from "react-dom";
import { STANDALONE_PROJECT_ID, buildProviderEndpointMap, type LibreChatBridge } from "./librechatBridge";
import { ProjectGraph } from "./ProjectGraph";
import { chatSessionId, settingsProjectId } from "./librechatSettingsContext";
import "./librechat-frame.css";

declare global {
  interface Window {
    xim3kRun?: (sessionId: string, lang: string, script: string, signal: AbortSignal, append: (text: string) => void) => Promise<string>;
    xim3kDrafts?: Awaited<ReturnType<typeof openDrafts>>;
    xim3kLibreChatRequest?: (request: Request) => Promise<Response>;
  }
}

import type { LocalReference } from "./agentModel";
import composerCss from "./agent-composer.css?url&no-inline";

function references(key:string):LocalReference[] {
  try {
    const value = JSON.parse(window.xim3kDrafts?.get(key) ?? "[]");
    return Array.isArray(value) ? value.filter(ref=>ref?.id && typeof ref.path === "string") : [];
  } catch { return []; }
}

const isDraft = (key: string) => /^(textDraft_|filesDraft_)/.test(key);
let draftWrites = Promise.resolve();

async function openDrafts() {
  await draftWrites;
  const drafts = new Map(Object.entries(await invoke<Record<string, string>>("agent_drafts")));
  const legacy = Object.keys(localStorage).filter(isDraft);
  const save = () => invoke<void>("agent_save_drafts", { drafts: Object.fromEntries(drafts) });
  if (legacy.length) {
    for (const key of legacy) drafts.set(key, localStorage.getItem(key) ?? "");
    await save();
    for (const key of legacy) localStorage.removeItem(key);
  }
  let pending = false;
  let write = Promise.resolve();
  return {
    isDraft,
    flush: () => write,
    get: (key: string) => drafts.get(key) ?? null,
    keys: () => [...drafts.keys()],
    update(key: string, value: string | null) {
      if ((!isDraft(key) && !key.startsWith("upload:") && !key.startsWith("localPaths:")) || (drafts.get(key) ?? null) === value) return;
      if (value === null) drafts.delete(key);
      else drafts.set(key, value);
      if (pending) return;
      pending = true;
      write = draftWrites.then(() => {
        pending = false;
        return save();
      });
      draftWrites = write.catch(() => console.error("Could not save encrypted drafts."));
    },
  };
}

export function LibreChatFrame({ store, bridge, onBack, visible, target }: {
  visible: boolean;
  target?: { id: string; ticket?: string };
  store: AgentStore;
  bridge: LibreChatBridge | null;
  onBack: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [readyBridge, setReadyBridge] = useState<LibreChatBridge | null>(null);
  const [draftError, setDraftError] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const view = frame.current?.contentWindow;
    if (!ready || !view || !target || chatSessionId(view.location) === target.id) return;
    view.history.pushState(null, "", "/librechat/c/" + encodeURIComponent(target.id));
    view.dispatchEvent(new PopStateEvent("popstate"));
  }, [target, ready]);
  const readyObserver = useRef<MutationObserver | null>(null);
  const composerSeen = useRef(false);
  const markShell = useCallback(() => {
    if (!performance.getEntriesByName("xim3k:agents:shell-visible").length) {
      performance.mark("xim3k:agents:shell-visible");
    }
    setReady(true);
  }, []);
  const observeReady = useCallback(() => {
    readyObserver.current?.disconnect();
    const doc = frame.current?.contentDocument;
    if (!doc?.documentElement) return;
    const check = () => {
      const composer = doc.querySelector<HTMLTextAreaElement>('textarea');
      const alternate = doc.querySelector('[contenteditable="true"], [role="alert"]');
      if (composer && !composer.disabled && composer.getClientRects().length) {
        if (!composerSeen.current) performance.mark("xim3k:agents:composer-ready");
        composerSeen.current = true;
        readyObserver.current?.disconnect();
      }
      if (doc.querySelector('[role="alert"]') && !performance.getEntriesByName("xim3k:agents:alert").length) {
        performance.mark("xim3k:agents:alert");
      }
      if ((composer && !composer.disabled) || alternate || doc.querySelector("[data-section-actions]")) markShell();
    };
    readyObserver.current = new MutationObserver(check);
    readyObserver.current.observe(doc.documentElement, {
      childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"],
    });
    check();
  }, [markShell]);
  useEffect(() => {
    if (!readyBridge) return;
    // The load event handles normal navigation. This also covers a cached document already loaded.
    observeReady();
    const fallback = window.setTimeout(() => { if (!composerSeen.current) performance.mark("xim3k:agents:still-loading"); }, 8000);
    return () => {
      readyObserver.current?.disconnect();
      clearTimeout(fallback);
    };
  }, [readyBridge, observeReady, markShell]);
  const { state: update, check } = useAppUpdates();
  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (event.origin !== location.origin || event.source !== frame.current?.contentWindow) return;
      if (event.data?.type === "xim3k-check-update") void check(true);
      if (event.data?.type === "xim3k-update-status") publish();
    };
    const publish = () => frame.current?.contentWindow?.postMessage({
      type: "xim3k-update-state", phase: update.phase, version: update.version,
    }, location.origin);
    window.addEventListener("message", listener);
    if (ready) publish();
    return () => window.removeEventListener("message", listener);
  }, [ready, check, update.phase, update.version]);
  useEffect(() => {
    if (ready && visible) void store.refreshUsage();
  }, [store, ready, visible]);
  const usage = useSyncExternalStore(store.subscribe, () => store.getSnapshot().usage);
  useEffect(() => {
    if (!ready) return;
    frame.current?.contentWindow?.postMessage({type: "xim3k-usage", visible,
      usage: Object.values(usage).map(({providerId, windows, checkedAt, error, unavailable,ordinary}) =>
        ({providerId, windows, checkedAt, error, unavailable,ordinary}))}, location.origin);
  }, [ready, usage, visible]);
  const connect = useSyncExternalStore(store.subscribe, () => {
    const { state, models, providerStatus, loading } = store.getSnapshot();
    return !loading && !state.providers.some(p => p.enabled !== false && providerStatus[p.id]?.installed !== false &&
      (!models[p.id] || models[p.id]?.loading || (models[p.id]?.models.length && usableProvider(p, models[p.id], providerStatus[p.id]))));
  });
  const [activeId, setActiveId] = useState("");
  const [, refreshPaths] = useState(0);
  const updatePaths = useCallback((key:string, paths:LocalReference[])=>{
    window.xim3kDrafts?.update(key, paths.length ? JSON.stringify(paths) : null);
    refreshPaths(n=>n+1);
  },[]);
  const [routeKey,setRouteKey] = useState("");
  // Cached conversations can change the route without making a bridge request.
  useEffect(() => {
    const view = frame.current?.contentWindow;
    if (!ready || !view || !visible) return;
    const sync = (event?:Event) => {
      const id = chatSessionId(view.location);
      // The pinned composer replaces /c/new in place while the first stream is live.
      // Only a new history entry or an actual route change retires the binding.
      const promoted=frame.current?.dataset.hubSession;
      if(promoted && !id && view.location.pathname==="/librechat/c/new" &&
        (!event || (event as Event & {navigationType?:string}).navigationType==="replace")){
        setActiveId(promoted);
        return;
      }
      if(frame.current)delete frame.current.dataset.hubSession;
      if (id) bridge?.leaveDraft?.();
      setActiveId(id);
      const project = new URLSearchParams(view.location.search).get("projectId") ?? "";
      setRouteKey(view.location.pathname+":"+project);
    };
    const navigation = (view as Window & { navigation?: EventTarget }).navigation;
    sync();
    navigation?.addEventListener("currententrychange", sync);
    view.addEventListener("popstate", sync);
    return () => {
      navigation?.removeEventListener("currententrychange", sync);
      view.removeEventListener("popstate", sync);
    };
  }, [ready, visible, bridge]);
  const activeState = useSyncExternalStore(store.subscribe, () => store.getSnapshot().state);
  const chat = activeId ? findSession(activeState, activeId) : undefined;
  const [tray,setTray]=useState<HTMLElement|null>(null);
  const [radar,setRadar]=useState<HTMLElement|null>(null);
  const [slot, setSlot] = useState<{node: HTMLElement; endpoint: string}>();
  const draftAccess = useRef<{id:string;policy:string} | null>(null);
  const accessProject = useCallback(async () => (await settingsProjectId(store,bridge,frame.current?.contentWindow?.location)) || STANDALONE_PROJECT_ID,[store,bridge]);
  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (!ready || !doc?.body) return;
    let last: HTMLElement | null = null;
    let previous = "";
    const sync = () => {
      setTray(doc.querySelector<HTMLElement>("[data-hub-tray]"));
      setRadar(doc.querySelector<HTMLElement>("[data-hub-radar]"));
      const node = doc.querySelector<HTMLElement>("[data-hub-permissions]");
      const endpoint = node?.dataset.hubPermissions ?? "";
      if (node === last && endpoint === previous) return;
      last = node;
      previous = endpoint;
      draftAccess.current = null;
      setSlot(node ? {node, endpoint} : undefined);
    };
    const observer = new MutationObserver(records => {
      if (!last?.isConnected || records.some(record => record.type === "attributes" ||
          [...record.addedNodes,...record.removedNodes].some(n=>n.nodeType===1 &&
            ((n as Element).matches("[data-hub-tray],[data-hub-radar]") || (n as Element).querySelector("[data-hub-tray],[data-hub-radar]"))))) sync();
    });
    observer.observe(doc.body, {subtree:true, childList:true, attributeFilter:["data-hub-permissions"]});
    sync();
    return () => observer.disconnect();
  }, [ready, activeId, routeKey]);
  const account = slot && buildProviderEndpointMap(activeState.providers).endpointToProvider.get(slot.endpoint);
  const referenceKey="localPaths:"+(activeId || "new:"+routeKey)+":"+account?.id;
  const paths=references(referenceKey);
  const {data,refresh}=useRadar(visible && ready);
  const [draft,setDraft]=useState<{key:string;value:Budget}>();
  const draftRef=useRef(draft);
  draftRef.current=draft;
  const last=data?.tasks.find(t=>t.session===activeId && t.account===account?.id);
  const task=last && !last.ended?last:undefined;
  const budget=task?.budget ?? (!activeId && draft?.key===referenceKey?draft.value:undefined) ??
    data?.chats[account?.id+"/"+activeId] ?? data?.defaults[account?.id??""] ?? off;
  const completed=useRef("");
  useEffect(()=>{
    if(!last?.ended || completed.current===last.id)return;
    completed.current=last.id;
    const timer=setTimeout(async()=>{
      await store.open(last.session);
      frame.current?.contentWindow?.postMessage({type:"hub-transcript",id:last.session},location.origin);
    },350);
    return ()=>{clearTimeout(timer);completed.current=""};
  },[last?.id,last?.ended,store]);
  const current=useRef({key:referenceKey,account,activeId,visible});
  current.current={key:referenceKey,account,activeId,visible};
  const attach=useCallback(async (folder:boolean, dropped?:string[])=>{
    const {key,account,activeId,visible}=current.current;
    const doc=frame.current?.contentDocument;
    if(!visible || !doc || activeId!==(chatSessionId(doc.location)||frame.current?.dataset.hubSession||""))return;
    if(!account || account.kind==="api"){
      void confirmHub("Choose a local CLI account before attaching PC paths.","OK",doc,true);
      return;
    }
    try{
      const picked=await invoke<LocalReference[]>("agent_references",{paths:dropped,folder});
      if(key!==current.current.key || !current.current.visible || activeId!==(chatSessionId(doc.location)||frame.current?.dataset.hubSession||""))return;
      const next=new Map(references(key).map(item=>[item.path,item]));
      for(const item of picked)if(!next.has(item.path))next.set(item.path,item);
      if(next.size>32)throw "Select up to 32 files and folders.";
      updatePaths(key,[...next.values()]);
    }catch(error){void confirmHub(typeof error==="string"?error:"Could not attach the selected paths.","OK",doc,true);}
  },[updatePaths]);
  useEffect(()=>{
    const view=tray?.ownerDocument.defaultView;
    const pick=()=>void attach(false);
    const folder=()=>void attach(true);
    view?.addEventListener("hub-pick-folder",folder);
    view?.addEventListener("hub-pick-files",pick);
    return ()=>{view?.removeEventListener("hub-pick-files",pick);view?.removeEventListener("hub-pick-folder",folder)};
  },[tray,attach]);
  useEffect(()=>{tray?.ownerDocument.defaultView?.dispatchEvent(new Event("hub-references"));},[tray,paths.length]);
  const switching = chat && chat.providerInstanceId !== account?.id;
  const context = useSyncExternalStore(store.subscribe, () => {
    return findSession(store.getSnapshot().state, activeId)?.context ?? null;
  });
  useEffect(() => {
    const send = () => frame.current?.contentWindow?.postMessage({ type: "xim3k-context", id: activeId, context }, location.origin);
    const receive = (e: MessageEvent) => {
      if (e.origin === location.origin && e.source === frame.current?.contentWindow && e.data?.type === "xim3k-context-ready") send();
    };
    window.addEventListener("message", receive);
    if (ready) send();
    return () => window.removeEventListener("message", receive);
  }, [ready, activeId, context]);
  const repair = useSyncExternalStore(store.subscribe, () => {
    const { state, transcripts } = store.getSnapshot();
    const session = activeId && findSession(state, activeId);
    if (!session || session.orchestrator || session.titleSetByUser === true ||
        !/^new (session|chat)$/i.test(session.title)) return "";
    for (const message of transcripts[activeId]?.messages ?? []) {
      if (message.role !== "user") continue;
      const title = titleFromPrompt(message.text);
      if (!/^new (session|chat)$/i.test(title)) return title;
    }
    return "";
  });
  const back = useRef(onBack);
  back.current = onBack;
  const [graphProject, setGraphProject] = useState<string | null>(null);
  const closeGraph = useCallback(() => setGraphProject(null), []);


  useEffect(() => {
    if (!bridge) return;
    let closed = false;
    let unlisten: (() => void) | undefined;
    let highlighted: HTMLElement | undefined;
    const highlight = (zone?: HTMLElement) => {
      if (zone === highlighted) return;
      highlighted?.removeAttribute("data-drag-over");
      highlighted = zone;
      highlighted?.setAttribute("data-drag-over", "true");
    };
    const suggestions = listen<SkillSuggestProgress>("agent-skill-suggest", ({ payload }) => {
      if (!closed) frame.current?.contentWindow?.postMessage(
        { type: "xim3k-skill-suggest", progress: payload }, window.location.origin,
      );
    }).catch(() => undefined);
    let drop: { token: string; projectId: string; paths: string[] } | undefined;
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (closed) return;
      if (payload.type === "leave") {
        highlight();
        return;
      }
      const iframe = frame.current;
      if (!iframe || !current.current.visible || !iframe.getClientRects().length) {highlight();return;}
      const x = payload.position.x / window.devicePixelRatio;
      const y = payload.position.y / window.devicePixelRatio;
      const rect = iframe.getBoundingClientRect();
      const hit = document.elementFromPoint(x, y) === iframe
        ? iframe.contentDocument?.elementFromPoint((x - rect.left)*iframe.clientWidth/rect.width, (y - rect.top)*iframe.clientHeight/rect.height)
        : undefined;
      const zone = hit?.closest<HTMLElement>("[data-vault-drop]") ?? undefined;
      const surface=hit?.closest<HTMLElement>("[data-hub-drop]");
      const chatTarget=surface && !hit?.closest('[role=dialog],dialog,aside,nav,[role=menu]') &&
        !iframe.contentDocument?.querySelector('dialog[open],[role=dialog][aria-modal=true]') ?
        iframe.contentDocument?.querySelector<HTMLElement>("[data-hub-tray]") : undefined;
      if (payload.type !== "drop") {
        highlight(zone ?? chatTarget ?? undefined);
        return;
      }
      highlight();
      const projectId = zone?.dataset.vaultDrop;
      if (!zone && chatTarget && payload.paths.length) {
        void attach(false,payload.paths);
        return;
      }
      if (!projectId || !payload.paths.length) return;
      const token = crypto.randomUUID();
      drop = { token, projectId, paths: payload.paths };
      iframe.contentWindow?.postMessage({ type: "xim3k-vault-drop", token }, window.location.origin);
    }).then((stop) => {
      if (closed) stop();
      else unlisten = stop;
    }).catch(()=>{if(!closed)void confirmHub("Explorer drop unavailable. Use Attach from PC.","OK",document,true);});

    const request = (incoming: Request) => {
      if (new URL(incoming.url).origin !== window.location.origin) {
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      const location = frame.current?.contentWindow?.location;
      const route = location && { pathname: location.pathname, search: location.search, origin: location.origin };
      setActiveId(chatSessionId(route) || frame.current?.dataset.hubSession || "");
      const {key,account,activeId}=current.current;
      const refs=activeId===chatSessionId(route) ? references(key) : [];
      return bridge.request(incoming, {
        sessionId: chatSessionId(route),
        promoted:sid=>{
          const iframe=frame.current;
          if(!iframe || current.current.key!==key || chatSessionId(iframe.contentWindow?.location))return;
          iframe.dataset.hubSession=sid;
          setDraft(undefined);
          setActiveId(sid);
        },
        referenceAccount:account?.id,
        draftBudget:!activeId && draftRef.current?.key===key?draftRef.current.value:undefined,
        localReferences:refs,
        localPaths:refs.map(ref=>ref.path),
        pathsAccepted: () => {
          updatePaths(key,references(key).filter(item=>!refs.some(ref=>ref.id===item.id)));
        },
        consumeDraftAccess: id => {
          const approved = draftAccess.current?.id === id && !chatSessionId(frame.current?.contentWindow?.location) ? draftAccess.current.policy : undefined;
          draftAccess.current = null;
          return approved;
        },
        projectId: () => settingsProjectId(store, bridge, route),
        takeVaultDrop: (id, token) => {
          if (drop?.token !== token || drop.projectId !== id) return [];
          const { paths } = drop;
          drop = undefined;
          return paths;
        },
        openGraph: setGraphProject,
        back: () => back.current(),
        retryStatus: (sessionId, message) => {
          if (!closed) frame.current?.contentWindow?.postMessage({ type: "xim3k-retry-status", sessionId, message }, window.location.origin);
        },
        modelsReady: (history) => {
          if (!closed) frame.current?.contentWindow?.postMessage({ type: "xim3k-models-ready", history }, window.location.origin);
        },
      });
    };
    window.xim3kRun = async (sessionId, lang, script, signal, append) => {
      const iframe = frame.current;
      if (!iframe || !iframe.getClientRects().length || chatSessionId(iframe.contentWindow?.location) !== sessionId) {
        throw new Error("Open this conversation before running a command.");
      }
      const id = crypto.randomUUID();
      const output = new Channel<string>();
      output.onmessage = append;
      const cancel = () => { void invoke("cancel_shell", { sessionId, id }); };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        return await invoke<string>("run_shell", { id, sessionId, lang, script, output });
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    };
    window.xim3kLibreChatRequest = request;
    for (const name of ["drafts-start", "drafts-ready", "frame-load", "composer-ready", "shell-visible", "alert"]) {
      performance.clearMarks("xim3k:agents:" + name);
    }
    performance.mark("xim3k:agents:drafts-start");
    void openDrafts().then((drafts) => {
      if (closed) return;
      performance.mark("xim3k:agents:drafts-ready");
      window.xim3kDrafts = drafts;
      setReadyBridge(bridge);
    }).catch(() => { if (!closed) setDraftError(true); });
    return () => {
      closed = true;
      delete window.xim3kRun;
      delete window.xim3kDrafts;
      highlight();
      unlisten?.();
      void suggestions.then((stop) => stop?.());
      if (window.xim3kLibreChatRequest === request) delete window.xim3kLibreChatRequest;
    };
  }, [bridge, store,attach,updatePaths]);

  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (!doc || !visible || !ready || doc.documentElement.dataset.motion !== "full") return;
    const animations = Array.from(doc.querySelectorAll("nav, [data-greeting-ready], form:has(textarea)"),
      (node, i) => node.animate([{opacity:.25, translate:"0 7px"}, {opacity:1,translate:"0 0"}],
        {duration:185,delay:Math.min(i,3)*25,fill:"backwards",easing:"ease-out"}));
    return () => animations.forEach(a => a.cancel());
  }, [visible,ready]);
  return (
    <section className="librechat-frame" inert={!visible} style={visible ? undefined : { display: "none" }} aria-label="Agent workspace">
      {ready && visible && slot && <HubCommands key={activeId+":"+slot.endpoint} node={slot.node} store={store} account={account?.id}/>}
      {ready && visible && slot && account && createPortal(<>
        <link rel="stylesheet" href={composerCss}/>
        {data && !switching && !chat?.parentSessionId && <BudgetButton key={"budget:"+referenceKey} initial={budget} account={account} usage={usage[account.id]}
          save={async value=>{
            if(current.current.key!==referenceKey)throw "Conversation changed.";
            if(!activeId)setDraft({key:referenceKey,value});
            else await store.budget(account.id,activeId,value,task?.id);
          }}/>}
        {account.kind==="api" || chat?.parentSessionId || switching ?
          <button type="button" className="hub-shield" disabled title={account.kind==="api"?"Text only · no PC access":switching?"Switching resets access to Ask":"Subagent · restricted"}><Shield size={17}/></button> :
          <AccessSelector key={referenceKey} account={account.label || account.kind} sessionId={activeId} providerId={account.id}
          kind={account.kind} running={chat?.status==="running"}
          project={accessProject} onDraft={policy => { draftAccess.current = {id:account.id,policy}; }}/>}
      </>, slot.node)}
      {ready && visible && tray && createPortal(<>
        {paths.length>0 && <div className="hub-paths" aria-label="Local path references">
          {paths.map(ref=><button type="button" key={ref.id} title={ref.path} data-hub-reference=""
            aria-label={"Remove "+ref.name} onClick={()=>updatePaths(referenceKey,paths.filter(p=>p.id!==ref.id))}>
            {ref.kind==="folder"?<Folder size={14}/>:<File size={14}/>}<bdi>{ref.name}</bdi><small>Local</small><X size={13}/></button>)}
          <small>Shares paths under current permissions · Without text, send “Use the attached local path references.”</small>
        </div>}
        {task && <LiveActions key={task.id} task={task} store={store} tray={tray} refs={paths} refresh={refresh}
          queue={data?.queue[activeId]??[]} accepted={()=>updatePaths(referenceKey,references(referenceKey).filter(item=>!paths.some(ref=>ref.id===item.id)))}/>}
        {last?.ended && last.stopped && <div className="hub-actions">{last.status} · Review your budget before continuing.
          {last.status==="Interrupted" && <button type="button" onClick={()=>{
            const doc=tray.ownerDocument;
            const input=doc.querySelector<HTMLTextAreaElement>("textarea[data-testid=text-input]");
            if(!input)return;
            input.focus();
            if(!input.value){
              const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input),"value")?.set;
              setter?.call(input,"Continue from the last confirmed step.");
              input.dispatchEvent(new Event("input",{bubbles:true}));
            }
          }}>Resume draft</button>}
        </div>}
        {activeId && <AgentRequests key={activeId} sessionId={activeId} target={target?.id === activeId ? target : undefined}/>}
      </>,tray)}
      {radar && createPortal(<><link rel="stylesheet" href={composerCss}/>
        {data?<TaskManager data={data} store={store} state={activeState} usage={usage} open={id=>{
          const view=frame.current?.contentWindow;
          if(!view)return;
          view.document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
          view.history.pushState(null,"","/librechat/c/"+encodeURIComponent(id));
          view.dispatchEvent(new PopStateEvent("popstate"));
        }}/>:<button type="button" onClick={refresh}>Reload task manager</button>}
      </>,radar)}
      {ready && repair && <div className="agent-banner">
        <button type="button" onClick={async () => {
          const session = findSession(store.getSnapshot().state, activeId);
          if (!session || session.titleSetByUser === true || !/^new (session|chat)$/i.test(session.title) ||
              chatSessionId(frame.current?.contentWindow?.location) !== activeId) return;
          if (await confirmHub("Rename this chat to “" + repair + "”?") && await store.renameSession(activeId, repair)) {
            frame.current?.contentWindow?.dispatchEvent(new Event("xim3k-title-updated"));
          }
        }}>Use suggested title · {repair}</button>
      </div>}
      {ready && connect && <div role="status" className="agent-banner">Connect Provider · Open Settings → Providers to add or enable an account.</div>}
      {bridge && bridge === readyBridge && <iframe ref={frame} src="/librechat/index.html" title="LibreChat" data-ready={ready} onLoad={() => {
        const doc = frame.current?.contentDocument;
        if (doc) doc.defaultView?.addEventListener("pagehide",desktopLinks(doc),{once:true});
        performance.mark("xim3k:agents:frame-load");
        observeReady();
      }} />}
      {draftError && <p role="alert">Windows could not open your encrypted drafts. Return to the hub and retry. <button onClick={onBack}>Back to hub</button></p>}
      {!ready && !draftError && <div role="status" className="agent-loading"><LoaderCircle size={26} aria-hidden="true" />Opening Agents…</div>}
      {graphProject !== null && <ProjectGraph store={store} initialProjectId={graphProject} onClose={closeGraph} />}
    </section>
  );
}
