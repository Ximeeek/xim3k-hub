import { Channel, invoke } from "@tauri-apps/api/core";

export function webUrl(value: string) {
  if (!/^https?:\/\/[^/\\]/i.test(value) || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function desktopLinks(doc: Document) {
  const dispose = linkCards(doc);
  const follow = (event: MouseEvent) => {
    const anchor = (event.target as Element)?.closest?.("a[href]");
    if (!anchor) return;
    const raw = anchor.getAttribute("href") ?? "";
    if (/^(?:#|\/(?![\\/])|\.\/)/.test(raw)) return;
    if (anchor.hasAttribute("download") && raw.startsWith("blob:")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const url = webUrl(raw);
    if (event.isTrusted && url && event.button <= 1) {
      void invoke("open_web", { url }).catch(() => window.alert("Could not open the link. Check your default browser."));
    }
  };
  doc.addEventListener("click", follow, true);
  doc.addEventListener("auxclick", follow, true);
  return () => {
    dispose();
    doc.removeEventListener("click", follow, true);
    doc.removeEventListener("auxclick", follow, true);
  };
}
type Preview = { title: string; description: string; file: boolean; name: string; mime: string; size?: number };
const previews = new Map<string, Preview>();
const preference = "xim3k.publicLinkPreviews";
const bytes = (n: number) => n < 1024 ? n + " B" : (n / 1048576).toFixed(2) + " MiB";

function linkCards(doc: Document) {
  const style = doc.createElement("link");
  style.rel = "stylesheet";
  style.href = "/hub-link.css";
  doc.head.append(style);
  const card = doc.createElement("aside");
  card.className = "hub-link";
  card.setAttribute("role","dialog");
  card.setAttribute("aria-label","Link details");
  let current: Element | null = null;
  let hideTimer = 0, loadTimer = 0, active = "", suppress = false;
  function hide() {
    if (active) return;
    clearTimeout(loadTimer);
    clearTimeout(hideTimer);
    card.remove();
    current = null;
  }
  function leave() {
    clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => {
      if (!card.matches(":hover,:focus-within") && !current?.matches(":hover,:focus")) hide();
    }, 240);
  }
  function show(event: Event) {
    if (suppress || active || !event.isTrusted) return;
    const target = event.target as Element;
    if (card.contains(target)) { clearTimeout(hideTimer); return; }
    const a = target.closest?.("a[href]");
    const url = a && webUrl(a.getAttribute("href") || "");
    if (!a || !url || current === a) return;
    hide();
    current = a;
    card.replaceChildren();
    card.style.colorScheme = doc.documentElement.matches(".dark,[data-theme=dark]") ? "dark" : "light";
    const line = (tag:string,value:string) => {
      const el = doc.createElement(tag);
      el.textContent = value;
      card.append(el);
      return el;
    };
    const position = () => {
      const rect = a.getBoundingClientRect();
      const view = doc.documentElement;
      card.style.left = Math.max(5,Math.min(rect.left,view.clientWidth-card.offsetWidth-6))+"px";
      card.style.top = Math.max(5,rect.bottom+card.offsetHeight+6<view.clientHeight ? rect.bottom+4 : rect.top-card.offsetHeight-4)+"px";
    };
    line("strong",new URL(url).hostname);
    line("small",url);
    const meta = line("div","");
    const status = line("div","");
    status.setAttribute("role","status");
    function button(label:string, action:()=>unknown) {
      const el = line("button",label);
      el.onclick = e => { if(e.isTrusted) void action(); };
      return el;
    }
    button("Copy link",async () => {
      try { await navigator.clipboard.writeText(url); status.textContent="Copied"; }
      catch { status.textContent="Copy failed"; }
    });
    button("Open in browser",()=>invoke("open_web",{url}).catch(()=>{status.textContent="Could not open link";}));
    const lookup = async () => {
      try {
        const data = previews.get(url) ?? await invoke<Preview>("link_preview",{url});
        if (previews.size >= 64) previews.clear();
        previews.set(url,data);
        if (current !== a || !card.contains(meta)) return;
        meta.textContent = data.file ? [data.name,data.mime,data.size != null && bytes(data.size)].filter(Boolean).join(" · ")
          : [data.title,data.description].filter(Boolean).join(" — ");
        if (data.file) {
          const save = button("Save as…",async () => {
            if (active) { await invoke("cancel_download",{id:active}); return; }
            active = crypto.randomUUID();
            const progress = new Channel<number>();
            progress.onmessage = n => { status.textContent = bytes(n)+" downloaded"; };
            status.textContent="Preparing download…";
            save.textContent="Cancel";
            try { await invoke("save_download",{url,id:active,progress}); status.textContent="Saved"; }
            catch (e) {status.textContent=String(e);}
            finally { active=""; save.textContent="Save as…"; }
          });
        }
        position();
      } catch { meta.textContent="Preview unavailable"; position(); }
    };
    const toggle = button("",()=>{
      const enabled = localStorage.getItem(preference)!=="on";
      localStorage.setItem(preference,enabled?"on":"off");
      clearTimeout(loadTimer);
      if (enabled) void lookup();
      else { previews.clear(); hide(); }
      toggle.textContent="Disable previews";
    });
    const auto=localStorage.getItem(preference)==="on";
    toggle.textContent=auto?"Disable previews":"Enable web previews";
    doc.body.append(card);
    position();
    if (auto) loadTimer=window.setTimeout(lookup,350);
  }
  function key(e:KeyboardEvent) {
    if (!current) return;
    if (e.key==="Tab" && e.shiftKey && e.target===card.querySelector("button")) {
      e.preventDefault();
      (current as HTMLElement).focus({preventScroll:true});
      return;
    }
    if (e.key==="Escape") {
      suppress=true;
      (current as HTMLElement).focus({preventScroll:true});
      hide();
      suppress=false;
    } else if (e.key==="Tab" && !e.shiftKey && e.target===current) {
      e.preventDefault();
      card.querySelector("button")?.focus();
    }
  }
  function outside(e:Event) {
    if (!card.contains(e.target as Node) && !current?.contains(e.target as Node)) hide();
  }
  doc.addEventListener("pointerdown",outside,true);
  doc.addEventListener("pointerover",show,true);
  doc.addEventListener("focusin",show,true);
  doc.addEventListener("focusout",leave,true);
  doc.addEventListener("pointerout",leave,true);
  doc.addEventListener("keydown",key,true);
  return ()=>{
    hide(); style.remove();
    doc.removeEventListener("pointerdown",outside,true);
    doc.removeEventListener("pointerover",show,true);
    doc.removeEventListener("focusin",show,true);
    doc.removeEventListener("focusout",leave,true);
    doc.removeEventListener("pointerout",leave,true);
    doc.removeEventListener("keydown",key,true);
  };
}
