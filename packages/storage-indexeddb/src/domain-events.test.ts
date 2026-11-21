import {
  addExpense,
  addIncome,
  claimBudgetNotices,
  claimGoalCompletionNotices,
  createAccount,
  createGoal,
  exportBackup,
  finishOnboarding,
  getAchievementProgress,
  initializeProfile,
  mergeBackup,
  noteManualBackup,
  recordAnalyticsOpened,
  recordAppSession,
  recordMemeReactionShown,
  releaseFromGoal,
  replaceBackup,
  reserveToGoal,
  runAchievementRules,
  runMemeReactions,
  saveBudget,
  transfer,
  updateTransaction,
} from '@money-level/application';
import { domainEventSchema } from '@money-level/contracts';
import { expect, test } from 'vitest';
import { day, exampleId, instant, journalFixture } from './fixtures.js';
import { sha256Checksum } from './index.js';

async function openJournal() {
  const { open } = journalFixture();
  const storage = open();
  let next = 100;
  let now = Date.parse(instant);
  const context = {
    storage,
    baseCurrency: 'RUB',
    clock: { now: () => new Date(now) },
    createId: () => exampleId(next++),
  };
  const profile = await initializeProfile(context, {
    currency: 'RUB',
    name: 'Карта',
    kind: 'card',
    timeZone: 'Europe/Moscow',
  });
  await finishOnboarding(context, {
    openingAmount: '100',
    humorFrequency: 'usual',
    profanityEnabled: false,
  });
  const categories = await storage.read((journal) => journal.categories.list());
  const expense = categories.find((category) => category.type === 'expense')!;
  const income = categories.find((category) => category.type === 'income')!;
  const advance = (ms: number) => {
    now += ms;
  };
  return {
    context,
    open,
    accountId: profile.firstAccountId,
    expense,
    income,
    advance,
  };
}

test('a budget claim that jumps three thresholds reacts only to the highest', async () => {
  const { context, accountId, expense, advance } = await openJournal();
  const { storage } = context;
  const session = { id: exampleId(710), startedAt: Date.parse(instant) };
  const random = { next: () => 0.5 };
  try {
    await saveBudget(context, { amount: '2', active: true });
    const purchase = {
      accountId,
      categoryId: expense.id,
      transactionDate: day,
      amountMinor: '301',
      idempotencyKey: 'thresholds',
    };
    await Promise.all([
      addExpense(context, purchase),
      addExpense(context, purchase),
    ]);
    expect(await runMemeReactions(context, session, random)).toHaveLength(1);
    advance(2500);
    await claimBudgetNotices(context);
    const [reaction] = await runMemeReactions(context, session, random);
    expect(reaction?.ruleId).toBe('budget-office');
    const thresholds = await storage.read(async ({ outbox, eventReceipts }) => {
      const events = (await outbox.list()).filter(
        (event) => event.type === 'budget.threshold.reached',
      );
      const receipts = await eventReceipts.list();
      return events.map(({ eventId, payload }) => ({
        ...payload,
        winner: reaction?.eventId === eventId,
        processed: receipts.some(({ id }) => id === 'meme-engine:' + eventId),
      }));
    });
    expect(thresholds).toMatchObject([
      { budgetThreshold: '80', winner: false, processed: true },
      { budgetThreshold: '100', winner: false, processed: true },
      { budgetThreshold: 'over', winner: true, processed: true },
    ]);
    expect(await runMemeReactions(context, session, random)).toEqual([]);
  } finally {
    storage.close();
  }
});

