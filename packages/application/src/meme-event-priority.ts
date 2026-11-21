import type { DomainEvent } from '@money-level/contracts';

const budgetPriority = { '80': 1, '100': 2, over: 3 };

export function findSupersededMemeEvents(events: readonly DomainEvent[]) {
  const superseded = new Set<string>();
  const budgets = new Map<
    string,
    Extract<DomainEvent, { type: 'budget.threshold.reached' }>
  >();
  const goals = new Map<string, { reserves: string[]; completions: number }>();

  for (const event of events) {
    // The producers write sibling events atomically with the same timestamp.
    const key = event.sourceEntityId + ':' + event.occurredAt;
    if (event.type === 'budget.threshold.reached') {
      const budgetKey = key + ':' + event.payload.monthStart;
      const highest = budgets.get(budgetKey);
      if (
        highest &&
        budgetPriority[highest.payload.budgetThreshold] >=
          budgetPriority[event.payload.budgetThreshold]
      ) {
        superseded.add(event.eventId);
      } else {
        if (highest) superseded.add(highest.eventId);
        budgets.set(budgetKey, event);
      }
    } else if (
      event.type === 'goal.completed' ||
      (event.type === 'goal.progress.updated' &&
        event.payload.action === 'reserve')
    ) {
      const goal = goals.get(key) ?? { reserves: [], completions: 0 };
      if (event.type === 'goal.completed') goal.completions++;
      else goal.reserves.push(event.eventId);
      goals.set(key, goal);
    }
  }

  // There is no allocation ID on a completion. Match at most one reserve per
  // completion, so unrelated reserves and all completions remain eligible.
  for (const { reserves, completions } of goals.values()) {
    for (const id of reserves.slice(0, completions)) superseded.add(id);
  }
  return superseded;
}
