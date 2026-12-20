import { Button, Switch } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

export default function unavailable(label: TranslationKeys, action?: string) {
  return function UnavailableSetting() {
    const localize = useLocalize();
    const name = localize(label);
    return <div className="flex items-center justify-between gap-2">
      <span>{name} <small className="text-text-secondary ms-2">Coming soon</small></span>
      {action ? <Button aria-label={name} disabled>{action}</Button>
        : <Switch aria-label={name} checked={false} disabled />}
    </div>;
  };
}