test('an independent budget remains eligible when another budget reaches a higher threshold', async () => {
  const { context, accountId, expense } = await openJournal();
  const { storage } = context;
  try {
    await saveBudget(context, { amount: '2', active: true });
    const categoryBudget = await saveBudget(context, {
      amount: '3,50',
      categoryId: expense.id,
      active: true,
    });
    await addExpense(context, {
      accountId,
      categoryId: expense.id,
      transactionDate: day,
      amountMinor: '301',
      idempotencyKey: 'two-budgets',
    });
    await claimBudgetNotices(context);
    const [warning] = await runMemeReactions(
      context,
      { id: exampleId(717), startedAt: Date.parse(instant) },
      { next: () => 0.5 },
      {
        id: 'early-warnings',
        version: '1.0.0',
        locale: 'ru-RU',
        rules: [
          {
            id: 'early-warning',
            triggers: ['budget.threshold.reached'],
            tags: ['budget'],
            predicates: { budgetThreshold: '80' },
            text: { 'ru-RU': 'Потрачено 80% лимита.' },
            fallbackText: 'Бюджет достиг порога.',
            modes: ['neutral', 'roast', 'chaos'],
            profanity: false,
            weight: 1,
            rarity: 'normal',
            emotion: 'idle',
          },
        ],
      },
    );
    expect(warning?.ruleId).toBe('early-warning');
    if (!warning) throw new Error('Expected the independent budget warning.');
    expect(
      await storage.read(({ outbox }) => outbox.get(warning.eventId)),
    ).toMatchObject({
      sourceEntityId: categoryBudget.id,
      payload: { budgetThreshold: '80' },
    });
  } finally {
    storage.close();
  }
});

test('completion takes priority over reserve and a later completion can react again', async () => {
  const { context, advance } = await openJournal();
  const { storage } = context;
  const session = { id: exampleId(711), startedAt: Date.parse(instant) };
  const evaluate = () =>
    runMemeReactions(context, session, { next: () => 0.5 });
  const show = (
    reaction: Awaited<ReturnType<typeof evaluate>>[number] | undefined,
  ) => {
    if (!reaction) throw new Error('Expected a selected reaction.');
    return recordMemeReactionShown(context, session.id, reaction);
  };
  try {
    const goal = await createGoal(context, { title: 'Цель', target: '7' });
    await show((await evaluate())[0]);
    advance(90_000);
    await reserveToGoal(context, {
      goalId: goal.id,
      amountMinor: '300',
      allocationId: exampleId(1),
    });
    const reserve = {
      goalId: goal.id,
      amountMinor: '400',
      allocationId: exampleId(2),
    };
    const first = await Promise.all([
      reserveToGoal(context, reserve),
      reserveToGoal(context, reserve),
    ]);
    expect(first[0]).toEqual(first[1]);
    const [completed] = await evaluate();
    expect(completed?.ruleId).toBe('goal-finish');
    expect(
      await storage.read(({ eventReceipts }) =>
        eventReceipts.get('meme-engine:' + reserve.allocationId),
      ),
    ).toBeDefined();
    await show(completed);

    advance(90_000);
    await releaseFromGoal(context, {
      goalId: goal.id,
      amountMinor: '50',
      allocationId: exampleId(3),
    });
    const [released] = await evaluate();
    expect(released?.ruleId).toBe('goal-release');
    await show(released);

    advance(90_000);
    await reserveToGoal(context, {
      goalId: goal.id,
      amountMinor: '50',
      allocationId: exampleId(4),
    });
    const [completedAgain] = await evaluate();
    expect(completedAgain?.ruleId).toBe('goal-finish');
    expect(completedAgain?.eventId).not.toBe(completed?.eventId);
  } finally {
    storage.close();
  }
});

test('real edits use cooldown and a failed outbox write cannot cause a reaction', async () => {
  const { context, accountId, expense, advance } = await openJournal();
  const { storage } = context;
  const session = { id: exampleId(712), startedAt: Date.parse(instant) };
  const evaluate = () =>
    runMemeReactions(context, session, { next: () => 0.5 });
  try {
    const purchase = {
      accountId,
      categoryId: expense.id,
      transactionDate: day,
      amountMinor: '301',
      idempotencyKey: 'original',
    };
    const operation = await addExpense(context, purchase);
    const [created] = await evaluate();
    if (!created) throw new Error('Expected the original expense event.');
    const ids = [exampleId(713), created.eventId];
    await expect(
      addExpense(
        { ...context, createId: () => ids.shift()! },
        { ...purchase, idempotencyKey: 'rolled-back' },
      ),
    ).rejects.toThrow();
    expect(
      await storage.read(({ transactions }) =>
        transactions.get(exampleId(713)),
      ),
    ).toBeUndefined();
    expect(await evaluate()).toEqual([]);

    advance(2500);
    await updateTransaction(context, operation.id, { note: 'исправлено' });
    const [edited] = await evaluate();
    expect(edited?.ruleId).toBe('operation-updated');
    if (!edited) throw new Error('Expected an edit reaction.');
    await recordMemeReactionShown(context, session.id, edited);
    await updateTransaction(context, operation.id, { note: 'уточнено' });
    expect(await evaluate()).toEqual([]);
  } finally {
    storage.close();
  }
});

