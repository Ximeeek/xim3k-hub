import { useSetAtom } from 'jotai';
import useNewChat from '~/hooks/Conversations/useNewChat';
import { SquarePen, ArrowLeft, ChartNoAxesColumn, Plus, Settings } from 'lucide-react';
import { useToastContext } from '@librechat/client';
import { openSettingsAtom, settingsOpenAtom } from '../../Settings';
import { api } from './shared';
import './motion.css';

export default function WorkspaceActions({ collapsed = false }: { collapsed?: boolean }) {
  const { startNewChat } = useNewChat();
  const open = useSetAtom(openSettingsAtom);
  const settings = useSetAtom(settingsOpenAtom);
  const { showToast } = useToastContext();
  const back = () => void api('back', {}).catch(error => showToast({ message: String(error), status: 'error' }));
  return <nav className="xim-actions" aria-label="Workspace actions" data-compact={collapsed}>
    <button title="New chat outside projects" aria-label="New standalone chat" onClick={startNewChat}>
      <SquarePen size={17} />{!collapsed && 'New chat'}
    </button>
    <button title="Add provider" aria-label="Add provider" onClick={event => open({ tab: 'providers', trigger: event.currentTarget })}>
      <Plus size={17} />{!collapsed && 'Add provider'}
    </button>
    <button title="Usage" aria-label="Usage" onClick={event => open({ tab: 'usage', trigger: event.currentTarget })}>
      <ChartNoAxesColumn size={17} />{!collapsed && 'Usage'}
    </button>
    <div>
      <button title="Back to hub" aria-label="Back to hub" onClick={back}><ArrowLeft size={17} />{!collapsed && 'Back to hub'}</button>
      <button title="Settings" aria-label="Settings" data-testid="nav-settings" onClick={() => settings(true)}><Settings size={17} /></button>
    </div>
  </nav>;
}
