import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const overlay = here("./librechat-overlay/");
const models = ["agentMeterModel.ts", "agentModel.ts", "agentUsageModel.ts", "projectSettingsModel.ts"];
const tabs = [
  ["Providers", "KeyRound", "accounts login install sub-agent"],
  ["Usage", "ChartNoAxesColumn", "limits tokens cost quota"],
];
const key = (tab) => "com_xim3k_" + tab.toLowerCase();
const labels = Object.fromEntries([
  ...tabs.map(([tab]) => [key(tab), tab]),
  ["com_xim3k_agent", "Agent"],
  ["com_xim3k_project_settings", "Project settings"],
  ["com_xim3k_checkpoints", "Checkpoints"],
  ["com_xim3k_project_activity", "Project activity"],
  ["com_xim3k_back", "Back to hub"],
]);

export function replaceOnce(source, before, after, file) {
  const offset = source.indexOf(before);
  if (offset === -1 || source.indexOf(before, offset + before.length) !== -1) {
    throw new Error(`LibreChat overlay could not patch ${file}: expected exactly one match for ${JSON.stringify(before)}.`);
  }
  return source.slice(0, offset) + after + source.slice(offset + before.length);
}

export async function overlayHash() {
  const files = [
    here("./build-librechat.mjs"), fileURLToPath(import.meta.url),
    ...(await readdir(overlay)).sort().map((name) => join(overlay, name)),
    ...models.map((name) => here("../src/" + name)),
  ];
  const hash = createHash("sha256");
  for (const file of files) {
    const bytes = await readFile(file);
    hash.update(String(bytes.length) + ":").update(bytes);
  }
  return hash.digest("hex");
}

