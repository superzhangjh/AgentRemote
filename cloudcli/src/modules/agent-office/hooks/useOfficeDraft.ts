import { useCallback, useSyncExternalStore } from 'react';

import { readDraftText, subscribeToChatDrafts, writeDraftText } from '@/shared/chatDrafts';

/** Used by office task and project composers to retain drafts across navigation and reloads. */
export function useOfficeDraft(scope: string) {
  const read = useCallback(() => readDraftText(scope), [scope]);
  const text = useSyncExternalStore(subscribeToChatDrafts, read, read);
  const change = useCallback((value: string) => writeDraftText(scope, value), [scope]);
  return [text, change] as const;
}
