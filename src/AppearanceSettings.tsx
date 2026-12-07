import { Moon, Sun } from "lucide-react";
import type { Appearance, MotionPreference } from "./appearance";
import { Select } from "./Select";

const motionOptions: { value: MotionPreference; label: string }[] = [
  { value: "full", label: "Full motion" },
  { value: "system", label: "Follow system" },
  { value: "reduced", label: "Reduced motion" },
];

export interface AppearanceProps {
  appearance: Appearance;
  onAppearance: (patch: Partial<Appearance>) => void;
}

export function AppearanceSettings({ appearance, onAppearance }: AppearanceProps) {
  return (
    <section className="settings-panel appearance-panel" aria-label="Appearance">
      <div className="settings-section-icon"><Moon size={20} /></div>
      <h2>Your workspace. Your atmosphere.</h2>
      <p>Choose the palette and movement that feel right for you.</p>
      <div className="setting-row">
        <div><h3>Theme</h3><p>Your choice is remembered on this device.</p></div>
        <div className="appearance-options" role="group" aria-label="Color theme">
          <button type="button" aria-pressed={appearance.theme === "light"}
            onClick={() => onAppearance({ theme: "light" })}><Sun size={14} />Light</button>
          <button type="button" aria-pressed={appearance.theme === "dark"}
            onClick={() => onAppearance({ theme: "dark" })}><Moon size={14} />Black</button>
        </div>
      </div>
      <div className="setting-row">
        <div><label htmlFor="motion-preference">Animations</label>
          <p>Full motion keeps spinners and section transitions moving.<br />
            Reduced motion keeps operation status visible without movement.</p></div>
        <Select id="motion-preference" label="Animations" value={appearance.motion}
          options={motionOptions} onChange={(motion) => onAppearance({ motion })} />
      </div>
    </section>
  );
}