export async function applyOverlay(source) {
  const client = join(source, "client", "src");
  const nav = join(client, "components", "Nav");
  const destination = join(nav, "SettingsTabs", "Xim3k");
  await mkdir(destination, { recursive: true });
  await cp(overlay, destination, { recursive: true });
  for (const name of models) await cp(here("../src/" + name), join(destination, name));

  const patch = async (file, replacements, root = nav) => {
    const path = join(root, file);
    let content = (await readFile(path, "utf8")).replace(/\r\n/g, "\n");
    for (const [before, after] of replacements) content = replaceOnce(content, before, after, file);
    await writeFile(path, content);
  };
  const chat = join(client, "components", "Chat");
  await patch("App.jsx", [
    ["import { useEffect } from 'react';", "import { useEffect } from 'react';\nimport { QueryKeys } from 'librechat-data-provider';"],
    ["    initializeFontSize();\n  }, []);", `    initializeFontSize();
  }, []);
  useEffect(() => {
    const refreshModels = (event) => {
      if (event.source !== window.parent || event.origin !== location.origin || event.data?.type !== 'xim3k-models-ready') return;
      const { history } = event.data;
      if (history) {
        const { conversationId, previousModel, model } = history;
        const conversationKey = [QueryKeys.conversation, conversationId];
        const messagesKey = [QueryKeys.messages, conversationId];
        const conversation = queryClient.getQueryData(conversationKey);
        if (conversation?.model === previousModel) {
          queryClient.setQueryData(conversationKey, { ...conversation, model });
        }
        const messages = queryClient.getQueryData(messagesKey);
        if (Array.isArray(messages)) {
          queryClient.setQueryData(messagesKey, messages.map((message) =>
            message.model === previousModel ? { ...message, model } : message));
        }
      }
      void queryClient.invalidateQueries([QueryKeys.models]);
      void queryClient.invalidateQueries([QueryKeys.endpoints]);
    };
    window.addEventListener('message', refreshModels);
    return () => window.removeEventListener('message', refreshModels);
  }, [queryClient]);`],
  ], client);
  await patch("SplitText.tsx", [
    ["  const [inView, setInView]", `  const root = document.documentElement;
  const [reduced, setReduced] = useState(root.dataset.motion === 'reduced');
  useEffect(() => {
    const observer = new MutationObserver(() => setReduced(root.dataset.motion === 'reduced'));
    observer.observe(root, { attributes: true, attributeFilter: ['data-motion'] });
    return () => observer.disconnect();
  }, [root]);
  useEffect(() => {
    if (reduced) onLetterAnimationComplete?.();
  }, [reduced, onLetterAnimationComplete]);
  const [inView, setInView]`],
    ["      from: animationFrom,\n      to: inView", "      from: reduced ? animationTo : animationFrom,\n      immediate: reduced,\n      to: reduced ? animationTo : inView"],
    ["      delay: i * delay,", "      delay: reduced ? 0 : i * delay,"],
    ["[inView, text, delay, animationFrom, animationTo, easing, onLetterAnimationComplete]", "[inView, text, delay, animationFrom, animationTo, easing, reduced, onLetterAnimationComplete]"],
  ], join(source, "packages", "client", "src", "components"));
  await patch("Settings/Dialog.tsx", [
    ["'flex-1 overflow-y-auto'", "'min-h-0 flex-1 overflow-y-auto overscroll-contain'"],
    ["className=\"border-border-inset flex items-center", "className=\"border-border-inset flex shrink-0 items-center"],
  ]);
  await patch("Input/Composer/Thinking.tsx", [
    ["<ThinkingControl\n      index={index}\n      setting={reasoning.setting}",
     "<ThinkingControl\n      index={index}\n      setting={{ ...reasoning.setting, options: reasoning.setting.options?.filter((level) => String(level).toLowerCase() !== 'none') }}"],
  ], chat);
  await patch("Settings/types.ts", [
    ["import { MessageSquare, Info, Brain }", `import { MessageSquare, Info, Brain, ${tabs.map(([, icon]) => icon).join(", ")} }`],
    ["export type SettingsTab =", "export const AGENT_TABS = [" + tabs.map(([tab]) => `'${tab.toLowerCase()}'`).join(", ") + "] as const;\nexport type SettingsTab =\n  | (typeof AGENT_TABS)[number]"],
    ["export type SectionId =", "export type SectionId =\n  | (typeof AGENT_TABS)[number]"],
    ["    show: (ctx) => ctx.aboutEnabled,\n  },\n];", "    show: (ctx) => ctx.aboutEnabled,\n  },\n" + tabs.map(([tab, icon]) =>
      `  { id: '${tab.toLowerCase()}', labelKey: '${key(tab)}', icon: createElement(${icon}, { className: 'icon-sm', 'aria-hidden': true }), sections: [{ id: '${tab.toLowerCase()}', labelKey: '${key(tab)}' }] },`).join("\n") + "\n];"],
  ]);
  await patch("Settings/registry.tsx", [
    ["export const registry: SettingEntry[] = [",
      tabs.map(([tab]) => `import ${tab} from '../SettingsTabs/Xim3k/${tab}';`).join("\n") +
      "\n\nexport const registry: SettingEntry[] = [\n" + tabs.map(([tab, , words]) =>
        `  { id: 'xim3k-${tab.toLowerCase()}', tab: '${tab.toLowerCase()}', section: '${tab.toLowerCase()}', labelKey: '${key(tab)}', keywords: ${JSON.stringify(words.split(" "))}, Component: ${tab} },`).join("\n")],
  ]);
  await patch("Settings/Sidebar.tsx", [
    ["import * as Tabs", "import { Fragment } from 'react';\nimport * as Tabs"],
    ["import { TABS }", "import { AGENT_TABS, TABS }"],
    ["          {tabs.map((tab) => (\n            <Tabs.Trigger",
      `          {tabs.map((tab) => (
            <Fragment key={tab.id}>
              {tab.id === AGENT_TABS[0] && (
                <div className="text-text-secondary mt-2 px-3 text-xs font-medium tracking-wide uppercase">
                  {localize('com_xim3k_agent')}
                </div>
              )}
            <Tabs.Trigger`],
    ["              key={tab.id}\n", ""],
    ["            </Tabs.Trigger>\n", "            </Tabs.Trigger>\n            </Fragment>\n"],
  ]);
  await patch("Menus/Endpoints/CustomMenu.tsx", [
    ["  popoverClassName?: string;", "  popoverClassName?: string;\n  dropdown?: boolean;"],
    ["    popoverClassName,\n", "    popoverClassName,\n    dropdown = false,\n"],
    ["    placement: inlineSide(direction, parent ? 'end' : 'start'),",
      "    placement: dropdown ? (direction === 'rtl' ? 'bottom-end' : 'bottom-start') : inlineSide(direction, parent ? 'end' : 'start'),"],
    ["        overlap\n", "        overlap={!dropdown}\n"],
  ], chat);
  await patch("Header.tsx", [
    ["import { useParams }", "import SessionSlot from '../Nav/SettingsTabs/Xim3k/SessionSlot';\nimport '../Nav/SettingsTabs/Xim3k/UsageMeter';\nimport useProjectMenu from '../Nav/SettingsTabs/Xim3k/ProjectMenu';\nimport { projectMenuScope } from '../Nav/SettingsTabs/Xim3k/projectMenuScope';\nimport { useLocation, useParams }"],
    ["  const { user } = useAuthContext();", `  const { search } = useLocation();
  const projectMenu = useProjectMenu(projectMenuScope(
    isNewChat ? undefined : routeConversationId,
    new URLSearchParams(search).get('projectId'),
    conversation,
  ));

  const { user } = useAuthContext();`],
    ["          <Session\n", "          <SessionSlot key={sessionConversationId}><Session\n"],
    ["            files={!readOnly}\n          />\n", "            files={!readOnly}\n          /></SessionSlot>\n"],
    ["            startupConfig={startupConfig}", "            projectItems={projectMenu.items}\n            startupConfig={startupConfig}"],
    ["            isSharedButtonEnabled={startupConfig", "            projectItems={projectMenu.items}\n            isSharedButtonEnabled={startupConfig"],
    ["        {/* Avoid mounting a second action tree", `        {projectMenu.button}
        {/* Avoid mounting a second action tree`],
    ["      {handoff?.dialog}", "      {handoff?.dialog}\n      {projectMenu.dialog}"],
  ], chat);
  // The usage meter renders next to the assistant's name; the chat package reaches the client
  // component through this global, which UsageMeter.tsx sets when it loads.
  await patch("MessageRow.tsx", [
    ["import type { ReactNode, ReactElement } from 'react';", "import type { ReactNode, ReactElement, ComponentType } from 'react';"],
    ["  timestamp,\n  align,\n}: Pick<MessageRowProps, 'icon' | 'label' | 'hoverLabel' | 'headerPrefix' | 'timestamp'> & {\n  align: 'start' | 'end';\n}) {",
      "  timestamp,\n  align,\n  meterMessageId,\n}: Pick<MessageRowProps, 'icon' | 'label' | 'hoverLabel' | 'headerPrefix' | 'timestamp'> & {\n  align: 'start' | 'end';\n  meterMessageId?: string;\n}) {\n  const AuthorMeter = (globalThis as { __xim3kAuthorMeter?: ComponentType<{ messageId: string }> }).__xim3kAuthorMeter;"],
    ["      <HeaderLabel label={label} hoverLabel={hoverLabel} />\n      {align === 'start' && (", "      <HeaderLabel label={label} hoverLabel={hoverLabel} />\n      {align === 'start' && meterMessageId != null && AuthorMeter != null && <AuthorMeter messageId={meterMessageId} />}\n      {align === 'start' && ("],
    ["              align: isCreatedByUser ? 'end' : 'start',\n", "              align: isCreatedByUser ? 'end' : 'start',\n              meterMessageId: isCreatedByUser ? undefined : message?.messageId,\n"],
  ], join(source, "packages", "chat", "src", "components", "messages"));
  await patch("ExportAndShareMenu.tsx", [
    ["  handoffItem,\n", "  handoffItem,\n  projectItems = [],\n"],
    ["  handoffItem?: MenuItemProps;", "  handoffItem?: MenuItemProps;\n  projectItems?: MenuItemProps[];"],
    ["  if (!show && !handoffItem) {", `  const menuItems = show ? [...items] : [];
  if (handoffItem) menuItems.push(handoffItem);
  if (projectItems.length) {
    if (menuItems.length) menuItems.push({ separate: true });
    menuItems.push(...projectItems);
  }

  if (!menuItems.length) {`],
    ["items={handoffItem ? [...(show ? items : []), handoffItem] : items}", "items={menuItems}"],
  ], chat);
  await patch("Menus/HeaderMenu.tsx", [
    ["  handoffItem,\n", "  handoffItem,\n  projectItems = [],\n"],
    ["  handoffItem?: t.MenuItemProps;", "  handoffItem?: t.MenuItemProps;\n  projectItems?: t.MenuItemProps[];"],
    ["  if (items.length === 0) {", "  if (projectItems.length) pushGroup(...projectItems);\n\n  if (items.length === 0) {"],
  ], chat);
  await writeFile(join(nav, "AccountSettings.tsx"),
    "export { default } from './SettingsTabs/Xim3k/WorkspaceActions';\n");
  const sidebar = join(client, "components", "UnifiedSidebar");
  await patch("Sidebar.tsx", [
    ["import ExpandedPanel", "import WorkspaceActions from '../Nav/SettingsTabs/Xim3k/WorkspaceActions';\nimport ExpandedPanel"],
    ["            <SidePanelNav links={links} />", `            <div className="flex h-full min-h-0 flex-col">
              <div className="min-h-0 flex-1"><SidePanelNav links={links} /></div>
              {expanded && <WorkspaceActions />}
            </div>`],
  ], sidebar);
  await patch("ExpandedPanel.tsx", [
    ["          <AccountSettings collapsed={!showLabels} />", "          {(!expanded || workspace) && <AccountSettings collapsed={!showLabels} />}"],
  ], sidebar);
  // Remove both the tab and searchable entries for hosted user profiles.
  for (const [file, start, end] of [
    ["types.ts", "  {\n    id: SettingsTabValues.ACCOUNT,", "  {\n    id: SettingsTabValues.ABOUT,"],
    ["registry.tsx", "  // Account ", "  // About\n"],
  ]) {
    const path = join(nav, "Settings", file);
    const text = await readFile(path, "utf8");
    const from = text.indexOf(start);
    const to = text.indexOf(end, from);
    if (from < 0 || to < 0) throw new Error("Missing account boundaries in " + file);
    await writeFile(path, text.slice(0, from) + text.slice(to));
  }
  await patch("ChatView.tsx", [
    ["function ChatViewScreen({", "import { useLayoutEffect as useWorkspaceTransition } from 'react';\nfunction ChatViewScreen({"],
    ["  const { messages, isLoading } = useChatSessionMessages(conversationId, index);",
      `  const { messages, isLoading } = useChatSessionMessages(conversationId, index);
  useWorkspaceTransition(() => {
    if (routePending || isLoading || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const pane = document.querySelector('[data-chat-pane="' + index + '"]');
    const transition = pane?.animate([
      { opacity: 0.55, transform: 'translate3d(0, 6px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 245, easing: 'cubic-bezier(.16,1,.3,1)' });
    return () => transition?.cancel();
  }, [conversationId, index, routePending, isLoading]);`],
  ], chat);
  // The pinned npm lock uses Rolldown 1.1, which removed tsdown's experimental CSS loader.
  // The SPA already imports style.css, so let its Vite pipeline resolve these same styles.
  await patch("tsdown.config.mjs", [
    ["  css: { inject: false },", "  loader: { '.css': 'empty' },"],
  ], join(source, "packages", "client"));
  const en = join(client, "locales", "en", "translation.json");
  const translations = JSON.parse(await readFile(en, "utf8"));
  for (const key of Object.keys(labels)) {
    if (Object.hasOwn(translations, key)) throw new Error(`LibreChat translation already exists: ${key}`);
  }
  await writeFile(en, JSON.stringify({ ...translations, ...labels }, null, 2) + "\n");
}


export async function writeClientStyles(source) {
  const sheets = [
    "components/AnimatedTabs.css", "components/ChoiceCards.css", "components/AnimatePopover.css",
    "components/Dropdown.css", "components/Field.css", "components/InputNumber.css",
    "components/Tooltip.css", "svgs/Spinner.css", "theme/highContrast.css",
    "theme/preflight.css", "theme/parts.css", "theme/prose.css", "theme/syntax.css",
  ];
  const client = join(source, "packages", "client");
  await Promise.all(sheets.map((sheet) => readFile(join(client, "src", sheet))));
  await writeFile(join(client, "dist", "style.css"), sheets.map((sheet) => `@import '../src/${sheet}';`).join("\n") + "\n");
}
