import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { ChartNoAxesColumn, Info, KeyRound, Palette, RotateCcw, Search, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { DEFAULT_APPEARANCE } from "./appearance";
import type { Appearance } from "./appearance";
import { AppearanceSettings } from "./AppearanceSettings";
import { closeOnBackdrop, useModal } from "./AgentDialog";
import { APP_VERSION } from "./version";

export type SettingsSectionId = "appearance" | "providers" | "about";
type NavId = SettingsSectionId | "usage";

/** Section pages plus "usage", which opens the Usage window instead of a page. Keywords feed the search field. */
const NAV: { heading?: string; items: { id: NavId; label: string; keywords: string; Icon: LucideIcon }[] }[] = [
  { items: [{ id: "appearance", label: "Appearance", keywords: "theme light dark animations look", Icon: Palette }] },
  { heading: "Agents", items: [
    { id: "providers", label: "Providers", keywords: "accounts claude chatgpt codex gemini login sub-agent", Icon: KeyRound },
    { id: "usage", label: "Usage", keywords: "limits tokens cost quota", Icon: ChartNoAxesColumn }] },
  { items: [{ id: "about", label: "About", keywords: "version", Icon: Info }] },
];
const SECTION_IDS = new Set<string>(["appearance", "providers", "about"] satisfies SettingsSectionId[]);

export const isSettingsSection = (value: string): value is SettingsSectionId => SECTION_IDS.has(value);

const SECTION_KEY = "xim3k-hub:agent-settings-section";
function loadSection(): SettingsSectionId {
  try { const saved = localStorage.getItem(SECTION_KEY) ?? ""; return isSettingsSection(saved) ? saved : "appearance"; } catch { return "appearance"; }
}

function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section className="agent-set-section" aria-label={title}>
      <div className="agent-set-section-head"><h2>{title}</h2>{description && <p>{description}</p>}</div>
      <div className="agent-set-card">{children}</div>
    </section>
  );
}

function Row({ title, description, control, children }: { title: string; description?: string; control?: ReactNode; children?: ReactNode }) {
  return (
    <div className="agent-set-row">
      <div className="agent-set-row-main">
        <div className="agent-set-row-text"><h3>{title}</h3>{description && <p>{description}</p>}</div>
        {control && <div className="agent-set-control">{control}</div>}
      </div>
      {children}
    </div>
  );
}

function AboutSection() {
  return (
    <Section title="About">
      <Row title="Version" description="xim3k hub" control={<span className="agent-set-status">{APP_VERSION}</span>} />
      <Row title="LibreChat interface" description="Includes code from LibreChat under the MIT license." />
    </Section>
  );
}

const isDefault = (a: Appearance) => a.theme === DEFAULT_APPEARANCE.theme && a.motion === DEFAULT_APPEARANCE.motion;

/** Settings window of the Agent app, a modal dialog. The providers panel is passed in so it stays next to its dialog in Agent.tsx. */
export function SettingsDialog({ appearance, onAppearance, providers, onOpenUsage, onClose }: {
  appearance: Appearance; onAppearance: (patch: Partial<Appearance>) => void;
  providers: ReactNode; onOpenUsage: () => void; onClose: () => void;
}) {
  const modal = useModal(onClose);
  const search = useRef<HTMLInputElement>(null);
  const [section, setSection] = useState(loadSection);
  const [query, setQuery] = useState("");
  const pick = (id: NavId) => {
    if (id === "usage") { onOpenUsage(); return; }
    setSection(id);
    try { localStorage.setItem(SECTION_KEY, id); } catch { /* the section is just not remembered */ }
  };
  const needle = query.trim().toLowerCase();
  const groups = NAV.map((g) => ({ ...g, items: g.items.filter((i) => !needle || `${i.label} ${i.keywords}`.toLowerCase().includes(needle)) })).filter((g) => g.items.length);
  return (
    <dialog {...modal} className="ag-dialog agent-settings" aria-label="Settings" onClick={closeOnBackdrop(onClose)}
      onKeyDown={(e) => { if (e.key === "/" && !(e.target instanceof HTMLInputElement)) { e.preventDefault(); search.current?.focus(); } }}>
      {/* Header above the vertical settings navigation, adapted from LibreChat Nav/Settings/Dialog.tsx. */}
      <header className="ag-dialog-head">
        <h2>Settings</h2>
        <div className="ag-dialog-actions">
          {section === "appearance" && !isDefault(appearance) && (
            <button type="button" className="ag-dialog-btn" onClick={() => onAppearance(DEFAULT_APPEARANCE)}><RotateCcw size={13} aria-hidden="true" />Restore device defaults</button>)}
          <button type="button" className="icon-btn" aria-label="Close settings" title="Close (Esc)" onClick={onClose}><X size={20} aria-hidden="true" /></button>
        </div>
      </header>
      <aside className="set-nav">
        <label className="set-search"><Search size={16} aria-hidden="true" />
          <input ref={search} type="search" aria-label="Search settings" placeholder="Search" value={query} autoComplete="off" onChange={(e) => setQuery(e.target.value)} />
          <kbd aria-hidden="true">/</kbd>
        </label>
        <nav className="set-nav-list" aria-label="Settings sections">
          {groups.length === 0 && <p className="set-empty">No settings match "{query.trim()}".</p>}
          {groups.map((g) => (
            <div className="set-group" key={g.heading ?? g.items[0].id}>
              {g.heading && <h3>{g.heading}</h3>}
              {g.items.map(({ id, label, Icon }) => (
                <button key={id} type="button" className="set-item" title={label} aria-label={label} aria-current={id === section ? "page" : undefined} onClick={() => pick(id)}>
                  <Icon size={16} aria-hidden="true" /><span>{label}</span>
                </button>))}
            </div>))}
        </nav>
      </aside>
      <div className="ag-dialog-main">
        <div className="ag-dialog-scroll">
          <div className="agent-set-page" key={section}>
            {section === "appearance" ? <AppearanceSettings appearance={appearance} onAppearance={onAppearance} />
              : section === "providers" ? providers
              : <AboutSection />}
          </div>
        </div>
      </div>
    </dialog>
  );
}