test('two tabs reserve a single presentation across different pending events', async () => {
  const { context, open, accountId, income, advance } = await openJournal();
  const { storage } = context;
  const secondTab = open();
  const input = {
    accountId,
    categoryId: income.id,
    transactionDate: day,
    amountMinor: '301',
  };
  const session = { id: exampleId(715), startedAt: Date.parse(instant) };
  const evaluate = (db = storage) =>
    runMemeReactions({ ...context, storage: db }, session, { next: () => 0 });
  try {
    await addIncome(context, { ...input, idempotencyKey: 'first-pending' });
    await addIncome(context, { ...input, idempotencyKey: 'second-pending' });
    const choices = await Promise.all([evaluate(), evaluate(secondTab)]);
    expect(choices.flat()).toHaveLength(1);
    const [unshown] = choices.flat();
    if (!unshown) throw new Error('Expected a reserved reaction.');
    expect(await storage.read(({ memeShown }) => memeShown.list())).toEqual([]);
    expect(await evaluate()).toEqual([]);

    // An unshown selection expires without starting the 90-second show cooldown.
    advance(2500);
    await recordMemeReactionShown(context, session.id, unshown);
    expect(await storage.read(({ memeShown }) => memeShown.list())).toEqual([]);
    await addIncome(context, { ...input, idempotencyKey: 'after-expiry' });
    expect(await evaluate(secondTab)).toHaveLength(1);
  } finally {
    secondTab.close();
    storage.close();
  }
});

test('imported old events without receipts do not replay in a newer session', async () => {
  const { context, accountId, income } = await openJournal();
  const { storage } = context;
  const restored = journalFixture().open();
  try {
    await addIncome(context, {
      accountId,
      categoryId: income.id,
      transactionDate: day,
      amountMinor: '301',
      idempotencyKey: 'old-income',
    });
    const backup = JSON.stringify(
      await exportBackup(storage, sha256Checksum, context.clock),
    );
    const recovery = { ...context, storage: restored };
    await replaceBackup(recovery, backup, sha256Checksum, true);
    await mergeBackup(restored, backup, sha256Checksum);
    expect(await restored.read(({ outbox }) => outbox.list())).toHaveLength(1);
    expect(
      await runMemeReactions(
        recovery,
        { id: exampleId(714), startedAt: Date.parse(instant) + 1 },
        { next: () => 0.5 },
      ),
    ).toEqual([]);
    expect(await restored.read(({ memeShown }) => memeShown.list())).toEqual(
      [],
    );
  } finally {
    storage.close();
    restored.close();
  }
});

test('restoring a snapshot made before presentation preserves the matching local meme receipt', async () => {
  const { context, accountId, income, advance } = await openJournal();
  const { storage } = context;
  const session = { id: exampleId(716), startedAt: Date.parse(instant) };
  const evaluate = () =>
    runMemeReactions(context, session, { next: () => 0.5 });
  try {
    await addIncome(context, {
      accountId,
      categoryId: income.id,
      transactionDate: day,
      amountMinor: '301',
      idempotencyKey: 'same-session-restore',
    });
    const beforePresentation = JSON.stringify(
      await exportBackup(storage, sha256Checksum, context.clock),
    );
    const [shown] = await evaluate();
    if (!shown) throw new Error('Expected an income reaction.');
    await recordMemeReactionShown(context, session.id, shown);

    advance(604_800_000);
    await replaceBackup(context, beforePresentation, sha256Checksum, true);
    expect(
      await storage.read(({ eventReceipts }) =>
        eventReceipts.get('meme-engine:' + shown.eventId),
      ),
    ).toBeDefined();
    expect(
      await storage.read(({ memeShown }) => memeShown.get(shown.eventId)),
    ).toMatchObject({ ruleId: shown.ruleId });
    expect(await evaluate()).toEqual([]);
  } finally {
    storage.close();
  }
});

