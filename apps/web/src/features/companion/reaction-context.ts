import { recordMemeReactionShown } from '@money-level/application';
import type { DeliveredReaction } from '@money-level/application';
import { createContext, useContext, useEffect } from 'react';
import { appSession } from '../../app/app-session.js';
import { useJournal } from '../../app/journal-context.js';

export const ReactionContext = createContext<DeliveredReaction | undefined>(
  undefined,
);

export function useReaction() {
  return useContext(ReactionContext);
}

export function useRecordReactionShown(
  reaction: DeliveredReaction | undefined,
) {
  const { commands } = useJournal();
  useEffect(() => {
    if (!reaction || reaction.ambient) return;
    const frame = window.requestAnimationFrame(() => {
      if (
        document.visibilityState === 'visible' &&
        Date.now() < reaction.presentBy
      )
        void recordMemeReactionShown(commands, appSession().id, reaction).catch(
          () => undefined,
        );
    });
    return () => window.cancelAnimationFrame(frame);
  }, [commands, reaction]);
}
