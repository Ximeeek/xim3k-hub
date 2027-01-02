import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const overlay = here("./librechat-overlay/");
const models = ["HubControls.tsx", "hub-controls.css", "checkbox.css", "agentMeterModel.ts", "agentModel.ts", "agentUsageModel.ts", "projectSettingsModel.ts"];
const tabs = [
  ["Privacy", "Shield", "web previews privacy local name profile"],
  ["Providers", "KeyRound", "accounts login install sub-agent"],
  ["Usage", "ChartNoAxesColumn", "limits tokens cost quota budgets task manager"],
];
const key = (tab) => "com_xim3k_" + tab.toLowerCase();
const labels = Object.fromEntries([
  ...tabs.map(([tab]) => [key(tab), tab==='Usage'?'Usage & Budgets':tab]),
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
  const style = join(client, "style.css");
  await writeFile(style, (await readFile(style, "utf8")) + "\n" + await readFile(here("../src/checkbox.css"), "utf8"));
  await cp(overlay, destination, { recursive: true });
  for (const name of models) await cp(here("../src/" + name), join(destination, name));

  const patch = async (file, replacements, root = nav) => {
    const path = join(root, file);
    let content = (await readFile(path, "utf8")).replace(/\r\n/g, "\n");
    for (const [before, after] of replacements) content = replaceOnce(content, before, after, file);
    await writeFile(path, content);
  };
  const markdown = join(source,"packages","chat","src","components","markdown");
  await patch("url.ts", [
    ["  return stripSandboxScheme", String.raw`  if (/^(?:file:|[a-z]:(?:[\\/]|%5c))/i.test(url)) return '#xim-file=' + encodeURIComponent(url);
  return stripSandboxScheme`],
  ], markdown);
  await patch("elements.tsx", [
    ["if (!attachment?.filepath) {\n      return <span>{children}</span>;", "if (!attachment?.filepath) {\n      return <span>{children} (sandbox file unavailable)</span>;"],
  ], markdown);
  await patch("components/Messages/Content/CodeBlock.tsx", [
    ["import RunCode from '~/components/Messages/Content/RunCode';",
      "import RunCode from '~/components/Nav/SettingsTabs/Xim3k/DesktopRun';"],
    ["output={allowExecution ? <CodeOutput blockIndex={props.blockIndex} /> : null}", "output={null}"],
    ["import CodeOutput from '~/components/Messages/Content/CodeOutput';", ""],
  ], client);
  // Keep the real encrypted draft field mounted even before a provider exists.
  await patch("hooks/Input/useAttachItems.tsx", [
    ["      const items: AttachEntry[] = [];", `      const items: AttachEntry[] = [];
      if (prefix === 'local') return [
        {id:'local:reference',label:'Attach from PC',primary:true,icon:<FileImageIcon className="icon-md"/>,onSelect:()=>window.dispatchEvent(new Event('hub-pick-files'))},
        {id:'local:folder',label:'Reference folder',icon:<FileImageIcon className="icon-md"/>,onSelect:()=>window.dispatchEvent(new Event('hub-pick-folder'))},
      ];`],
    ["      inputRef.current.click();", "      window.dispatchEvent(new Event('hub-pick-files'));"],
    ["localize('com_files_upload_local_machine')", "'Attach from PC · local path'"],
  ], client);
  await patch("components/Chat/Input/ChatForm.tsx", [
    ["    duringRun: routed || steers,", "    duringRun: false, // Hub owns live input, queue and interruption."],
    ["  const consumeComposer = useCallback", `  const [hasLocal, setHasLocal] = useState(false);
  useEffect(() => {
    if (index !== 0) return;
    const sync = () => setHasLocal(!!document.querySelector('[data-hub-reference]'));
    const consume = (e:Event) => {
      if (methods.getValues('text') === (e as CustomEvent).detail && !files.size) {
        methods.setValue('text','',{shouldDirty:true,shouldValidate:true});
        methods.reset({text:''});
        clearAllDrafts(getPendingDraftId(index));
      }
    };
    sync();
    window.addEventListener('hub-references',sync);
    window.addEventListener('hub-consumed',consume);
    return () => {
      window.removeEventListener('hub-references',sync);
      window.removeEventListener('hub-consumed',consume);
    };
  },[methods,index,conversationId,files.size]);
  const consumeComposer = useCallback`],
    ["composerReserved ? 0 : files.size;", "composerReserved ? 0 : files.size + Number(hasLocal);"],
    ["      queue={\n        <Queue", "      queue={<>{index === 0 && <div data-hub-tray='' data-upload-count={files.size} />}<Queue"],
    ["          onStartNewChat={startQueuedInNewChat}\n        />", "          onStartNewChat={startQueuedInNewChat}\n        /></>"],
    ["        if (!isPreparingFromUrl && submitComposerText(data)", `        if (isSubmitting || document.querySelector('[data-hub-running]')) return;
        if (hasLocal && !data.text?.trim()) data.text='Use the attached local path references.';
        if (!isPreparingFromUrl && submitComposerText(data)`],
    ["        <Suspense fallback={null}>\n          <CodeApprovalMenu", `        {index === 0 && <span data-hub-permissions={conversation?.endpoint ?? ''} />}
        <Suspense fallback={null}>
          <CodeApprovalMenu`],
    ["  const submitComposerText = useCallback(", "  const quota = useQuota(conversation?.endpoint,conversation?.model,true);\n  const submitComposerText = useCallback("],
    ["      hints={\n        <DraftHints", "      hints={<>\n        <QuotaStrip quota={quota} />\n        <DraftHints"],
    ["          idleActions={idleActions}\n        />", "          idleActions={idleActions}\n        /></>"],
    ["ChatForm.displayName = 'ChatForm';", "ChatForm.displayName = 'ChatForm';\nimport {useQuota,QuotaStrip} from '../../Nav/SettingsTabs/Xim3k/Quota';"],
    ["  ComposerFieldPlaceholder,\n", ""],
    ["      {endpoint ? (\n        <DraftField", "      <DraftField"],
    ["      ) : (\n        <ComposerFieldPlaceholder />\n      )}", ""],
    ["      playground || !target.ready || routePending", "      !!quota.reason || !endpoint || playground || !target.ready || routePending"],
    ["    [answerMode, steering, submitMessage, methods, index, target.ready,", "    [quota.reason, endpoint, answerMode, steering, submitMessage, methods, index, target.ready,"],
  ], client);
  await patch("hooks/Files/usePastedTextEdit.ts", [
    ["      const stored = fileList?.find", `      if (file.filepath?.startsWith('/api/files/download/')) {
        try {
          const response = await fetch(new URL(file.filepath, location.origin));
          if (response.ok) return new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(await response.arrayBuffer());
        } catch { /* The editor also supports a draft with an inline text copy. */ }
      }
      const stored = fileList?.find`],
  ], client);
  await patch("hooks/Files/useFileHandling.ts", [
    ["    callbacks.body = formData;", "    if (pastedText != null) formData.set('provenance', 'paste');\n    callbacks.body = formData;"],
    ["      setError('com_error_files_process');\n    };",
      "      setError('Could not decode ' + extendedFile.file?.name + '. Re-export it as PNG, JPEG, GIF or WebP and try again.');\n    };"],
    ["          setError('com_error_files_process');",
      "          setError('Cannot read ' + originalFile.name + '. Check access and file format, then reattach it.');"],
  ], client);
  const chat = join(client, "components", "Chat");
  await patch("Input/TokenUsage/index.tsx", [
    ["export default TokenUsage;", "export {default} from '../../../Nav/SettingsTabs/Xim3k/ContextGauge';"],
  ], chat);
  await patch("App.jsx", [
    ["import { useEffect } from 'react';", "import { useEffect } from 'react';\nimport { QueryKeys } from 'librechat-data-provider';"],
    ["    initializeFontSize();\n  }, []);", `    initializeFontSize();
  }, []);
  useEffect(() => {
    const refreshModels = (event) => {
      if(event.source===window.parent && event.origin===location.origin && event.data?.type==='hub-transcript'){
        void queryClient.invalidateQueries([QueryKeys.messages,event.data.id]);
        return;
      }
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
      void queryClient.invalidateQueries([QueryKeys.startupConfig]);
      void queryClient.invalidateQueries([QueryKeys.models]);
      void queryClient.invalidateQueries([QueryKeys.endpoints]);
    };
    const refreshTitles = () => {
      for (const key of [QueryKeys.conversation, QueryKeys.allConversations, QueryKeys.projectConversations]) {
        void queryClient.invalidateQueries([key]);
      }
    };
    window.addEventListener('xim3k-title-updated', refreshTitles);
    window.addEventListener('message', refreshModels);
    return () => {
      window.removeEventListener('xim3k-title-updated', refreshTitles);
      window.removeEventListener('message', refreshModels);
    };
  }, [queryClient]);`],
  ], client);
  const split = join(source, "packages", "client", "src", "components");
  await patch("SplitText.tsx", [
    ["useMemo, useRef", "useMemo, useLayoutEffect, useRef"],
    ["import { useSprings, animated, SpringConfig }", "import type { SpringConfig }"],
    ["  easing = (t: number) => t,\n", ""],
    ["  const animatedCount = useRef(0);", "  const announced = useRef(false);"],
    [`  const [springs] = useSprings(
    letterCount,
    (i) => ({
      from: animationFrom,
      to: inView
        ? async (next) => {
            await next(animationTo);
            animatedCount.current += 1;
            if (animatedCount.current === letterCount && onLetterAnimationComplete) {
              onLetterAnimationComplete();
            }
          }
        : animationFrom,
      delay: i * delay,
      config: { easing },
    }),
    [inView, text, delay, animationFrom, animationTo, easing, onLetterAnimationComplete],
  );`, `  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !inView || !letterCount) return;
    const finish = () => {
      if (announced.current) return;
      announced.current = true;
      onLetterAnimationComplete?.();
    };
    const root = document.documentElement;
    const reduced = () => root.dataset.motion === 'reduced';
    if (reduced()) { finish(); return; }
    const letters = element.querySelectorAll<HTMLElement>('.xim-greeting-letter');
    const stagger = Math.min(delay, 130 / letterCount);
    const animations = Array.from(letters, (letter, index) => letter.animate(
      [animationFrom, animationTo],
      { duration: 230, delay: index * stagger, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'backwards' },
    ));
    const change = () => {
      if (!reduced()) return;
      for (const animation of animations) animation.cancel();
      finish();
    };
    const observer = new MutationObserver(change);
    observer.observe(root, { attributes: true, attributeFilter: ['data-motion'] });
    void animations.at(-1)?.finished.then(finish, () => {});
    return () => {
      observer.disconnect();
      for (const animation of animations) animation.cancel();
    };
  }, [inView, text, letterCount, delay]);`],
    ["        dir=\"auto\"\n        /* Balanced", "        dir=\"auto\"\n        data-greeting-ready={inView}\n        /* Balanced"],
    ["<animated.span", "<span"],
    ["                    style={springs[index]}\n                    className=\"inline-block transform transition-opacity will-change-transform\"", "                    className=\"xim-greeting-letter inline-block\""],
    ["</animated.span>", "</span>"],
  ], split);
  await patch("Landing.tsx", [
    ["const scheduledGreeting = useGreeting(user?.name);", "const localProfile = useProfile();\n  const scheduledGreeting = useGreeting(localProfile ?? '');"],
    ["<Description", "{localProfile === null && <Profile welcome />}\n        <Description"],
    ["translate3d(0,50px,0)", "translate3d(0,10px,0)"],
    ["import { BirthdayIcon", "import {Profile,useProfile} from '../Nav/SettingsTabs/Xim3k/Privacy';\nimport { BirthdayIcon"],
    [".split-parent .will-change-transform", ".split-parent .xim-greeting-letter"],
    ["pb-16 transition-all duration-200", "pb-16"],
  ], chat);
  // The Hub list already includes standalone sessions. "unassigned" is not a project ID.
  const section = join(client, "components", "UnifiedSidebar", "ConversationsSection.tsx");
  const history = (await readFile(section, "utf8")).replace(/\r\n/g, "\n");
  const filterStart = history.indexOf("  /** Only a loaded, empty project list");
  const filterEnd = history.indexOf("  const {\n    data,", filterStart);
  if (filterStart < 0 || filterEnd <= filterStart) throw new Error("Unrecognized Chats filter");
  await patch("../UnifiedSidebar/ConversationsSection.tsx", [
    [history.slice(filterStart, filterEnd), ""],
    ["  showProjectChatsAtom,\n", ""],
    ["  const showProjectChats = useAtomValue(showProjectChatsAtom);\n", ""],
    ["      projectId: scopeToUnassigned ? 'unassigned' : undefined,", "      projectId: undefined,"],
    ["accountHasProjects={scopeToUnassigned && hasProjects}", "accountHasProjects={false}"],
  ]);
  await patch("../Conversations/ChatFilterMenu.tsx", [
    ["import { useAtom, useAtomValue,", "import { useAtomValue,"],
    ["  Folder,\n", ""],
    ["  showProjectChatsAtom,\n", ""],
    [", useProjectsAccess }", " }"],
    ["  const { canUse: canUseProjects } = useProjectsAccess();\n", ""],
    ["  const [showProjectChats, setShowProjectChats] = useAtom(showProjectChatsAtom);\n", ""],
    [`        {/* The archive and search already list every chat, project or not. */}
        {status === 'active' && canUseProjects && (
          <>
            <Ariakit.MenuSeparator className="border-border-medium my-1 h-px" />
            <Toggle
              label={localize('com_ui_show_project_chats')}
              icon={<Folder className="size-4" />}
              checked={showProjectChats}
              onSelect={() => setShowProjectChats(!showProjectChats)}
            />
          </>
        )}
`, ""],
  ]);
  await patch("../Conversations/Convo.tsx", [
    ["!workspace && projectBadgeProjectId && 'ps-2'", "!workspace && projectBadgeProjectId && 'max-w-[42%] ps-2'"],
    ["      {!workspace && leading}", ""],
    ["      {workspace && leading}", "      {leading}"],
  ]);
  await patch("../Conversations/ProjectBadge.tsx", [
    ["me-1 flex shrink-0 items-center", "me-1 flex min-w-0 max-w-full items-center gap-1 text-xs"],
    ['<span id={labelId} className="sr-only">', '<span className="truncate" aria-hidden="true">{name}</span><span id={labelId} className="sr-only">'],
  ]);
  const actionsImport = "import SectionActions, { sectionSpace } from '~/components/Nav/SettingsTabs/Xim3k/SectionActions';\n";
  await patch("../Conversations/Conversations.tsx", [
    ["const ChatsHeader: FC", actionsImport + "const ChatsHeader: FC"],
    ["      ref={chatsRegionRef}", "      onContextMenu={sectionSpace} ref={chatsRegionRef}"],
    ["      <button\n        onClick={onToggle}", `      <SectionActions title={localize('com_ui_chats')} />
      <button aria-label="Toggle chats"
        onClick={onToggle}`],
    ["        <span className=\"truncate select-none\">{localize('com_ui_chats')}</span>", ""],
    ["'group min-w-0 flex-1'", "'group shrink-0'"],
  ]);
  await patch("../Conversations/ProjectsSection.tsx", [
    ["const ProjectsSection = (", actionsImport + "const ProjectsSection = ("],
    ['<div className="group/section flex flex-col px-3 pt-3 text-sm">','<div onContextMenu={sectionSpace} className="group/section flex flex-col px-3 pt-3 text-sm">'],
    ["        <button\n          ref={sectionToggleRef}", `        <SectionActions title={localize('com_ui_projects')} create={()=>setIsCreateOpen(true)} />
        <button aria-label="Toggle projects"
          ref={sectionToggleRef}`],
    ["          <span className=\"truncate select-none\">{localize('com_ui_projects')}</span>", ""],
    ["'group min-w-0 flex-1'", "'group shrink-0'"],
    ["          onPointerEnter={(event) => {", `          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setReached(true);
            setIsMenuOpen(true);
          }}
          onPointerEnter={(event) => {`],
  ]);
  await patch("../Projects/ProjectRow.tsx", [
    ["    <div\n      className={cn(", `    <div
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(true);
      }}
      className={cn(`],
    ["onOpenChange={setMenuOpen}", "controlledOpen={menuOpen} onOpenChange={setMenuOpen}"],
  ]);
  await patch("../Projects/ProjectDeleteDialog.tsx", [
    ["{localize('com_ui_delete_project_confirm', { name: project.name })}",
      "Delete “{project.name}” and all its chats and attachments from this workspace? The project folder on disk will be kept. This cannot be undone."],
  ]);
  await patch("../Projects/ProjectActions.tsx", [
    ["  reveal = false,", "  controlledOpen,\n  reveal = false,"],
    ["  reveal?: boolean;", "  controlledOpen?: boolean;\n  reveal?: boolean;"],
    ["const [open, setOpenState] = useState(false);", "const [internalOpen, setOpenState] = useState(false);\n  const open = controlledOpen ?? internalOpen;"],
  ]);
  await patch("Settings/Dialog.tsx", [
    ["'flex-1 overflow-y-auto'", "'min-h-0 flex-1 overflow-y-auto overscroll-contain'"],
    ["className=\"border-border-inset flex items-center", "className=\"border-border-inset flex shrink-0 items-center"],
    ["transition-opacity duration-200", "transition-opacity duration-150"],
    [`                          <Content
                            activeTab={effectiveTab}
                            query={query}
                            ctx={ctx}
                            initialSection={activeTab === initialTab ? initialSection : undefined}
                            scrollKey={scrollKey}
                          />`, `                          <div key={effectiveTab} className="xim-settings-tab">
                            <Content
                              activeTab={effectiveTab}
                              query={query}
                              ctx={ctx}
                              initialSection={activeTab === initialTab ? initialSection : undefined}
                              scrollKey={scrollKey}
                            />
                          </div>`],
  ]);
  await patch("style.css", [
    ["transition-duration: 280ms;\n  transition-timing-function: cubic-bezier(0.34, 1.36, 0.64, 1);", "transition-duration: 160ms;\n  transition-timing-function: cubic-bezier(.2,.8,.2,1);"],
  ], join(source, "packages", "chat", "src"));
  await patch("Input/Composer/Thinking.tsx", [
    ["<ThinkingControl\n      index={index}\n      setting={reasoning.setting}",
     "<ThinkingControl\n      index={index}\n      setting={{ ...reasoning.setting, options: reasoning.setting.options?.filter((level) => String(level).toLowerCase() !== 'none') }}"],
  ], chat);
  const dialog = join(nav,"Settings","Dialog.tsx");
  await writeFile(dialog,(await readFile(dialog,"utf8")).replaceAll("motion-safe:scale-95","scale-95").replaceAll("motion-reduce:transition-none",""));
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
  // These panels call endpoints the local bridge explicitly marks unsupported.
  const placeholders = [
    ["SpeechToTextSwitch", "com_nav_speech_to_text"],
    ["ImportConversations", "com_ui_settings_label_import", "Import"],
    ["SharedLinks", "com_ui_settings_label_shared_links", "Manage"],
    ["ArchiveAllChats", "com_ui_settings_label_archive_all_chats", "Archive"],
    ["RevokeKeys", "com_ui_settings_label_revoke_keys", "Revoke"],
    ["ForkSettings", "com_ui_fork_default"],
    ["DuringRunAction", "com_nav_during_run_action"],
    ["ClearChats", "com_ui_settings_label_clear_chats", "Delete"],
  ];
  await patch("Settings/registry.tsx", [
    ["export const registry: SettingEntry[]", "import unavailable from '../SettingsTabs/Xim3k/Unavailable';\n\nexport const registry: SettingEntry[]"],
    ...placeholders.map(([component, ...props]) => [
      `Component: ${component},`, `Component: unavailable(${props.map(value => JSON.stringify(value)).join(", ")}),`,
    ]),
  ]);
  const registry = join(nav, "Settings", "registry.tsx");
  const registryText = await readFile(registry, "utf8");
  const speechControls = registryText.indexOf("  {\n    id: 'engineSTT',");
  const synthesisControls = registryText.indexOf("  // Speech · Text-to-speech");
  if (speechControls < 0 || synthesisControls <= speechControls) throw new Error("Missing speech settings boundaries.");
  const desktopRegistry = registryText.slice(0, speechControls) + registryText.slice(synthesisControls);
  await writeFile(registry, replaceOnce(desktopRegistry, `    Component: toggleControl({
      stateAtom: store.defaultTemporaryChat,
      localizationKey: 'com_nav_default_temporary_chat',
      switchId: 'defaultTemporaryChat',
      hoverCardText: 'com_nav_info_default_temporary_chat',
    }),`, `    Component: unavailable('com_nav_default_temporary_chat'),`, registry));
  // Browser synthesis uses Windows voices. The embedded WebView's recognition service does not connect.
  await patch("utils/speech.ts", [
    ["  if (w.SpeechRecognition", "  if (window.parent !== window || (w.SpeechRecognition"],
    ["w.webkitSpeechRecognition == null) {", "w.webkitSpeechRecognition == null)) {"],
  ], client);
  // The landing composer can mount after autosave starts, or replace its textarea after model loading.
  await patch("hooks/Input/useAutoSave.ts", [
    [`    const eventListener = (e: Event) => {
      const target = e.target as HTMLTextAreaElement;
      const value = target.value;`, `    const eventListener = (e: Event) => {
      const target = textAreaRef?.current;
      if (!target || e.target !== target) return;
      const value = target.value;`],
    [`    const textArea = textAreaRef?.current;
    if (textArea) {
      textArea.addEventListener('input', eventListener);
    }

    return () => {
      if (textArea) {
        textArea.removeEventListener('input', eventListener);
      }`, `    document.addEventListener('input', eventListener);

    return () => {
      document.removeEventListener('input', eventListener);`],
  ], client);
  // The Hub recreates the frame when reopening Agents in the same window.
  await patch("utils/drafts.ts", [
    ["(navigationType === 'reload' || navigationType === 'back_forward')",
      "(window.parent !== window || navigationType === 'reload' || navigationType === 'back_forward')"],
  ], client);
  await patch("../Chat/Menus/Endpoints/ModelSelectorContext.tsx", [
    ["      /** A host that needs a model", "      if (quotaDenied(endpointsConfig, endpoint.value)) return;\n      /** A host that needs a model"],
    ["    [onSelectEndpoint, onSelectModel],", "    [endpointsConfig, onSelectEndpoint, onSelectModel],"],
    ["    (endpoint: Endpoint, model: string) => {\n      if (onSelectModel)", "    (endpoint: Endpoint, model: string) => {\n      if (quotaDenied(endpointsConfig, endpoint.value, model)) return;\n      if (onSelectModel)"],
    ["    [agentsMap, announcePolite, getModelDisplayName,", "    [endpointsConfig, agentsMap, announcePolite, getModelDisplayName,"],
    ["import type { Endpoint, SelectedValues }", "import {quotaDenied} from '../../../Nav/SettingsTabs/Xim3k/Quota';\nimport type { Endpoint, SelectedValues }"],
  ]);
  await patch("../Chat/Menus/Endpoints/ModelSelector.tsx", [
    ["renderEndpoints(mappedEndpoints ?? [])", "renderEndpoints(mappedEndpoints ?? [], endpointsConfig)"],
  ]);
  for (const model of [false,true]) {
    const anchor = model ? "  return (\n    <OverflowTooltip" : "  if (endpoint.hasModels) {\n    const placeholder";
    const hook = model ? "  const avatarUrl =" : "  const isEndpointSelected =";
    await patch("../Chat/Menus/Endpoints/components/" + (model ? "EndpointModelItem" : "EndpointItem") + ".tsx", [
      ["import type { Endpoint }", "import {useQuota} from '../../../../Nav/SettingsTabs/Xim3k/Quota';\nimport type { Endpoint }"],
      ...(model ? [] : [
        ['<span dir="auto" className="min-w-0 truncate">', '<span dir="auto" title={endpoint.label} className="min-w-0 truncate">'],
        ["renderEndpoints(mappedEndpoints: Endpoint[])", "renderEndpoints(mappedEndpoints: Endpoint[], config: unknown)"],
        ["return mappedEndpoints.map((endpoint, index) => (", `const groups = config as Record<string,{ximGroup?:string}> | undefined;
  let previous: string | undefined;
  return mappedEndpoints.filter(shouldRenderEndpointOption).flatMap((endpoint, index) => {
    const group = groups?.[endpoint.value]?.ximGroup;
    const heading = group && group !== previous;
    previous = group;
    const row = (`],
        ["    />\n  ));\n}", `    />
    );
    return heading ? [
      <div role="presentation" key={'heading-' + endpoint.value}
        className={'pointer-events-none w-full px-2 pb-1 text-xs font-semibold text-text-secondary ' +
          (index ? 'mt-1 border-t border-border-light pt-2' : 'pt-1')}>{group}</div>,
      row,
    ] : [row];
  });
}`],
      ]),
      [hook, "  const quota = useQuota(endpoint.value" + (model ? ",modelId" : "") + ");\n" + hook],
      [anchor, `  if (quota.reason) return <button type="button" aria-disabled="true" aria-description={quota.reason}
      title={quota.reason} className="xim-exhausted flex w-full items-center justify-between gap-2 rounded-lg px-2 py-2 text-start text-sm"
      onClick={e=>{e.preventDefault();e.stopPropagation()}}>
      {${model ? 'modelName' : 'renderIconLabel()'}} <small className="shrink-0 text-red-500">● Exhausted</small>
    </button>;
` + anchor],
    ]);
  }
  await patch("Settings/registry.tsx", [
    ["import DuringRunAction from", "import {LiveSetting} from '../SettingsTabs/Xim3k/Quota';\nimport DuringRunAction from"],
    ["  {\n    id: 'duringRunDefaultAction',", "  {id:'live-quota',tab:CHAT,section:'sending',labelKey:'com_nav_during_run_action',keywords:['quota','limits'],Component:LiveSetting},\n  {\n    id: 'duringRunDefaultAction',"],
  ]);
  await patch("SettingsTabs/About/About.tsx", [
    ["  const buildInfo = startupConfig?.buildInfo;", `  const buildInfo = startupConfig?.buildInfo;
  const [updates,setUpdates] = useState('');
  useEffect(()=>{
    const receive = (e:MessageEvent) => {
      if (e.source === parent && e.origin === location.origin && e.data?.type === 'xim3k-update-state') {
        setUpdates(e.data.phase === 'idle' ? 'Not checked' : [e.data.phase,e.data.version].filter(Boolean).join(' · '));
      }
    };
    window.addEventListener('message',receive);
    parent.postMessage({type:'xim3k-update-status'},location.origin);
    return ()=>window.removeEventListener('message',receive);
  },[]);`],
    ["LibreChat version:", "xim3k Hub version:"],
    ["const UNKNOWN_PLACEHOLDER = '—';", "const UNKNOWN_PLACEHOLDER = 'Unavailable';"],
    ["Branch: ", "Tag or branch: "],
    ["label={localize('com_nav_about_branch')}", "label='Tag or branch'"],
    ["    `User agent:", "    'Build: ' + buildInfo?.channel + ' · ' + buildInfo?.platform,\n    'LibreChat revision: ' + buildInfo?.libreChat,\n    `User agent:"],
    ["      <dl className=", `      <h2 className="mb-2 text-lg font-semibold">About xim3k Hub</h2>
      <p>Version {version} · {buildInfo?.channel} · {buildInfo?.commitShort}</p>
      <div className="my-3 flex items-center gap-3">
        <button type="button" className="rounded-lg border px-3 py-2" onClick={()=>parent.postMessage({type:'xim3k-check-update'},location.origin)}>Check for updates</button>
        <span role="status">{updates}</span>
      </div>
      <div className="my-4 flex flex-wrap gap-4">
        <a href="https://github.com/Ximeeek/xim3k-hub/releases" target="_blank" rel="noreferrer">Release notes</a>
        <a href="https://github.com/Ximeeek/xim3k-hub" target="_blank" rel="noreferrer">Source</a>
        <a href="https://github.com/Ximeeek/xim3k-hub/issues" target="_blank" rel="noreferrer">Support</a>
        <a href="https://github.com/danny-avila/LibreChat/blob/5ced58ed657d322aa3809b69e16ab506de921392/LICENSE" target="_blank" rel="noreferrer">LibreChat license</a>
      </div>
      <details><summary>Technical details</summary>
      <dl className=`],
    ["      </dl>", `        <Row label="Platform" value={buildInfo?.platform ?? UNKNOWN_PLACEHOLDER}/>
        <Row label="LibreChat" value={buildInfo?.libreChat?.slice(0,12) ?? UNKNOWN_PLACEHOLDER}/>
      </dl></details>`],
    ["const version: string = Constants.VERSION;", "const version = document.documentElement.dataset.hubVersion ?? Constants.VERSION;"],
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
    ["import { useParams }", "import SessionSlot from '../Nav/SettingsTabs/Xim3k/SessionSlot';\nimport TurnRetry from '../Nav/SettingsTabs/Xim3k/TurnRetry';\nimport '../Nav/SettingsTabs/Xim3k/UsageMeter';\nimport useProjectMenu from '../Nav/SettingsTabs/Xim3k/ProjectMenu';\nimport { projectMenuScope } from '../Nav/SettingsTabs/Xim3k/projectMenuScope';\nimport { useLocation, useParams }"],
    ["  const { user } = useAuthContext();", `  const { search } = useLocation();
  const projectMenu = useProjectMenu(projectMenuScope(
    isNewChat ? undefined : routeConversationId,
    new URLSearchParams(search).get('projectId'),
    conversation,
  ));

  const { user } = useAuthContext();`],
    ["        {!readOnly && <ModelSelector startupConfig={startupConfig} />}", "        {!readOnly && <ModelSelector startupConfig={startupConfig} />}\n        {!readOnly && sessionConversationId && <TurnRetry key={sessionConversationId} id={sessionConversationId} />}"],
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
  await patch("hooks/Endpoint/useEndpoints.ts", [
    ["import { ProviderIcon }", "import { Terminal as Connector } from 'lucide-react';\nimport { ProviderIcon }"],
    ["  if (imageURL != null) {", "  if (String(provider) === 'custom') return React.createElement(Connector,{size:artSize,className:artClassName});\n  if (imageURL != null) {"],
  ], client);
  // Only locally composed turns receive an entry marker. History and retry rows never register.
  await patch("build.ts", [
    ["  const currentMsg: TMessage = {", `  if (!regenerateShaped && !isContinued) {
    const host = globalThis as typeof globalThis & { __ximEntries?: Map<string,number> };
    const entries = host.__ximEntries ??= new Map<string,number>();
    if (entries.size >= 24) entries.delete(entries.keys().next().value!);
    entries.set(intermediateId, performance.now());
  }
  const currentMsg: TMessage = {`],
  ], join(source, "packages", "chat", "src", "core", "turns"));
  await patch("MessageRow.tsx", [
    ["import type { ReactNode,", "import {useLayoutEffect as useTurnEntry} from 'react';\nimport type { ReactNode,"],
    ["  const { rowRef, reach } = useOffscreenRow(useWidenedRow());", `  const { rowRef, reach } = useOffscreenRow(useWidenedRow());
  useTurnEntry(() => {
    const entries = (globalThis as typeof globalThis & { __ximEntries?: Map<string,number> }).__ximEntries;
    const id = message?.messageId;
    if (!isCreatedByUser || !entries || !id) return;
    const started = entries.get(id);
    if (started == null) return;
    entries.delete(id);
    if (performance.now()-started > 2000 || document.documentElement.dataset.motion !== 'full') return;
    const animation = rowRef.current?.animate([{opacity:.3,transform:'translateY(8px)'},{opacity:1,transform:'none'}],
      {duration:180,easing:'cubic-bezier(.16,1,.3,1)'});
    return () => animation?.cancel();
  }, [message?.messageId,isCreatedByUser,rowRef]);`],
    ["  const isUserSide = isCreatedByUser && !isSystem;", `  const ProviderMark = (globalThis as any).__xim3kMark;
  const providerKind = (message as any)?.xim3kProvider;
  const isUserSide = isCreatedByUser && !isSystem;`],
    ["              icon,\n              label,\n              hoverLabel,",
     "              icon: providerKind && ProviderMark ? <ProviderMark kind={providerKind}/> : icon,\n              label: isCreatedByUser ? label : message?.sender || label,\n              hoverLabel: isCreatedByUser ? hoverLabel : message?.model || hoverLabel,"],
    ["  const isUserSide = isCreatedByUser && !isSystem;", `  const isUserSide = isCreatedByUser && !isSystem;
  const settingsChanges = isUserSide
    ? (message as (typeof message & { xim3kChanges?: string[] }))?.xim3kChanges
    : undefined;`],
    ["      <div\n        ref={rowRef}", `      {isUserSide && (message as any)?.xim3kDelivery && <div className="hub-sent-reference">
        {(message as any).xim3kDelivery==="accepted"?"Steer accepted":"Steer delivery unconfirmed"}</div>}
      {isUserSide && (message as any)?.xim3kLocal?.map((ref:{path:string;name:string;kind:string}) =>
        <div key={ref.path} title={ref.path} className="hub-sent-reference"><bdi>{ref.name}</bdi> · Local {ref.kind}</div>)}
      {settingsChanges?.length ? (
        <div role="group" aria-label={'Turn settings changed. ' + settingsChanges.join('. ')}
          className="text-text-secondary mx-auto mb-2 w-fit max-w-[90%] text-center text-xs">
          {settingsChanges.join(' · ')}
        </div>
      ) : null}
      <div
        ref={rowRef}`],
    ["import type { ReactNode, ReactElement } from 'react';", "import type { ReactNode, ReactElement, ComponentType } from 'react';"],
    ["  timestamp,\n  align,\n}: Pick<MessageRowProps, 'icon' | 'label' | 'hoverLabel' | 'headerPrefix' | 'timestamp'> & {\n  align: 'start' | 'end';\n}) {",
      "  timestamp,\n  align,\n  meterMessageId,\n}: Pick<MessageRowProps, 'icon' | 'label' | 'hoverLabel' | 'headerPrefix' | 'timestamp'> & {\n  align: 'start' | 'end';\n  meterMessageId?: string;\n}) {\n  const AuthorMeter = (globalThis as { __xim3kAuthorMeter?: ComponentType<{ messageId: string }> }).__xim3kAuthorMeter;"],
    ["      <HeaderLabel label={label} hoverLabel={hoverLabel} />\n      {align === 'start' && (", "      <HeaderLabel label={label} hoverLabel={hoverLabel} />\n      {align === 'start' && meterMessageId != null && AuthorMeter != null && <AuthorMeter messageId={meterMessageId} />}\n      {align === 'start' && ("],
    ["              align: isCreatedByUser ? 'end' : 'start',\n", "              align: isCreatedByUser ? 'end' : 'start',\n              meterMessageId: isCreatedByUser ? undefined : message?.messageId,\n"],
  ], join(source, "packages", "chat", "src", "components", "messages"));
  const messages = join(source, "packages", "chat", "src", "components", "messages");
  await patch("ImagePreview.tsx", [
    ["import { useState, useCallback, useRef }", "import { useState, useEffect, useCallback, useRef }"],
    ["  const imageUrl = imageBase64 ?? url ?? '';", `  const sourceUrl = imageBase64 ?? url ?? '';
  const local = sourceUrl.startsWith('/api/files/download/');
  const [restored, setRestored] = useState<{ path: string; url: string }>();
  useEffect(() => {
    if (!local) return;
    let active = true;
    let object = '';
    void (async () => {
      const response = await fetch(new URL(sourceUrl, location.origin).href);
      if (!response.ok) throw Error();
      const blob = await response.blob();
      if (!active || !/^image\\/(png|jpeg|gif|webp)$/.test(blob.type)) return;
      object = URL.createObjectURL(blob);
      setRestored({path:sourceUrl,url:object});
    })().catch(() => { if (active) setThumbFailedSrc(sourceUrl); });
    return () => {active = false; if (object) URL.revokeObjectURL(object);};
  }, [sourceUrl,local]);
  const imageUrl = !local ? sourceUrl : restored?.path === sourceUrl ? restored.url :
    thumbFailedSrc === sourceUrl ? sourceUrl : '';`],
  ], join(messages, "..", "composer", "files"));
  await patch("hooks/Input/useAutoSave.ts", [
    ["attached: live ? (live.attached ?? false) : true,", "attached: live ? (live.attached ?? false) : !fileToRecover.filepath?.startsWith('/api/files/download/'),"],
  ], client);
  // Preserve the authorized message/session URL. The local API has no exclusion operation.
  await patch("../Chat/Session/rows.ts", [
    ["  name: string;", "  name: string;\n  filepath?: string;"],
    ["    id: file.file_id,", "    id: file.file_id,\n    filepath: file.filepath,"],
  ]);
  const sessionFiles = join(nav, "../Chat/Session/Files.tsx");
  const original = await readFile(sessionFiles, "utf8");
  if (!original.includes("const FileItem = memo(")) throw Error("Session files changed");
  await writeFile(sessionFiles, `import type { SessionFilesView } from './useFiles';
import Section from '../BackgroundTasks/Section';
import LocalFile from '../../Nav/SettingsTabs/Xim3k/LocalFile';

export default function Files({ view }: { view: SessionFilesView }) {
  if (!view.rows.length) return null;
  return <Section dense label="Files" count={view.rows.length}>
    {view.rows.map(row => <li data-testid="session-file" key={row.id}>
      <LocalFile compact file={{file_id:row.id, filename:row.name || 'Attachment',
        filepath:row.filepath, type:row.type, bytes:row.bytes}} />
    </li>)}
  </Section>;
}`);
  await cp(join(overlay, "LocalFile.tsx"), join(messages, "LocalFile.tsx"));
  await patch("Files.tsx", [
    ["import { Fragment,", "import LocalFile from './LocalFile';\nimport { Fragment,"],
    ["    return (\n      <>", `    if (files?.length) return <>{files.map(file => <LocalFile key={file.file_id} file={file} />)}</>;
    return (
      <>`],
  ], messages);
  await patch("HeaderLabel.tsx", [
    ["  if (!hoverLabel || hoverLabel === label) {", `  if (label) return <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
      <span title={label} style={{overflowWrap:'anywhere'}}>{label}</span>
      {hoverLabel && label !== hoverLabel && <small className="text-text-secondary">{hoverLabel}</small>}
    </span>;
    if (!hoverLabel || hoverLabel === label) {`],
  ], messages);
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
    ['<div className="contents" onFocusCapture={warmMessages}>', '<div data-hub-drop={index === 0 ? "" : undefined} className="contents" onFocusCapture={warmMessages}>'],
    ['<ConversationFilesProvider messages={messages}>{column}</ConversationFilesProvider>', '<ConversationFilesProvider messages={messages}><div className="contents" data-hub-drop={index === 0 ? "" : undefined}>{column}</div></ConversationFilesProvider>'],
    ["function ChatViewScreen({", "import { useLayoutEffect as useWorkspaceTransition } from 'react';\nfunction ChatViewScreen({"],
    ["  const { messages, isLoading } = useChatSessionMessages(conversationId, index);",
      `  const { messages, isLoading } = useChatSessionMessages(conversationId, index);
  useWorkspaceTransition(() => {
    if (routePending || document.documentElement.dataset.motion === 'reduced') return;
    const pane = document.querySelector('[data-chat-pane="' + index + '"]');
    const transition = pane?.animate([
      { opacity: 0.38, transform: 'translate3d(0, 9px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], { duration: 205, easing: 'cubic-bezier(.16,1,.3,1)' });
    return () => transition?.cancel();
  }, [conversationId, index, routePending]);`],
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
