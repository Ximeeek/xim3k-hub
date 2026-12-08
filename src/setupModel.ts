import type { SetupProfile, SetupSpec } from "./model";

export function applySetupProfile(env: Record<string, string>, profile: SetupProfile) {
  const next = { ...env, ...profile.values };
  for (const key of profile.clear || []) delete next[key];
  return next;
}

export function selectedSetupProfile(spec: SetupSpec, env: Record<string, string>) {
  if (!Object.keys(env).length) return spec.profiles[0]?.id || "custom";
  return spec.profiles.find((profile) =>
    Object.entries(profile.values).every(([key, value]) => env[key] === value) &&
    (profile.clear || []).every((key) => !env[key])
  )?.id || "custom";
}

export function setupError(spec: SetupSpec, profileId: string, env: Record<string, string>) {
  const profile = spec.profiles.find((item) => item.id === profileId);
  if (!profile) return "";
  const key = (profile.required || []).find((key) => !env[key]?.trim());
  return key ? `${spec.fields.find((field) => field.key === key)?.label || key} is required for ${profile.label}.` : "";
}
