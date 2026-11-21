import { systemClock } from '@money-level/contracts';
import type { RandomSource } from '@money-level/contracts';
import {
  defaultMemePack,
  evaluateMeme,
  memePackSchema,
} from '@money-level/meme-engine';
import type { MemeReaction } from '@money-level/meme-engine';
import type { BackupData } from './backup-format.js';
import type { JournalCommandContext } from './create-transaction.js';
import { resolveHumorPolicy } from './humor-settings.js';
import { findSupersededMemeEvents } from './meme-event-priority.js';
import { consumeOutbox } from './outbox.js';

const memeConsumer = 'meme-engine';
const selectionConsumer = 'meme-selection';
const pendingPresentationMs = 2500;

export type DeliveredReaction = MemeReaction & {
  eventId: string;
} & ({ ambient: true } | { ambient?: never; presentBy: number });

export async function runMemeReactions(
  context: JournalCommandContext,
  session: { id: string; startedAt: number },
  random: RandomSource,
  packInput?: unknown,
): Promise<DeliveredReaction[]> {
  const clock = context.clock ?? systemClock;
  const parsed =
    packInput === undefined ? undefined : memePackSchema.safeParse(packInput);
  if (parsed && !parsed.success) return [];
  const pack = parsed?.data ?? defaultMemePack;
  let selected = false;
  let superseded: ReadonlySet<string> | undefined;
  const candidates = await consumeOutbox<DeliveredReaction | undefined>(
    context.storage,
    {
      consumer: memeConsumer,
      clock,
      priority: (event) => Number(event.type === 'goal.completed'),
      filter: (event) => {
        if (Date.parse(event.occurredAt) < session.startedAt) return false;
        if (
          event.type === 'app.session.started' ||
          event.type.startsWith('analytics.')
        )
          return event.sourceEntityId === session.id;
        return true;
      },
      async handle(event, journal, events) {
        // A rare scene already rendered the effect. Its receipt ends the chain.
        if (event.type === 'easter_egg.triggered') return undefined;
        const ambient = event.type === 'app.session.started';
        if (!ambient && selected) return undefined;
        superseded ??= findSupersededMemeEvents(events);
        if (superseded.has(event.eventId)) return undefined;
        const profile = await journal.settings.get('profile');
        const policy = resolveHumorPolicy(profile);
        if (!profile || !policy.reactions) return undefined;
        const reaction = evaluateMeme(pack, {
          event,
          mode: policy.mode,
          frequency: profile.humorFrequency,
          profanity: policy.profanity,
          locale: profile.locale,
          sessionId: session.id,
          random,
          clock,
          history: ambient ? [] : await journal.memeShown.list(),
          ...(ambient ? { rareChance: 0 } : {}),
        });
        if (!reaction) return undefined;
        if (ambient)
          return { ...reaction, eventId: event.eventId, ambient: true };

        // A separate, short claim bridges IndexedDB selection and browser rendering.
        // The shown history still records only reactions confirmed by the UI.
        const now = clock.now();
        const claimIsActive = (await journal.eventReceipts.list()).some(
          (receipt) => {
            if (receipt.consumer !== selectionConsumer) return false;
            const age = now.getTime() - Date.parse(receipt.processedAt);
            return age >= 0 && age < pendingPresentationMs;
          },
        );
        if (claimIsActive) return undefined;
        await journal.eventReceipts.put({
          id: selectionConsumer + ':' + event.eventId,
          consumer: selectionConsumer,
          eventId: event.eventId,
          processedAt: now.toISOString(),
        });
        selected = true;
        return {
          ...reaction,
          eventId: event.eventId,
          presentBy: now.getTime() + pendingPresentationMs,
        };
      },
    },
  );
  return candidates.filter((reaction) => reaction !== undefined);
}

export function recordMemeReactionShown(
  context: JournalCommandContext,
  sessionId: string,
  reaction: DeliveredReaction,
): Promise<void> {
  const { eventId, packId, ruleId, rarity } = reaction;
  if (reaction.ambient) return Promise.resolve();
  const presentedAt = (context.clock ?? systemClock).now();
  if (presentedAt.getTime() >= reaction.presentBy) return Promise.resolve();
  return context.storage.write(async (journal) => {
    const claim = await journal.eventReceipts.get(
      selectionConsumer + ':' + eventId,
    );
    if (
      !claim ||
      presentedAt.getTime() >=
        Date.parse(claim.processedAt) + pendingPresentationMs ||
      !(await journal.eventReceipts.get(memeConsumer + ':' + eventId)) ||
      (await journal.memeShown.get(eventId))
    )
      return;
    const shownAt = presentedAt.toISOString();
    await journal.memeShown.put({
      id: eventId,
      packId,
      ruleId,
      sessionId,
      rarity,
      shownAt,
    });
    if (rarity === 'rare')
      await journal.outbox.add({
        eventId: context.createId(),
        type: 'easter_egg.triggered',
        version: 1,
        sourceEntityId: eventId,
        occurredAt: shownAt,
        payload: { cause: 'rare-reaction' },
      });
  });
}

export function preserveMemeDeliveryOnRestore(
  incoming: BackupData,
  current: BackupData,
): BackupData {
  const savedEvents = new Map(
    incoming.outbox.map((event) => [event.eventId, JSON.stringify(event)]),
  );
  const matchingIds = new Set(
    current.outbox
      .filter(
        (event) => savedEvents.get(event.eventId) === JSON.stringify(event),
      )
      .map(({ eventId }) => eventId),
  );
  const receipts = new Set(incoming.eventReceipts.map(({ id }) => id));
  const shown = new Set(incoming.memeShown.map(({ id }) => id));
  return {
    ...incoming,
    eventReceipts: [
      ...incoming.eventReceipts,
      ...current.eventReceipts.filter(
        ({ id, consumer, eventId }) =>
          consumer === memeConsumer &&
          matchingIds.has(eventId) &&
          !receipts.has(id),
      ),
    ],
    memeShown: [
      ...incoming.memeShown,
      ...current.memeShown.filter(
        ({ id }) => matchingIds.has(id) && !shown.has(id),
      ),
    ],
  };
}
