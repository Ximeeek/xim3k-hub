import { useEffect, useState } from 'react';
import { FolderCog, GitFork, History } from 'lucide-react';
import { OGDialog, OGDialogContent, OGDialogHeader, OGDialogTitle, TooltipAnchor, useToastContext } from '@librechat/client';
import type { MenuItemProps } from '~/common';
import { useLocalize } from '~/hooks';
import Checkpoints from './Checkpoints';
import Project, { canDiscardProjectEdits } from './Project';
import { api } from './shared';

const actions = [
  { id: 'project', label: 'com_xim3k_project_settings', icon: FolderCog },
  { id: 'checkpoints', label: 'com_xim3k_checkpoints', icon: History },
  { id: 'activity', label: 'com_xim3k_project_activity', icon: GitFork },
] as const;

export default function useProjectMenu(scope: string | null) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [dialog, setDialog] = useState<{ scope: string; action: (typeof actions)[0 | 1] }>();

  useEffect(() => {
    setDialog((current) => current?.scope === scope ? current : undefined);
  }, [scope]);

  const items: MenuItemProps[] = scope ? ([actions[1], actions[2]] as const).map((action) => ({
    id: 'xim3k-' + action.id,
    label: localize(action.label),
    icon: <action.icon className="text-text-secondary size-4" />,
    ariaHasPopup: action.id === 'activity' ? undefined : 'dialog',
    onClick: () => {
      if (action.id === 'activity') {
        void api('activity', {}).catch((error) => showToast({ message: String(error), status: 'error' }));
      } else {
        setDialog({ scope, action });
      }
    },
  })) : [];

  return {
    items,
    button: scope && <TooltipAnchor description={localize(actions[0].label)} render={
      <button id="xim3k-project-settings-button" type="button" aria-label={localize(actions[0].label)}
        aria-haspopup="dialog" onClick={() => setDialog({ scope, action: actions[0] })}
        className="border-border-light bg-presentation text-text-primary hover:bg-surface-active-alt rounded-theme-control duration-theme-fast relative inline-flex size-9 shrink-0 items-center justify-center border transition-colors ease-out motion-reduce:transition-none">
        <FolderCog className="icon-md" aria-hidden="true" />
      </button>
    } />,
    dialog: dialog && dialog.scope === scope && (
      <OGDialog open onOpenChange={async (open) => {
        if (!open && (dialog.action.id !== 'project' || await canDiscardProjectEdits())) setDialog(undefined);
      }}>
        <OGDialogContent
          className="flex max-h-[85dvh] w-11/12 max-w-3xl flex-col overflow-hidden"
          onCloseAutoFocus={(event) => {
            const trigger = [...document.querySelectorAll<HTMLButtonElement>(dialog.action.id === 'project'
              ? '#xim3k-project-settings-button' : '#export-menu-button, #header-menu-button')]
              .find((button) => button.getClientRects().length > 0);
            if (trigger) {
              event.preventDefault();
              trigger.focus();
            }
          }}
        >
          <OGDialogHeader className="shrink-0">
            <OGDialogTitle>{localize(dialog.action.label)}</OGDialogTitle>
          </OGDialogHeader>
          <div className="min-h-0 overflow-y-auto">
            {dialog.action.id === 'project' ? <Project /> : <Checkpoints />}
          </div>
        </OGDialogContent>
      </OGDialog>
    ),
  };
}
