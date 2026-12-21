import { describe, expect, it, vi } from 'vitest';
import type { ClientDecision } from '../types';
import { againBudgetMs, asksAgain, decideAllowingOneAgain, RepeatedAgainError } from './again';
import { BUDGET_BOUNDS } from './budgets';

const BUDGETS = { timeoutMs: 2_500, paymentTimeoutMs: 15_000 };
const NOT_CHOSEN = { timeoutMs: false, paymentTimeoutMs: false };

describe('asksAgain', () => {
  it('is true for a pass with an again object', () => {
    expect(asksAgain({ action: 'pass', again: {} })).toBe(true);
  });

  it.each([true, null, 0, 'x', []])(
    'refuses an again of %j, so a sloppy serializer never doubles every call',
    (again) => {
      expect(asksAgain({ action: 'pass', again })).toBe(false);
    }
  );

  it('is false for a final decision', () => {
    expect(asksAgain({ action: 'pass' })).toBe(false);
    expect(asksAgain({ action: 'block', again: { budgetMs: 3000 } })).toBe(false);
    expect(
      asksAgain({ action: 'pass', again: {}, payment: { status: 'required' } } as unknown as ClientDecision)
    ).toBe(false);
  });
});

describe('againBudgetMs', () => {
  it('takes the budget asked for, within the bounds of the request kind', () => {
    expect(againBudgetMs({ action: 'pass', again: { budgetMs: 3000 } }, false, BUDGETS, NOT_CHOSEN)).toBe(
      3000
    );
    expect(againBudgetMs({ action: 'pass', again: { budgetMs: 10 } }, false, BUDGETS, NOT_CHOSEN)).toBe(
      BUDGET_BOUNDS.decisionMs.min
    );
    expect(againBudgetMs({ action: 'pass', again: { budgetMs: 999_999 } }, true, BUDGETS, NOT_CHOSEN)).toBe(
      BUDGET_BOUNDS.payingMs.max
    );
  });

  it("falls back to the request's own budget when none is named", () => {
    expect(againBudgetMs({ action: 'pass', again: {} }, false, BUDGETS, NOT_CHOSEN)).toBe(BUDGETS.timeoutMs);
    expect(againBudgetMs({ action: 'pass', again: { budgetMs: 'soon' } }, true, BUDGETS, NOT_CHOSEN)).toBe(
      BUDGETS.paymentTimeoutMs
    );
    expect(againBudgetMs({ action: 'pass', again: { budgetMs: Infinity } }, false, BUDGETS, NOT_CHOSEN)).toBe(
      BUDGETS.timeoutMs
    );
  });

  it('keeps a budget the site set itself, whatever DNA asks', () => {
    const chosen = { timeoutMs: true, paymentTimeoutMs: true };

    expect(againBudgetMs({ action: 'pass', again: { budgetMs: 10_000 } }, false, BUDGETS, chosen)).toBe(
      BUDGETS.timeoutMs
    );
    expect(againBudgetMs({ action: 'pass', again: { budgetMs: 25_000 } }, true, BUDGETS, chosen)).toBe(
      BUDGETS.paymentTimeoutMs
    );
  });
});

describe('decideAllowingOneAgain', () => {
  it('returns a final first decision without calling again', async () => {
    const callAgain = vi.fn();

    await expect(decideAllowingOneAgain({ action: 'block' }, callAgain)).resolves.toEqual({
      action: 'block',
    });
    expect(callAgain).not.toHaveBeenCalled();
  });

  it('calls once more and returns that answer', async () => {
    const callAgain = vi.fn(async () => ({ action: 'block' }) as ClientDecision);

    await expect(
      decideAllowingOneAgain({ action: 'pass', again: { budgetMs: 4000 } }, callAgain)
    ).resolves.toEqual({
      action: 'block',
    });
    expect(callAgain).toHaveBeenCalledTimes(1);
  });

  it('refuses a second again, so the call fails instead of looping', async () => {
    const callAgain = vi.fn(async () => ({ action: 'pass', again: {} }) as ClientDecision);

    await expect(decideAllowingOneAgain({ action: 'pass', again: {} }, callAgain)).rejects.toBeInstanceOf(
      RepeatedAgainError
    );
    expect(callAgain).toHaveBeenCalledTimes(1);
  });
});
