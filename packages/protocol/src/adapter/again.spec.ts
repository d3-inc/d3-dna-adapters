import { describe, expect, it, vi } from 'vitest';
import type { ClientDecision } from '../types';
import { againBudgetMs, decideAllowingOneAgain, RepeatedAgainError } from './again';
import { BUDGET_BOUNDS } from './budgets';

const BUDGETS = { timeoutMs: 2_500, paymentTimeoutMs: 15_000 };

describe('againBudgetMs', () => {
  it('is null for a final decision', () => {
    expect(againBudgetMs({ action: 'pass' }, false, BUDGETS)).toBeNull();
    expect(againBudgetMs({ action: 'block', again: { budgetMs: 3000 } }, false, BUDGETS)).toBeNull();
    expect(
      againBudgetMs(
        { action: 'pass', again: {}, payment: { status: 'required' } } as unknown as ClientDecision,
        false,
        BUDGETS
      )
    ).toBeNull();
  });

  it('takes the budget asked for, within the bounds of the request kind', () => {
    expect(againBudgetMs({ action: 'pass', again: { budgetMs: 3000 } }, false, BUDGETS)).toBe(3000);
    expect(againBudgetMs({ action: 'pass', again: { budgetMs: 10 } }, false, BUDGETS)).toBe(
      BUDGET_BOUNDS.decisionMs.min
    );
    expect(againBudgetMs({ action: 'pass', again: { budgetMs: 999_999 } }, true, BUDGETS)).toBe(
      BUDGET_BOUNDS.payingMs.max
    );
  });

  it("falls back to the request's own budget when none is named", () => {
    expect(againBudgetMs({ action: 'pass', again: true }, false, BUDGETS)).toBe(BUDGETS.timeoutMs);
    expect(againBudgetMs({ action: 'pass', again: { budgetMs: 'soon' } }, true, BUDGETS)).toBe(
      BUDGETS.paymentTimeoutMs
    );
  });
});

describe('decideAllowingOneAgain', () => {
  const budget = (decision: ClientDecision) => againBudgetMs(decision, false, BUDGETS);

  it('returns a final first decision without calling again', async () => {
    const callAgain = vi.fn();

    await expect(decideAllowingOneAgain({ action: 'block' }, budget, callAgain)).resolves.toEqual({
      action: 'block',
    });
    expect(callAgain).not.toHaveBeenCalled();
  });

  it('calls once more within the budget asked for, and returns that answer', async () => {
    const callAgain = vi.fn(async () => ({ action: 'block' }) as ClientDecision);

    await expect(
      decideAllowingOneAgain({ action: 'pass', again: { budgetMs: 4000 } }, budget, callAgain)
    ).resolves.toEqual({ action: 'block' });
    expect(callAgain).toHaveBeenCalledWith(4000);
  });

  it('refuses a second again, so the call fails instead of looping', async () => {
    const callAgain = vi.fn(async () => ({ action: 'pass', again: {} }) as ClientDecision);

    await expect(
      decideAllowingOneAgain({ action: 'pass', again: {} }, budget, callAgain)
    ).rejects.toBeInstanceOf(RepeatedAgainError);
    expect(callAgain).toHaveBeenCalledTimes(1);
  });
});