test('committed producers persist typed, private events and deduplicate on retry, restart and restoration', async () => {
  const { context, open, accountId, expense, income } = await openJournal();
  const { storage } = context;
  const restarted = open();
  const restored = journalFixture().open();
  const session = { id: exampleId(701), startedAt: Date.parse(instant) };
  try {
    const reopenReports = () =>
      Promise.all([
        recordAppSession(context, session.id),
        recordAnalyticsOpened(context, session.id, 'month', '2026-11-01'),
        recordAnalyticsOpened(context, session.id, 'week', '2026-11-16'),
      ]);
    await Promise.all([reopenReports(), reopenReports()]);

    const cash = await createAccount(context, {
      name: 'Наличные',
      kind: 'cash',
      openingAmount: '0',
    });
    const input = { accountId, transactionDate: day, amountMinor: '301' };
    await addIncome(context, {
      ...input,
      categoryId: income.id,
      idempotencyKey: 'income',
    });
    await transfer(context, {
      ...input,
      toAccountId: cash.id,
      idempotencyKey: 'transfer',
    });
    const budget = await saveBudget(context, {
      amount: '2',
      active: true,
      categoryId: expense.id,
    });
    const purchase = {
      ...input,
      categoryId: expense.id,
      idempotencyKey: 'expense',
      note: 'Синтетическая заметка для проверки приватности',
    };
    await Promise.all([
      addExpense(context, purchase),
      addExpense(context, purchase),
    ]);
    await expect(
      claimBudgetNotices({ ...context, createId: () => session.id }),
    ).rejects.toThrow();
    const claimed = await Promise.all([
      claimBudgetNotices(context),
      claimBudgetNotices(context),
    ]);
    expect(claimed.flat()).toEqual([
      { id: budget.id, label: expense.name, threshold: 'over' },
    ]);

    const goal = await createGoal(context, {
      title: 'Синтетическая цель',
      target: '7',
    });
    const reserve = {
      goalId: goal.id,
      amountMinor: '700',
      allocationId: exampleId(702),
    };
    await expect(
      reserveToGoal(context, { ...reserve, amountMinor: '701' }),
    ).rejects.toThrow();
    const allocations = await Promise.all([
      reserveToGoal(context, reserve),
      reserveToGoal(context, reserve),
    ]);
    expect(allocations[0]).toEqual(allocations[1]);

    await exportBackup(storage, sha256Checksum, context.clock);
    const exportId = exampleId(703);
    await Promise.all([
      noteManualBackup(context, exportId),
      noteManualBackup(context, exportId),
    ]);
    await runAchievementRules(context);
    await runAchievementRules({ ...context, storage: restarted });
    expect((await getAchievementProgress(storage)).totalXp).toBe(45);

    const events = await storage.read(({ outbox }) => outbox.list());
    expect(events.map(({ type }) => type).sort()).toEqual([
      'achievement.unlocked',
      'achievement.unlocked',
      'achievement.unlocked',
      'analytics.monthly.opened',
      'analytics.weekly.opened',
      'app.session.started',
      'backup.exported',
      'budget.threshold.reached',
      'budget.threshold.reached',
      'budget.threshold.reached',
      'goal.completed',
      'goal.created',
      'goal.progress.updated',
      'transaction.expense.created',
      'transaction.income.created',
      'transaction.transfer.created',
    ]);
    expect(
      events
        .filter((event) => event.type === 'budget.threshold.reached')
        .map((event) => event.payload.budgetThreshold)
        .sort(),
    ).toEqual(['100', '80', 'over']);
    expect(
      events.filter((event) => event.type === 'goal.progress.updated'),
    ).toMatchObject([
      {
        eventId: reserve.allocationId,
        sourceEntityId: goal.id,
        payload: { action: 'reserve' },
      },
    ]);
    expect(
      events.every((event) => domainEventSchema.safeParse(event).success),
    ).toBe(true);
    expect(JSON.stringify(events)).not.toContain(purchase.note);
    expect(JSON.stringify(events)).not.toContain(goal.title);

    const notices = await Promise.all([
      claimGoalCompletionNotices(context, session.startedAt),
      claimGoalCompletionNotices(
        { ...context, storage: restarted },
        session.startedAt,
      ),
    ]);
    expect(notices.reduce((total, count) => total + count, 0)).toBe(1);

    const random = { next: () => 0.5 };
    await runMemeReactions(context, session, random);
    expect(
      await runMemeReactions(
        { ...context, storage: restarted },
        session,
        random,
      ),
    ).toEqual([]);
    const file = JSON.stringify(
      await exportBackup(storage, sha256Checksum, context.clock),
    );
    const recovery = { ...context, storage: restored };
    await replaceBackup(recovery, file, sha256Checksum, true);
    await mergeBackup(restored, file, sha256Checksum);
    await recordAppSession(recovery, session.id);
    await recordAnalyticsOpened(recovery, session.id, 'week', '2026-11-16');
    await claimBudgetNotices(recovery);
    expect(await claimGoalCompletionNotices(recovery, session.startedAt)).toBe(
      0,
    );
    await reserveToGoal(recovery, reserve);
    await runAchievementRules(recovery);
    expect(await runMemeReactions(recovery, session, random)).toEqual([]);
    expect(await restored.read(({ outbox }) => outbox.list())).toEqual(events);
    expect((await getAchievementProgress(restored)).totalXp).toBe(45);
  } finally {
    storage.close();
    restarted.close();
    restored.close();
  }
});

