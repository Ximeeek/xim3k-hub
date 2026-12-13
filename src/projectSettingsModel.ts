import type { ProjectSettings, VaultNote } from "./agentModel";

export interface VaultFolder {
  path: string;
  name: string;
  folders: VaultFolder[];
  notes: VaultNote[];
}

export function buildVaultTree(notes: readonly VaultNote[]): VaultFolder {
  const root: VaultFolder = { path: "", name: "", folders: [], notes: [] };
  const folders = new Map([["", root]]);
  for (const note of notes) {
    const parts = note.path.split("/");
    parts.pop();
    let parent = root;
    for (const name of parts) {
      const path = parent.path + name + "/";
      let folder = folders.get(path);
      if (!folder) {
        folder = { path, name, folders: [], notes: [] };
        folders.set(path, folder);
        parent.folders.push(folder);
      }
      parent = folder;
    }
    parent.notes.push(note);
  }
  for (const folder of folders.values()) {
    folder.folders.sort((a, b) => a.name.localeCompare(b.name));
    folder.notes.sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path));
  }
  return root;
}

const covers = (entry: string, path: string) => entry === path || (entry.endsWith("/") && path.startsWith(entry));

function folderPrefixes(path: string) {
  const prefixes: string[] = [];
  for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
    if (slash < path.length - 1) prefixes.push(path.slice(0, slash + 1));
  }
  return prefixes;
}

export function coveringEntry(selected: ReadonlySet<string>, path: string) {
  return selected.has(path) ? path : folderPrefixes(path).find((folder) => selected.has(folder));
}

export function serializeSelected(selected: readonly string[]): string[] {
  const unique = new Set(selected);
  return [...unique].filter((path) => path && !folderPrefixes(path).some((folder) => unique.has(folder))).sort();
}

export function selectionStates(root: VaultFolder, selected: ReadonlySet<string>) {
  const states = new Map<string, boolean | "mixed">();
  const visit = (folder: VaultFolder, inherited: boolean): boolean | "mixed" => {
    const checked = inherited || selected.has(folder.path);
    const children = [
      ...folder.folders.map((child) => visit(child, checked)),
      ...folder.notes.map((note) => {
        const picked = checked || selected.has(note.path);
        states.set(note.path, picked);
        return picked;
      }),
    ];
    const state = checked || (children.length > 0 && children.every((child) => child === true))
      ? true : children.some(Boolean) ? "mixed" : false;
    states.set(folder.path, state);
    return state;
  };
  visit(root, false);
  return states;
}

export const selectAll = (folder: VaultFolder) => [
  ...folder.folders.map(({ path }) => path),
  ...folder.notes.map(({ path }) => path),
];

export function toggleSelection(root: VaultFolder, selected: readonly string[], target: string, checked: boolean) {
  if (checked) return serializeSelected([...selected, target]);

  const kept = selected.filter((entry) => !covers(entry, target) && !covers(target, entry));
  const inherited = folderPrefixes(target).find((path) => selected.includes(path));
  if (inherited) {
    const visit = (folder: VaultFolder) => {
      for (const child of folder.folders) {
        if (child.path === target) continue;
        if (covers(child.path, target)) visit(child);
        else if (covers(inherited, child.path)) kept.push(child.path);
      }
      for (const { path } of folder.notes) {
        if (path !== target && covers(inherited, path)) kept.push(path);
      }
    };
    visit(root);
  }
  return serializeSelected(kept);
}

export function settingsDirty(saved: ProjectSettings, draft: ProjectSettings) {
  const left = saved.orchestrator;
  const right = draft.orchestrator;
  if (left.prompt !== right.prompt || left.providerId !== right.providerId ||
      left.model !== right.model || left.effort !== right.effort ||
      saved.vaults.length !== draft.vaults.length) return true;
  if (saved.vaults === draft.vaults) return false;
  return saved.vaults.some((vault, index) => {
    const next = draft.vaults[index];
    return vault !== next && (vault.path !== next.path || vault.label !== next.label ||
      JSON.stringify(serializeSelected(vault.selected)) !== JSON.stringify(serializeSelected(next.selected)));
  });
}

export function mergeSkillSuggestions(
  selected: readonly string[], suggested: readonly string[], excluded: ReadonlySet<string>,
) {
  const existing = new Set(selected);
  const added = [...new Set(suggested)].filter((path) =>
    coveringEntry(existing, path) === undefined && coveringEntry(excluded, path) === undefined);
  return { selected: [...selected, ...added], added };
}
