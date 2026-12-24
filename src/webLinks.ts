import { invoke } from "@tauri-apps/api/core";

export function webUrl(value: string) {
  if (!/^https?:\/\/[^/\\]/i.test(value) || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function desktopLinks(doc: Document) {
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
    doc.removeEventListener("click", follow, true);
    doc.removeEventListener("auxclick", follow, true);
  };
}
