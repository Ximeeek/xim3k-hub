import { Channel, invoke } from "@tauri-apps/api/core";

export function webUrl(value: string) {
  if (!/^https?:\/\/[^/\\]/i.test(value) || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function desktopLinks(doc: Document) {
  const dispose = linkCards(doc);
  const follow = (event: MouseEvent) => {
    const anchor = (event.target as Element)?.closest?.("a[href]");
    if (!anchor) return;
    const raw = anchor.getAttribute("href") ?? "";
    if (
      doc !== document &&
      event.isTrusted &&
      event.button === 0 &&
      (raw.startsWith("#xim-file=") ||
        (!/^(?:#|[a-z]+:|\/\/)/i.test(raw) &&
          /\.(png|jpe?g|gif|webp|pdf|zip|docx|pptx|xlsx|csv|txt|html?)$/i.test(raw)))
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void artifact(doc, raw);
      return;
    }
    if (/^(?:#|\/(?![\\/])|\.\/)/.test(raw)) return;
    if (anchor.hasAttribute("download") && raw.startsWith("blob:")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const url = webUrl(raw);
    if (event.isTrusted && url && event.button <= 1) {
      void invoke("open_web", { url }).catch(() =>
        window.alert("Could not open the link. Check your default browser."),
      );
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
type Preview = {
  kind: string;
  title: string;
  description: string;
  file: boolean;
  name: string;
  mime: string;
  size?: number;
};
const previews = new Map<string, Preview>();
const failures = new Map<string, { until: number; message: string }>();
const dismiss = new Set<() => void>();
const closeCards = () => dismiss.forEach((fn) => fn());
const preference = "xim3k.publicLinkPreviews";
const bytes = (n: number) => (n < 1024 ? n + " B" : (n / 1048576).toFixed(2) + " MiB");

function linkCards(doc: Document) {
  const style = doc.createElement("link");
  style.rel = "stylesheet";
  style.href = "/hub-link.css";
  doc.head.append(style);
  const card = doc.createElement("aside");
  card.className = "hub-link";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "Link details");
  let current: Element | null = null;
  let hideTimer = 0,
    loadTimer = 0,
    enterTimer = 0,
    suppress = false,
    menu = false;
  let revision = 0;
  function hide() {
    revision++;
    menu = false;
    clearTimeout(enterTimer);
    clearTimeout(loadTimer);
    clearTimeout(hideTimer);
    card.remove();
    current = null;
  }
  function leave(e: Event) {
    if (
      e.type === "pointerout" &&
      (e as PointerEvent).relatedTarget &&
      card.contains((e as PointerEvent).relatedTarget as Node)
    )
      return;
    if (menu && e.type === "pointerout") return;
    if (e.type === "focusout") {
      const next = (e as FocusEvent).relatedTarget as Node;
      if (card.contains(next) || current?.contains(next)) return;
    }
    clearTimeout(hideTimer);
    hideTimer = window.setTimeout(hide, 100);
  }
  function show(event: Event) {
    if (suppress || !event.isTrusted) return;
    if (event.type === "pointerover" && (event as PointerEvent).buttons) return;
    const context = event.type === "contextmenu";
    if (context) closeCards();
    if (menu) return;
    const target = event.target as Element;
    if (card.contains(target)) {
      clearTimeout(hideTimer);
      return;
    }
    const a = target.closest?.("a[href]");
    const url = a && webUrl(a.getAttribute("href") || "");
    if (!a || !url) return;
    if (context) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    if (event.type === "focusin" && !a.matches(":focus-visible")) return;
    if (current === a) {
      clearTimeout(hideTimer);
      if (event.type === "focusin" && !card.isConnected) {
        clearTimeout(enterTimer);
        render(a, url);
      }
      return;
    }
    hide();
    current = a;
    menu = context;
    if (event.type === "pointerover") enterTimer = window.setTimeout(() => render(a, url), 160);
    else render(a, url, context ? (event as MouseEvent) : undefined);
  }
  function render(a: Element, url: string, point?: MouseEvent) {
    if (!a.isConnected || a !== current) return hide();
    card.replaceChildren();
    card.style.colorScheme = doc.documentElement.matches(".dark,[data-theme=dark]") ? "dark" : "light";
    const line = (tag: string, value: string) => {
      const el = doc.createElement(tag);
      el.textContent = value;
      card.append(el);
      return el;
    };
    const position = () => {
      const rect = a.getBoundingClientRect();
      const view = doc.documentElement;
      card.style.left =
        Math.max(5, Math.min(point?.clientX || rect.left, view.clientWidth - card.offsetWidth - 6)) + "px";
      card.style.top =
        Math.max(
          5,
          point?.clientY
            ? Math.min(point.clientY, view.clientHeight - card.offsetHeight - 6)
            : rect.bottom + card.offsetHeight + 6 < view.clientHeight
              ? rect.bottom + 4
              : rect.top - card.offsetHeight - 4,
        ) + "px";
    };
    line("strong", new URL(url).hostname);
    line("small", url);
    const meta = line("div", "");
    const status = line("div", "");
    status.setAttribute("role", "status");
    function button(label: string, action: () => unknown) {
      const el = line("button", label);
      el.onclick = (e) => {
        if (e.isTrusted) void action();
      };
      return el;
    }
    button("Copy link", async () => {
      try {
        await navigator.clipboard.writeText(url);
        status.textContent = "Copied";
      } catch {
        status.textContent = "Copy failed";
      }
    });
    button("Open in browser", () =>
      invoke("open_web", { url }).catch(() => {
        status.textContent = "Could not open link";
      }),
    );
    const save = button("Save as…", () => {
      hide();
      download(url);
    });
    const likely =
      /\.(exe|msi|zip|7z|tar|gz|rar|pdf|csv|txt|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|mp[34]|mov|wav|webm|bin)$/i.test(
        new URL(url).pathname,
      );
    save.hidden = !likely && !menu;
    if (likely) meta.textContent = "Possible file · verified before saving";
    const lookup = async () => {
      const token = ++revision;
      try {
        const failure = failures.get(url);
        if (failure && failure.until > Date.now()) throw failure.message;
        const data = previews.get(url) ?? (await invoke<Preview>("link_preview", { url }));
        if (token !== revision) return;
        if (previews.size >= 64) previews.clear();
        previews.set(url, data);
        save.hidden = !data.file && (data.kind === "page" || (!menu && !likely));
        meta.textContent = data.file
          ? [data.name, data.mime, data.size != null && bytes(data.size)].filter(Boolean).join(" · ")
          : [data.title, data.description].filter(Boolean).join(" — ") ||
            (data.kind === "page" ? "No public metadata" : "Unsupported content");
        if (data.kind === "page" && !data.file) {
          meta.textContent += " · Metadata only. Isolated page capture unavailable.";
        }
      } catch (error) {
        if (token !== revision) return;
        if (failures.size >= 64) failures.clear();
        if ((failures.get(url)?.until ?? 0) <= Date.now())
          failures.set(url, { message: String(error), until: Date.now() + 30000 });
        meta.textContent = String(error);
      }
      position();
    };
    const toggle = button("", () => {
      const enabled = localStorage.getItem(preference) !== "on";
      localStorage.setItem(preference, enabled ? "on" : "off");
      toggle.textContent = enabled ? "Disable previews" : "Enable web previews";
      clearTimeout(loadTimer);
      if (enabled) void lookup();
      else {
        revision++;
        previews.clear();
        meta.textContent = "";
        save.hidden = !menu && !likely;
        position();
      }
    });
    toggle.title = "Public previews contact the linked site";
    const auto = localStorage.getItem(preference) === "on";
    toggle.textContent = auto ? "Disable previews" : "Enable web previews";
    doc.body.append(card);
    position();
    if (menu) card.querySelector("button")?.focus({ preventScroll: true });
    if (auto) loadTimer = window.setTimeout(lookup, 180);
  }
  function key(e: KeyboardEvent) {
    if (!current) return;
    if (e.key === "Tab" && e.shiftKey && e.target === card.querySelector("button")) {
      e.preventDefault();
      (current as HTMLElement).focus({ preventScroll: true });
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      suppress = true;
      (current as HTMLElement).focus({ preventScroll: true });
      hide();
      suppress = false;
    } else if (e.key === "Tab" && !e.shiftKey && e.target === current && card.isConnected) {
      e.preventDefault();
      card.querySelector("button")?.focus();
    }
  }
  function outside(e: Event) {
    if ((e as MouseEvent).button === 2) return closeCards();
    if (!card.contains(e.target as Node) && !current?.contains(e.target as Node)) hide();
  }
  dismiss.add(hide);
  const scroll = (e: Event) => {
    if (!card.contains(e.target as Node)) hide();
  };
  const storage = (e: StorageEvent) => {
    if (e.key === preference) {
      previews.clear();
      closeCards();
    }
  };
  window.addEventListener("storage", storage);
  doc.defaultView?.addEventListener("popstate", hide);
  doc.defaultView?.addEventListener("blur", hide);
  const routes = (doc.defaultView as (Window & { navigation?: EventTarget }) | null)?.navigation;
  routes?.addEventListener("navigate", hide);
  doc.addEventListener("scroll", scroll, true);
  doc.addEventListener("contextmenu", show, true);
  doc.addEventListener("pointerdown", outside, true);
  doc.addEventListener("pointerover", show, true);
  doc.addEventListener("focusin", show, true);
  doc.addEventListener("focusout", leave, true);
  doc.addEventListener("pointerout", leave, true);
  doc.addEventListener("keydown", key, true);
  return () => {
    dismiss.delete(hide);
    window.removeEventListener("storage", storage);
    doc.defaultView?.removeEventListener("popstate", hide);
    doc.defaultView?.removeEventListener("blur", hide);
    routes?.removeEventListener("navigate", hide);
    doc.removeEventListener("scroll", scroll, true);
    doc.removeEventListener("contextmenu", show, true);
    hide();
    style.remove();
    doc.removeEventListener("pointerdown", outside, true);
    doc.removeEventListener("pointerover", show, true);
    doc.removeEventListener("focusin", show, true);
    doc.removeEventListener("focusout", leave, true);
    doc.removeEventListener("pointerout", leave, true);
    doc.removeEventListener("keydown", key, true);
  };
}

async function download(url: string) {
  const id = crypto.randomUUID();
  let stack = document.querySelector(".hub-downloads");
  if (!stack) {
    stack = document.createElement("section");
    stack.className = "hub-downloads";
    document.body.append(stack);
  }
  const row = document.createElement("aside");
  row.className = "hub-link";
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  const cancel = document.createElement("button");
  cancel.textContent = "Cancel";
  cancel.onclick = () => void invoke("cancel_download", { id });
  row.append(status, cancel);
  stack.append(row);
  const progress = new Channel<number>();
  progress.onmessage = (n) => {
    status.textContent = bytes(n) + " downloaded";
  };
  status.textContent = "Checking file from " + new URL(url).hostname;
  try {
    await invoke("save_download", { url, id, progress });
    status.textContent = "Saved";
  } catch (error) {
    status.textContent = String(error);
  } finally {
    cancel.textContent = "Dismiss";
    cancel.onclick = () => row.remove();
    window.setTimeout(() => row.remove(), 8000);
  }
}

async function artifact(doc: Document, raw: string) {
  const dialog = doc.createElement("dialog");
  dialog.className = "hub-link hub-artifact";
  const label = doc.createElement("strong");
  label.textContent = "Checking project file…";
  const close = doc.createElement("button");
  close.textContent = "Close";
  close.onclick = () => dialog.close();
  dialog.append(label, close);
  doc.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
  try {
    const reference = raw.startsWith("#xim-file=") ? decodeURIComponent(raw.slice(10)) : raw;
    const session = doc.location.pathname.match(/\/c\/([^/]+)/)?.[1];
    const args = { session, reference };
    const data = await invoke<{ name: string; size: number; preview?: string; excerpt?: string }>(
      "agent_artifact",
      { ...args, save: false },
    );
    label.textContent = data.name + " · " + bytes(data.size);
    if (data.excerpt) {
      const text = doc.createElement("pre");
      text.textContent = data.excerpt;
      dialog.prepend(text);
    }
    if (data.preview) {
      const img = doc.createElement("img");
      img.alt = data.name;
      img.src = data.preview;
      img.onclick = () => img.classList.toggle("actual");
      dialog.prepend(img);
    }
    const save = doc.createElement("button");
    save.textContent = "Save as…";
    save.onclick = async (e) => {
      if (!e.isTrusted) return;
      try {
        await invoke("agent_artifact", { ...args, save: true });
        label.textContent = "Saved " + data.name;
      } catch (error) {
        label.textContent = String(error);
      }
    };
    dialog.insertBefore(save, close);
  } catch (error) {
    label.textContent = "Artifact unavailable · " + String(error);
  }
}
