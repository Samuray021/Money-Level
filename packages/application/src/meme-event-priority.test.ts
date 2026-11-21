import type { DomainEvent } from '@money-level/contracts';
import { expect, test } from 'vitest';
import { findSupersededMemeEvents } from './meme-event-priority.js';

const envelope = {
  version: 1,
  sourceEntityId: 'd0000000-0000-4000-8000-000000000001',
  occurredAt: '2026-11-19T12:00:00.000Z',
} as const;

test('budget priority applies only within a budget, month and notice batch', () => {
  type Threshold = Extract<DomainEvent, { type: 'budget.threshold.reached' }>;
  function budget(
    eventId: string,
    budgetThreshold: Threshold['payload']['budgetThreshold'],
  ): Threshold {
    return {
      ...envelope,
      eventId,
      type: 'budget.threshold.reached',
      payload: { budgetThreshold, monthStart: '2026-11-01' },
    };
  }

  const differentMonth = budget('other-month', '100');
  differentMonth.payload.monthStart = '2026-10-01';
  expect(
    findSupersededMemeEvents([
      budget('first', '80'),
      budget('second', '100'),
      budget('highest', 'over'),
      {
        ...budget('other-budget', '80'),
        sourceEntityId: 'd0000000-0000-4000-8000-000000000002',
      },
      {
        ...budget('later-batch', '100'),
        occurredAt: '2026-11-19T12:00:00.001Z',
      },
      differentMonth,
    ]),
  ).toEqual(new Set(['first', 'second']));
});

test('a completion supersedes at most one reserve and leaves other goals and releases eligible', () => {
  const progress = {
    ...envelope,
    eventId: 'reserve',
    type: 'goal.progress.updated',
    payload: { action: 'reserve' },
  } as const;
  expect(
    findSupersededMemeEvents([
      progress,
      { ...progress, eventId: 'unpaired-reserve' },
      { ...progress, eventId: 'release', payload: { action: 'release' } },
      {
        ...progress,
        eventId: 'other-goal',
        sourceEntityId: 'd0000000-0000-4000-8000-000000000002',
      },
      {
        ...envelope,
        eventId: 'completion',
        type: 'goal.completed',
        payload: {},
      },
    ]),
  ).toEqual(new Set(['reserve']));
});