test('a real eligible rare reaction records one easter egg, keeps its receipt and cannot recurse', async () => {
  const { context, open, accountId, expense } = await openJournal();
  const { storage } = context;
  const reopened = open();
  const session = { id: exampleId(705), startedAt: Date.parse(instant) };
  try {
    await recordAppSession(context, session.id);
    await addExpense(context, {
      accountId,
      categoryId: expense.id,
      amountMinor: '1',
      transactionDate: day,
      idempotencyKey: 'eligible-event',
    });
    const picked = await runMemeReactions(context, session, { next: () => 0 });
    expect(picked).toHaveLength(2);
    expect(picked.find((reaction) => reaction.ambient)).toMatchObject({
      ruleId: 'session-ready',
    });
    const rare = picked.find((reaction) => !reaction.ambient);
    expect(rare).toMatchObject({
      rarity: 'rare',
    });
    if (!rare) throw new Error('Expected a rare reaction.');
    expect(
      (await storage.read(({ outbox }) => outbox.list())).some(
        ({ type }) => type === 'easter_egg.triggered',
      ),
    ).toBe(false);

    const replay = { ...context, storage: reopened };
    await Promise.all([
      recordMemeReactionShown(context, session.id, rare),
      recordMemeReactionShown(replay, session.id, rare),
    ]);
    expect(await runMemeReactions(replay, session, { next: () => 0 })).toEqual(
      [],
    );
    await runAchievementRules(replay);
    expect(await runMemeReactions(replay, session, { next: () => 0 })).toEqual(
      [],
    );
    const snapshot = await storage.read(
      async ({ outbox, memeShown, eventReceipts }) => ({
        events: await outbox.list(),
        shown: await memeShown.list(),
        receipts: await eventReceipts.list(),
      }),
    );
    const egg = snapshot.events.filter(
      ({ type }) => type === 'easter_egg.triggered',
    );
    expect(egg).toHaveLength(1);
    expect(egg[0]).toMatchObject({
      sourceEntityId: snapshot.shown[0]?.id,
      payload: { cause: 'rare-reaction' },
    });
    expect(snapshot.shown).toHaveLength(1);
    expect(snapshot.receipts).toContainEqual(
      expect.objectContaining({
        eventId: egg[0]?.eventId,
        consumer: 'meme-engine',
      }),
    );
    expect((await getAchievementProgress(storage)).totalXp).toBe(10);
  } finally {
    reopened.close();
    storage.close();
  }
});
