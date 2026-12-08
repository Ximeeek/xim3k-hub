import type { McpView } from "./model";

export const BUG_TITLE_LIMIT = 120;
export const BUG_DESCRIPTION_LIMIT = 1600;
export interface BugTarget { value: string; label: string; repository: string }

/** URLs come from the compiled catalog, never a text field or diagnostics. */
export function bugTargets(catalog: readonly Pick<McpView, "id" | "name" | "repository">[]): BugTarget[] {
  const targets: BugTarget[] = [{ value: "hub", label: "xim3k hub", repository: "https://github.com/Ximeeek/xim3k-hub" }];
  for (const server of catalog) {
    if (!/^https:\/\/github\.com\/Ximeeek\/[A-Za-z0-9_.-]+$/.test(server.repository)
      || targets.some((target) => target.value === `mcp:${server.id}`)) continue;
    targets.push({ value: `mcp:${server.id}`, label: `${server.name} MCP`, repository: server.repository });
  }
  return targets;
}

export function bugReportUrl(target: BugTarget, title: string, description: string): string {
  if (!/^https:\/\/github\.com\/Ximeeek\/[A-Za-z0-9_.-]+$/.test(target.repository))
    throw new Error("Choose a project from the hub catalog.");
  const trimmedTitle = title.trim();
  const trimmedDescription = description.trim();
  if (!trimmedTitle || !trimmedDescription) throw new Error("Add a title and describe what happened.");
  if (title.length > BUG_TITLE_LIMIT || description.length > BUG_DESCRIPTION_LIMIT)
    throw new Error("Shorten the draft before opening GitHub.");
  const url = new URL(`${target.repository}/issues/new`);
  url.searchParams.set("title", trimmedTitle);
  url.searchParams.set("body", `## What happened\n\n${trimmedDescription}\n\n## Expected behavior\n\n\n## Steps to reproduce\n\n`);
  return url.toString();
}
