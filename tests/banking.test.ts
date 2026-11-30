/**
 * Banking — accounts, transfers and receipts, balances, cash in hand.
 *
 * The guarantees worth a test here are the ones a shop cannot recover from by
 * retyping something:
 *
 *   an account KEY is immutable, because it labels transactions already recorded
 *   a USED account cannot be deleted, so history cannot be orphaned
 *   deleting a transaction never removes the row, so an old balance stays explainable
 *   the figures on the strip and the figures under the list are the SAME figures —
 *   they were once computed two different ways, and a row with the same bank on
 *   both sides made them disagree
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createTestDatabase, MIGRATIONS_DIR, type TestDatabase } from './helpers/test-db';
import { completeFirstRunSetup } from '../electron/services/auth.service';
import { getSessionUser, setSessionUser, type SessionUser } from '../electron/session';
import {
  bankingOverview,
  listBankHistory,
  cashInHand,
  createBankTransaction,
  deleteBankAccount,
  deleteBankTransaction,
  getBankAccount,
  getBankAdvance,
  listBankAccounts,
  listBankAdvances,
  dailyPositionHistory,
  listFeeHistory,
  listBankTransactions,
  openBankAdvance,
  saveBankAccount,
  saveCashCount,
  saveBankBalances,
  withdrawFromBankAdvance,
  listShopBankAccounts,
  getShopBankAccount,
  saveShopBankAccount,
  deleteShopBankAccount,
  createInternalTransfer,
  listCashHistory,
  deleteInternalTransfer,
  getInternalTransfer,
  listInternalTransfers,
  createShopAdvance,
  receiveShopAdvance,
  getShopAdvance,
  listShopAdvances,
  deleteShopAdvance,
  deleteShopAdvanceSettlement,
  getShopBankAccountHistory,
} from '../electron/services/banking.service';
import { AppError } from '../shared/errors';
import { profitAndLoss } from '../electron/services/report.service';
import { businessDay, addDays, nowLocalDateTime, localDateTimeToInstant } from '../shared/datetime';
import { roleHasPermission, type BankFeeDirection } from '../shared/domain';
import { formatMoney, resolveFee } from '../shared/money';
import {
  zCreateBankTransaction,
  zWithdrawBankAdvance,
  zReceiveShopAdvance,
  type FirstRunSetupInput,
} from '../shared/validation';

let ctx: TestDatabase;
let actor: SessionUser;
let kpay: string;
let aya: string;

const SETUP: FirstRunSetupInput = {
  shopName: 'Green Mobile',
  shopAddress: undefined,
  shopPhone: undefined,
  shopEmail: undefined,
  fullName: 'Owner',
  username: 'owner',
  password: 'owner-pass',
  confirmPassword: 'owner-pass',
  currency: 'MMK',
  taxEnabled: false,
  taxRate: 0,
  taxMode: 'EXCLUSIVE',
  receiptWidth: '80mm',
  backupLocation: undefined,
};

beforeEach(() => {
  ctx = createTestDatabase();
  setSessionUser(null);
  completeFirstRunSetup(SETUP, ctx.db);
  actor = getSessionUser()!;
  // Cash Out and cash withdrawals pay from the till. Written directly so it
  // leaves no audit entry; the oldest count, so later ones build on it.
  ctx.db
    .prepare(
      `INSERT INTO "CashCount" (id, amount, countedAt, countedDay, source, notes, createdBy, createdAt)
       VALUES ('test-float', 1000000000, '2000-01-01T00:00:00.000Z', '2000-01-01', 'Cash count', 'Test float', ?, '2000-01-01T00:00:00.000Z')`,
    )
    .run(actor.id);

  kpay = saveBankAccount(
    { name: 'Kanbawza', key: 'Kpay', description: undefined, isActive: true },
    actor,
    ctx.db,
  ).id;
  aya = saveBankAccount(
    { name: 'AYA Bank', key: 'AYAPay', description: undefined, isActive: true },
    actor,
    ctx.db,
  ).id;
});

afterEach(() => {
  setSessionUser(null);
  ctx.cleanup();
});

/** Removes the test float, for tests about the cash history itself. */
function emptyTill(): void {
  ctx.db.exec(`DELETE FROM "CashCount"`);
}

/** A day-and-time value the form would have produced, on the given business day. */
function at(day: string = businessDay(), time = '10:30'): string {
  return `${day}T${time}`;
}

function receive(
  amount: number,
  overrides: Partial<{
    to: string;
    from: string;
    day: string;
    fromName: string;
    feeBasisPoints: number;
    otherFees: number;
    feeDirection: BankFeeDirection;
    feeIncluded: boolean;
  }> = {},
) {
  return createBankTransaction(
    {
      type: 'RECEIVE',
      feeIncluded: overrides.feeIncluded,
      transactionAt: at(overrides.day),
      fromAccountId: overrides.from,
      fromAccountNumber: '09-111-2222',
      fromName: overrides.fromName ?? 'A customer',
      toAccountId: overrides.to ?? kpay,
      toAccountNumber: '001-22-3333',
      toName: 'Green Mobile',
      amount,
      feeBasisPoints: overrides.feeBasisPoints ?? 0,
      otherFees: overrides.otherFees ?? 0,
      feeDirection: overrides.feeDirection ?? 'RECEIVE',
      notes: undefined,
    },
    actor,
    ctx.db,
  );
}

function transfer(
  amount: number,
  overrides: Partial<{
    from: string;
    to: string;
    day: string;
    toName: string;
    feeBasisPoints: number;
    otherFees: number;
    feeDirection: BankFeeDirection;
  }> = {},
) {
  return createBankTransaction(
    {
      type: 'TRANSFER',
      transactionAt: at(overrides.day),
      fromAccountId: overrides.from ?? kpay,
      fromAccountNumber: '001-22-3333',
      fromName: 'Green Mobile',
      toAccountId: overrides.to,
      toAccountNumber: '09-333-4444',
      toName: overrides.toName ?? 'A supplier',
      amount,
      feeBasisPoints: overrides.feeBasisPoints ?? 0,
      otherFees: overrides.otherFees ?? 0,
      feeDirection: overrides.feeDirection ?? 'RECEIVE',
      notes: undefined,
    },
    actor,
    ctx.db,
  );
}

const ALL_TIME = { from: '2000-01-01', to: '2099-12-31' };
const TODAY = { from: businessDay(), to: businessDay() };

// -----------------------------------------------------------------------------
// Accounts
// -----------------------------------------------------------------------------

describe('registering accounts', () => {
  it('stores the name and the key the shop chose', () => {
    const account = getBankAccount(kpay, ctx.db);
    expect(account.name).toBe('Kanbawza');
    expect(account.key).toBe('Kpay');
    expect(account.isActive).toBe(1);
    expect(account.transactionCount).toBe(0);
    expect(account.canDelete).toBe(true);
  });

  it('refuses a duplicate name, whatever the case', () => {
    const error = captureError(() =>
      saveBankAccount(
        { name: 'kanbawza', key: 'KBZ2', description: undefined, isActive: true },
        actor,
        ctx.db,
      ),
    );
    expect(error.code).toBe('VALIDATION');
    expect(error.fields?.name).toBeTruthy();
  });

  it('refuses a duplicate key, whatever the case', () => {
    const error = captureError(() =>
      saveBankAccount(
        { name: 'Another Bank', key: 'kpay', description: undefined, isActive: true },
        actor,
        ctx.db,
      ),
    );
    expect(error.code).toBe('VALIDATION');
    expect(error.fields?.key).toBeTruthy();
    expect(error.message).toContain('Kanbawza');
  });

  it('renames an account without touching its key', () => {
    const renamed = saveBankAccount(
      { id: kpay, name: 'KBZ Bank', key: 'Kpay', description: 'Main account', isActive: true },
      actor,
      ctx.db,
    );
    expect(renamed.name).toBe('KBZ Bank');
    expect(renamed.key).toBe('Kpay');
    expect(renamed.description).toBe('Main account');
  });

  it('refuses to change a key, rather than silently keeping the old one', () => {
    // The dangerous failure mode is a quiet success: the caller believes the key
    // changed while every recorded transaction still shows the old one.
    const error = captureError(() =>
      saveBankAccount(
        { id: kpay, name: 'Kanbawza', key: 'KpayNew', description: undefined, isActive: true },
        actor,
        ctx.db,
      ),
    );
    expect(error.code).toBe('INVALID_STATE');
    expect(error.message).toContain('Kpay');
    expect(getBankAccount(kpay, ctx.db).key).toBe('Kpay');
  });

  it('hides a switched-off account from the pickers but keeps it listed', () => {
    saveBankAccount(
      { id: aya, name: 'AYA Bank', key: 'AYAPay', description: undefined, isActive: false },
      actor,
      ctx.db,
    );

    expect(listBankAccounts(false, ctx.db).map((a) => a.key)).toEqual(['Kpay']);
    expect(listBankAccounts(true, ctx.db).map((a) => a.key)).toEqual(['AYAPay', 'Kpay']);
  });

  it('refuses a new transaction against a switched-off account', () => {
    saveBankAccount(
      { id: aya, name: 'AYA Bank', key: 'AYAPay', description: undefined, isActive: false },
      actor,
      ctx.db,
    );

    const error = captureError(() => receive(100_000, { to: aya }));
    expect(error.code).toBe('INVALID_STATE');
    expect(error.message).toContain('switched off');
  });
});

describe('deleting accounts', () => {
  it('deletes an account that has never been used', () => {
    expect(deleteBankAccount(aya, actor, ctx.db)).toEqual({ deleted: true });
    expect(listBankAccounts(true, ctx.db).map((a) => a.key)).toEqual(['Kpay']);
  });

  it('frees the key again once an unused account is deleted', () => {
    deleteBankAccount(aya, actor, ctx.db);
    const reused = saveBankAccount(
      { name: 'AYA Bank Two', key: 'AYAPay', description: undefined, isActive: true },
      actor,
      ctx.db,
    );
    expect(reused.key).toBe('AYAPay');
  });

  it('refuses to delete an account once its key has been used', () => {
    receive(500_000, { to: kpay });

    const error = captureError(() => deleteBankAccount(kpay, actor, ctx.db));
    expect(error.code).toBe('INVALID_STATE');
    expect(error.message).toContain('Kpay');
    // And it says what to do instead.
    expect(error.message).toMatch(/switch it off/i);

    expect(getBankAccount(kpay, ctx.db).canDelete).toBe(false);
  });

  it('still refuses after the only transaction has been deleted', () => {
    // A soft-deleted transaction still holds the foreign key, so the account is
    // still load-bearing even though the ledger looks empty.
    const movement = receive(500_000, { to: kpay });
    deleteBankTransaction(movement.id, 'Entered twice', actor, ctx.db);

    expect(getBankAccount(kpay, ctx.db).transactionCount).toBe(0);
    expect(getBankAccount(kpay, ctx.db).canDelete).toBe(false);
    expect(captureError(() => deleteBankAccount(kpay, actor, ctx.db)).code).toBe('INVALID_STATE');
  });
});

// -----------------------------------------------------------------------------
// Transactions
// -----------------------------------------------------------------------------

describe('recording transactions', () => {
  it('numbers transactions in sequence', () => {
    const first = receive(100_000);
    const second = transfer(50_000);

    expect(first.transactionNumber).toMatch(/^BNK-\d{6}-0001$/);
    expect(second.transactionNumber).toMatch(/^BNK-\d{6}-0002$/);
  });

  it('records both sides, resolving the shop’s own account', () => {
    const row = receive(250_000, { to: kpay, fromName: 'Ma Hla' });

    expect(row.type).toBe('RECEIVE');
    expect(row.toAccountId).toBe(kpay);
    expect(row.toAccountName).toBe('Kanbawza');
    expect(row.toAccountKey).toBe('Kpay');
    expect(row.fromAccountId).toBeNull();
    expect(row.fromName).toBe('Ma Hla');
    // The number and holder belong to the movement, not to the bank.
    expect(row.fromAccountNumber).toBe('09-111-2222');
    expect(row.toAccountNumber).toBe('001-22-3333');
    expect(row.toName).toBe('Green Mobile');
    expect(row.amount).toBe(250_000);
    expect(row.isDeleted).toBe(0);
    expect(row.createdByName).toBe('Owner');
  });

  it('reads the date and time as the shop’s own wall clock', () => {
    const row = createBankTransaction(
      {
        type: 'RECEIVE',
        transactionAt: '2026-03-05T14:45',
        fromAccountId: undefined,
        fromAccountNumber: '09-111-2222',
        fromName: 'Ma Hla',
        toAccountId: kpay,
        toAccountNumber: '001-22-3333',
        toName: 'Green Mobile',
        amount: 10_000,
        feeBasisPoints: 0,
        otherFees: 0,
        feeDirection: 'RECEIVE',
        notes: undefined,
      },
      actor,
      ctx.db,
    );

    // The business day is what reports group on, so it must be the local date the
    // user picked — never a UTC date that could be the day either side of it.
    expect(row.transactionDay).toBe('2026-03-05');
    expect(row.transactionDate).toBe(localDateTimeToInstant('2026-03-05T14:45'));
    expect(new Date(row.transactionDate).getHours()).toBe(14);
  });

  it('defaults the form to now', () => {
    expect(nowLocalDateTime()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(nowLocalDateTime().slice(0, 10)).toBe(businessDay());
  });

  it('requires one of the shop’s accounts on the side the money moved', () => {
    // Without this the headline totals would move while no balance did.
    const noSource = captureError(() =>
      createBankTransaction(
        {
          type: 'TRANSFER',
          transactionAt: at(),
          fromAccountId: undefined,
          fromAccountNumber: '1',
          fromName: 'Somebody',
          toAccountId: undefined,
          toAccountNumber: '2',
          toName: 'Somebody else',
          amount: 1_000,
          feeBasisPoints: 0,
          otherFees: 0,
          feeDirection: 'RECEIVE',
          notes: undefined,
        },
        actor,
        ctx.db,
      ),
    );
    expect(noSource.code).toBe('VALIDATION');
    expect(noSource.fields?.fromAccountId).toBeTruthy();

    const noDestination = captureError(() =>
      createBankTransaction(
        {
          type: 'RECEIVE',
          transactionAt: at(),
          fromAccountId: undefined,
          fromAccountNumber: '1',
          fromName: 'Somebody',
          toAccountId: undefined,
          toAccountNumber: '2',
          toName: 'Somebody else',
          amount: 1_000,
          feeBasisPoints: 0,
          otherFees: 0,
          feeDirection: 'RECEIVE',
          notes: undefined,
        },
        actor,
        ctx.db,
      ),
    );
    expect(noDestination.code).toBe('VALIDATION');
    expect(noDestination.fields?.toAccountId).toBeTruthy();
  });

  it('requires an account number and a name on both sides', () => {
    // The number belongs to the movement, not to the bank: one registered wallet
    // serves a different account number on almost every payment. Checked at the
    // schema, which is where the trim and the requirement live.
    const base = {
      type: 'RECEIVE' as const,
      transactionAt: at(),
      toAccountId: kpay,
      amount: 1_000,
      fromAccountNumber: '09-111-2222',
      fromName: 'Ma Hla',
      toAccountNumber: '001-22-3333',
      toName: 'Green Mobile',
    };

    for (const field of ['fromAccountNumber', 'fromName', 'toAccountNumber', 'toName']) {
      const payload: Record<string, unknown> = { ...base, [field]: '   ' };
      expect(
        zCreateBankTransaction.safeParse(payload).success,
        `blank ${field} was accepted`,
      ).toBe(false);
    }

    // Otherwise taken as typed, only trimmed: real numbers carry dashes and spaces.
    const parsed = zCreateBankTransaction.parse({
      ...base,
      fromAccountNumber: ' 0012-3456 7890 ',
      fromName: ' Ma Hla ',
    });
    expect(parsed.fromAccountNumber).toBe('0012-3456 7890');
    expect(parsed.fromName).toBe('Ma Hla');
  });

  it('allows the same account on both sides, and counts the row once', () => {
    // The pickers name the PROVIDER on each side, so a customer paying by Kpay
    // into the shop's Kpay is one row with Kpay twice. This is the case that used
    // to be double-counted: it showed as money in AND money out.
    receive(1_000_000, { to: kpay });
    const same = transfer(250_000, { from: kpay, to: kpay });

    expect(same.fromAccountId).toBe(kpay);
    expect(same.toAccountId).toBe(kpay);

    const overview = bankingOverview(ALL_TIME, ctx.db);
    const account = overview.accounts.find((a) => a.accountId === kpay)!;

    // A TRANSFER is money out, once, whatever is on the other side.
    expect(account.transferred).toBe(250_000);
    expect(account.received).toBe(1_000_000);
    expect(account.balance).toBe(750_000);
    expect(overview.totals.transferred).toBe(250_000);
    expect(overview.totals.received).toBe(1_000_000);
    expect(overview.totals.count).toBe(2);
  });

  it('refuses a zero or negative amount', () => {
    expect(captureError(() => receive(0)).code).toBe('VALIDATION');
    expect(captureError(() => receive(-5_000)).code).toBe('VALIDATION');
  });

  it('refuses an account that does not exist', () => {
    expect(captureError(() => receive(1_000, { to: 'no-such-account' })).code).toBe('NOT_FOUND');
  });
});

// -----------------------------------------------------------------------------
// Fees
// -----------------------------------------------------------------------------

describe('the fee on a movement', () => {
  /**
   * The figure the form promises.
   *
   * Amounts here are minor units, so 1,000,000.00 is 100,000,000 and the fee
   * 5,000.00 is 500,000. Written out because a percentage of a percentage of a
   * scaled integer is exactly the kind of arithmetic that looks right and is not.
   */
  it('works out 0.5% of 1,000,000 as 5,000', () => {
    const row = receive(100_000_000, { feeBasisPoints: 50 });

    expect(row.feeBasisPoints).toBe(50);
    expect(row.feeAmount).toBe(500_000);
    expect(formatMoney(row.feeAmount)).toBe('5,000.00');
  });

  it('stores other fees as typed', () => {
    const row = transfer(100_000_000, { feeBasisPoints: 50, otherFees: 200_000 });
    expect(row.otherFees).toBe(200_000);
    expect(receive(100_000).otherFees).toBe(0);
  });

  it('records which way the fee went', () => {
    const earned = receive(100_000_000, { feeBasisPoints: 50, feeDirection: 'RECEIVE' });
    const charged = transfer(100_000_000, { feeBasisPoints: 50, feeDirection: 'PAY' });

    expect(earned.feeDirection).toBe('RECEIVE');
    expect(charged.feeDirection).toBe('PAY');
    // Same rate, same amount — only the direction differs. The fee is not
    // negated in storage; which way it went is a separate column so that a
    // report can total the two sides independently.
    expect(charged.feeAmount).toBe(earned.feeAmount);
  });

  it('is zero when no percentage was entered', () => {
    const row = receive(100_000_000);
    expect(row.feeBasisPoints).toBe(0);
    expect(row.feeAmount).toBe(0);
  });

  it('accepts a typed fee only up to the amount, and works it out from the rate otherwise', () => {
    // A fee typed in money is the user's own figure, like the amount; it still
    // cannot be more than the amount.
    const base = {
      type: 'RECEIVE', transactionAt: at(), fromAccountNumber: '09', fromName: 'Ma Hla',
      toAccountId: kpay, toAccountNumber: '001', toName: 'Green Mobile', amount: 1_000,
    };
    expect(zCreateBankTransaction.safeParse({ ...base, feeAmount: 1_001 }).success).toBe(false);
    expect(zCreateBankTransaction.safeParse({ ...base, feeAmount: 1_000 }).success).toBe(true);

    const row = createBankTransaction(
      {
        type: 'RECEIVE',
        transactionAt: at(),
        fromAccountId: undefined,
        fromAccountNumber: '09-111-2222',
        fromName: 'Ma Hla',
        toAccountId: kpay,
        toAccountNumber: '001-22-3333',
        toName: 'Green Mobile',
        amount: 100_000_000,
        feeBasisPoints: 50,
        otherFees: 0,
        feeDirection: 'RECEIVE',
        notes: undefined,
      },
      actor,
      ctx.db,
    );

    expect(row.feeAmount).toBe(500_000);
  });

  it('rounds a fee that does not divide evenly, rather than truncating', () => {
    // 333.33 at 7.5% is 24.99975 — a quarter of a satang short of 25.00.
    const row = receive(33_333, { feeBasisPoints: 750 });
    expect(row.feeAmount).toBe(2_500);
  });

  it('refuses a rate above 100%', () => {
    const tooHigh = zCreateBankTransaction.safeParse({
      type: 'RECEIVE',
      transactionAt: at(),
      fromAccountNumber: '09-111-2222',
      fromName: 'Ma Hla',
      toAccountId: kpay,
      toAccountNumber: '001-22-3333',
      toName: 'Green Mobile',
      amount: 100_000,
      feeBasisPoints: 10_001,
      feeDirection: 'RECEIVE',
    });
    expect(tooHigh.success).toBe(false);
  });

  it('defaults to no fee when the payload omits it, so old callers still work', () => {
    const parsed = zCreateBankTransaction.parse({
      type: 'RECEIVE',
      transactionAt: at(),
      fromAccountNumber: '09-111-2222',
      fromName: 'Ma Hla',
      toAccountId: kpay,
      toAccountNumber: '001-22-3333',
      toName: 'Green Mobile',
      amount: 100_000,
    });
    expect(parsed.feeBasisPoints).toBe(0);
    expect(parsed.feeDirection).toBe('RECEIVE');
  });

  it('fixes the fee direction by type: Cash Out keeps the fee, Cash In gives it', () => {
    // Whatever direction is sent, an ordinary movement is stored the one way
    // that makes sense for its type.
    const cashOut = receive(100_000_000, { feeBasisPoints: 50, feeDirection: 'PAY' });
    const cashIn = transfer(400_000, { feeBasisPoints: 25, feeDirection: 'RECEIVE' });
    expect(cashOut.feeDirection).toBe('RECEIVE');
    expect(cashIn.feeDirection).toBe('PAY');

    const { totals } = bankingOverview(ALL_TIME, ctx.db);
    expect(totals.feeReceived).toBe(500_000);
    expect(totals.feePaid).toBe(1_000);
  });

  it('adds fees into the actual total on the side each one belongs to', () => {
    receive(100_000_000, { feeBasisPoints: 50 });
    transfer(100_000, { feeBasisPoints: 100 });
    transfer(450_000);

    const { totals } = bankingOverview(ALL_TIME, ctx.db);

    expect(totals.received).toBe(100_000_000);
    expect(totals.transferred).toBe(550_000);
    expect(totals.net).toBe(99_450_000);
    // net + fees earned - fees paid. Written out because getting the paid fee on
    // the wrong side of this is an easy and invisible mistake: it was wrong by
    // twice the fee when this figure was first described.
    expect(totals.netAfterFees).toBe(99_450_000 + 500_000 - 1_000);
  });

  it('reports no fees rather than nothing when none were charged', () => {
    receive(100_000);
    const { totals } = bankingOverview(ALL_TIME, ctx.db);

    expect(totals.feeReceived).toBe(0);
    expect(totals.feePaid).toBe(0);
    expect(totals.netAfterFees).toBe(totals.net);
  });

  it('keeps a deleted movement out of the fee totals', () => {
    const kept = receive(100_000_000, { feeBasisPoints: 50, feeDirection: 'RECEIVE' });
    const removed = receive(100_000_000, { feeBasisPoints: 50, feeDirection: 'RECEIVE' });
    deleteBankTransaction(removed.id, 'Recorded twice', actor, ctx.db);

    const { totals } = bankingOverview(ALL_TIME, ctx.db);
    expect(totals.feeReceived).toBe(500_000);
    expect(kept.feeAmount).toBe(500_000);
  });

  it('leaves the balances alone', () => {
    // What the shop asked for: the fee is recorded beside the movement, not
    // folded into it. 1,000,000 received with a 5,000 fee still moves exactly
    // 1,000,000 into the account. Changing this is a decision about the books,
    // not a detail — so it is pinned here rather than left to drift.
    receive(100_000_000, { feeBasisPoints: 50, feeDirection: 'RECEIVE' });

    const overview = bankingOverview(ALL_TIME, ctx.db);
    const account = overview.accounts.find((a) => a.accountId === kpay)!;

    expect(account.balance).toBe(100_000_000);
    expect(overview.totals.received).toBe(100_000_000);
  });
});

describe('deleting a transaction', () => {
  it('keeps the row and stops it counting', () => {
    const kept = receive(300_000);
    const removed = receive(700_000);

    deleteBankTransaction(removed.id, 'Duplicate entry', actor, ctx.db);

    const visible = listBankTransactions(
      { ...ALL_TIME, includeDeleted: false, page: 0, pageSize: 50 },
      ctx.db,
    );
    expect(visible.rows.map((r) => r.id)).toEqual([kept.id]);
    expect(visible.receiveTotal).toBe(300_000);

    // Still there, with the reason, for anyone asking why a balance changed.
    const all = listBankTransactions(
      { ...ALL_TIME, includeDeleted: true, page: 0, pageSize: 50 },
      ctx.db,
    );
    expect(all.total).toBe(2);
    const deleted = all.rows.find((r) => r.id === removed.id)!;
    expect(deleted.isDeleted).toBe(1);
    expect(deleted.deletedReason).toBe('Duplicate entry');

    const onlyDeleted = listBankTransactions(
      { ...ALL_TIME, includeDeleted: false, deletedOnly: true, page: 0, pageSize: 50 },
      ctx.db,
    );
    expect(onlyDeleted.rows.map((r) => r.id)).toEqual([removed.id]);
  });

  it('takes the amount out of the balance', () => {
    const movement = receive(300_000, { to: kpay });
    expect(balanceOf(kpay)).toBe(300_000);

    deleteBankTransaction(movement.id, 'Never arrived', actor, ctx.db);
    expect(balanceOf(kpay)).toBe(0);
  });

  it('is idempotent', () => {
    const movement = receive(300_000);
    deleteBankTransaction(movement.id, 'First', actor, ctx.db);
    deleteBankTransaction(movement.id, 'Second', actor, ctx.db);

    const all = listBankTransactions(
      { ...ALL_TIME, includeDeleted: true, page: 0, pageSize: 50 },
      ctx.db,
    );
    expect(all.total).toBe(1);
    // The first reason is the one that explains the change; it is not overwritten.
    expect(all.rows[0].deletedReason).toBe('First');
  });

  it('is an administrator-only capability', () => {
    // The channel is gated on this permission, so the role matrix IS the rule.
    expect(roleHasPermission('ADMIN', 'banking.delete')).toBe(true);
    expect(roleHasPermission('MANAGER', 'banking.delete')).toBe(false);
    expect(roleHasPermission('CASHIER', 'banking.delete')).toBe(false);
    // A manager may still record movements.
    expect(roleHasPermission('MANAGER', 'banking.manage')).toBe(true);
    // A cashier may record movements too, but never delete them.
    expect(roleHasPermission('CASHIER', 'banking.manage')).toBe(true);
    expect(roleHasPermission('SALES', 'banking.view')).toBe(false);
  });
});

// -----------------------------------------------------------------------------
// Filtering
// -----------------------------------------------------------------------------

describe('filtering the history', () => {
  beforeEach(() => {
    receive(100_000, { day: businessDay() });
    transfer(40_000, { day: businessDay() });
    receive(700_000, { day: addDays(businessDay(), -1) });
    transfer(250_000, { day: addDays(businessDay(), -10), from: aya });
  });

  it('filters to a single day', () => {
    const today = listBankTransactions(
      { ...TODAY, includeDeleted: false, page: 0, pageSize: 50 },
      ctx.db,
    );
    expect(today.total).toBe(2);
    expect(today.receiveTotal).toBe(100_000);
    expect(today.transferTotal).toBe(40_000);
  });

  it('filters to yesterday', () => {
    const yesterday = addDays(businessDay(), -1);
    const result = listBankTransactions(
      { from: yesterday, to: yesterday, includeDeleted: false, page: 0, pageSize: 50 },
      ctx.db,
    );
    expect(result.total).toBe(1);
    expect(result.receiveTotal).toBe(700_000);
  });

  it('filters by type', () => {
    const transfers = listBankTransactions(
      { ...ALL_TIME, type: 'TRANSFER', includeDeleted: false, page: 0, pageSize: 50 },
      ctx.db,
    );
    expect(transfers.total).toBe(2);
    expect(transfers.receiveTotal).toBe(0);
    expect(transfers.transferTotal).toBe(290_000);
  });

  it('filters by account, matching either side of the movement', () => {
    const onAya = listBankTransactions(
      { ...ALL_TIME, accountId: aya, includeDeleted: false, page: 0, pageSize: 50 },
      ctx.db,
    );
    expect(onAya.total).toBe(1);
    expect(onAya.transferTotal).toBe(250_000);
  });

  it('searches the account name and key as well as the typed names', () => {
    const byKey = listBankTransactions(
      { ...ALL_TIME, search: 'AYAPay', includeDeleted: false, page: 0, pageSize: 50 },
      ctx.db,
    );
    expect(byKey.total).toBe(1);

    const bySupplier = listBankTransactions(
      { ...ALL_TIME, search: 'supplier', includeDeleted: false, page: 0, pageSize: 50 },
      ctx.db,
    );
    expect(bySupplier.total).toBe(2);
  });

  it('pages without changing the totals', () => {
    const firstPage = listBankTransactions(
      { ...ALL_TIME, includeDeleted: false, page: 0, pageSize: 2 },
      ctx.db,
    );
    expect(firstPage.rows).toHaveLength(2);
    expect(firstPage.total).toBe(4);
    // The figures describe the whole filtered set, not the page on screen.
    expect(firstPage.receiveTotal).toBe(800_000);
    expect(firstPage.transferTotal).toBe(290_000);
  });
});

// -----------------------------------------------------------------------------
// Balances
// -----------------------------------------------------------------------------

function balanceOf(accountId: string): number {
  const overview = bankingOverview(ALL_TIME, ctx.db);
  return overview.accounts.find((a) => a.accountId === accountId)!.balance;
}

describe('balances', () => {
  it('is received less transferred, per account', () => {
    receive(1_000_000, { to: kpay });
    receive(500_000, { to: kpay });
    transfer(300_000, { from: kpay });

    const overview = bankingOverview(ALL_TIME, ctx.db);
    const account = overview.accounts.find((a) => a.accountId === kpay)!;

    expect(account.received).toBe(1_500_000);
    expect(account.transferred).toBe(300_000);
    expect(account.net).toBe(1_200_000);
    expect(account.balance).toBe(1_200_000);
    expect(account.count).toBe(3);
  });

  it('treats a transfer as money out even when another registered bank is named', () => {
    receive(1_000_000, { to: kpay });
    transfer(400_000, { from: kpay, to: aya });

    const overview = bankingOverview(ALL_TIME, ctx.db);
    const from = overview.accounts.find((a) => a.accountId === kpay)!;
    const to = overview.accounts.find((a) => a.accountId === aya)!;

    // The type the user chose is what says which way the money went, and it said
    // out. Nothing is credited to the account merely named on the other side —
    // that side is the recipient's provider, not a second account of the shop's.
    expect(from.transferred).toBe(400_000);
    expect(from.balance).toBe(600_000);
    expect(to.received).toBe(0);
    expect(to.balance).toBe(0);
    expect(overview.bankBalance).toBe(600_000);

    expect(overview.totals.count).toBe(2);
    expect(overview.totals.received).toBe(1_000_000);
    expect(overview.totals.transferred).toBe(400_000);
  });

  it('reports the same split as the transaction list, so the two cannot disagree', () => {
    // The bug this pins: the strip at the top summed by DIRECTION while the line
    // under the table summed by TYPE, so two Kpay-to-Kpay rows showed 1,500,000
    // both in and out while the list correctly showed 1,000,000 out, 500,000 in.
    receive(500_000, { to: kpay, from: kpay });
    transfer(1_000_000, { from: kpay, to: kpay });

    const overview = bankingOverview(TODAY, ctx.db);
    const listed = listBankTransactions(
      { ...TODAY, includeDeleted: false, page: 0, pageSize: 50 },
      ctx.db,
    );

    expect(overview.totals.transferred).toBe(1_000_000);
    expect(overview.totals.received).toBe(500_000);
    expect(overview.totals.transferred).toBe(listed.transferTotal);
    expect(overview.totals.received).toBe(listed.receiveTotal);
    expect(overview.totals.count).toBe(listed.total);
  });

  it('adds the per-account money columns up to the totals', () => {
    receive(900_000, { to: kpay });
    receive(300_000, { to: aya });
    transfer(100_000, { from: aya });
    transfer(250_000, { from: kpay, to: aya });

    const overview = bankingOverview(ALL_TIME, ctx.db);
    const sum = (pick: (a: (typeof overview.accounts)[number]) => number) =>
      overview.accounts.reduce((total, account) => total + pick(account), 0);

    expect(sum((a) => a.received)).toBe(overview.totals.received);
    expect(sum((a) => a.transferred)).toBe(overview.totals.transferred);
    expect(sum((a) => a.balance)).toBe(overview.bankBalance);
    expect(overview.totals.net).toBe(overview.totals.received - overview.totals.transferred);
  });

  it('lists every bank movement with a running balance that ends at "In the banks"', () => {
    receive(900_000, { to: kpay });
    receive(300_000, { to: aya });
    transfer(100_000, { from: aya });

    const history = listBankHistory({ page: 0, pageSize: 50 }, ctx.db);
    expect(history.total).toBe(3);
    expect(history.rows[0].balance).toBe(bankingOverview(ALL_TIME, ctx.db).bankBalance);
    expect(history.rows[0].change).toBe(-100_000);
    expect(history.rows.map((r) => r.source)).toEqual(['Transfer', 'Receive', 'Receive']);

    const outOnly = listBankHistory({ page: 0, pageSize: 50, direction: 'OUT' }, ctx.db);
    expect(outOnly.rows).toHaveLength(1);

    // The customer behind each movement, and search by their name.
    expect(history.rows.map((r) => [r.partyRole, r.partyName])).toEqual([
      ['Sent to', 'A supplier'],
      ['Received from', 'A customer'],
      ['Received from', 'A customer'],
    ]);
    expect(listBankHistory({ page: 0, pageSize: 50, search: 'a supplier' }, ctx.db).total).toBe(1);
  });

  it('shows the period figures for the range but the balance for all time', () => {
    receive(800_000, { to: kpay, day: addDays(businessDay(), -5) });
    receive(200_000, { to: kpay, day: businessDay() });

    const today = bankingOverview(TODAY, ctx.db).accounts.find((a) => a.accountId === kpay)!;

    // Only today's movement is in the period...
    expect(today.received).toBe(200_000);
    expect(today.net).toBe(200_000);
    // ...but the account really does hold both. A balance that fell when somebody
    // picked "Today" would read as money going missing.
    expect(today.balance).toBe(1_000_000);
  });

  it('keeps a switched-off account visible while it still holds money', () => {
    receive(600_000, { to: aya });
    saveBankAccount(
      { id: aya, name: 'AYA Bank', key: 'AYAPay', description: undefined, isActive: false },
      actor,
      ctx.db,
    );

    const overview = bankingOverview(ALL_TIME, ctx.db);
    const retired = overview.accounts.find((a) => a.accountId === aya);
    expect(retired?.isActive).toBe(0);
    expect(retired?.balance).toBe(600_000);
    expect(overview.bankBalance).toBe(600_000);
  });

  it('leaves an unused switched-off account out of the strip', () => {
    saveBankAccount(
      { id: aya, name: 'AYA Bank', key: 'AYAPay', description: undefined, isActive: false },
      actor,
      ctx.db,
    );
    expect(bankingOverview(ALL_TIME, ctx.db).accounts.map((a) => a.key)).toEqual(['Kpay']);
  });

  it('reports zeroes rather than nulls for an account with no movements', () => {
    const overview = bankingOverview(TODAY, ctx.db);
    for (const account of overview.accounts) {
      expect(account.received).toBe(0);
      expect(account.transferred).toBe(0);
      expect(account.balance).toBe(0);
    }
    expect(overview.bankBalance).toBe(0);
    // Exhaustive on purpose: a new total added without a zero case is a card
    // that reads "undefined" on the day a shop opens.
    expect(overview.totals).toEqual({
      received: 0,
      transferred: 0,
      net: 0,
      feeReceived: 0,
      feePaid: 0,
      bankCharges: 0,
      netAfterFees: 0,
      count: 0,
    });
  });
});

// -----------------------------------------------------------------------------
// Cash in hand
// -----------------------------------------------------------------------------

describe('registered account balances', () => {
  it('keeps the opening balance once transactions are recorded', () => {
    const shop = saveShopBankAccount(
      { bankAccountId: kpay, accountNumber: '001-22-3333', accountName: 'Green Mobile', balance: 2_000_000, isActive: true },
      actor,
      ctx.db,
    );
    expect(getShopBankAccount(shop.id, ctx.db).balance).toBe(2_000_000);

    transfer(300_000, { otherFees: 1_000 }); // Cash In from this number
    receive(100_000); // Cash Out into this number
    expect(getShopBankAccount(shop.id, ctx.db).balance).toBe(2_000_000 - 301_000 + 100_000);
    // The provider shows the same money.
    expect(bankingOverview(ALL_TIME, ctx.db).accounts.find((a) => a.accountId === kpay)!.balance).toBe(1_799_000);
  });

  it('filters the history by a shop account, matching provider and number on either side', () => {
    const mine = saveShopBankAccount(
      { bankAccountId: kpay, accountNumber: '001-22-3333', accountName: 'Green Mobile', balance: 1_000_000, isActive: true },
      actor,
      ctx.db,
    );
    const other = saveShopBankAccount(
      { bankAccountId: kpay, accountNumber: '999', accountName: 'Other number', balance: 0, isActive: true },
      actor,
      ctx.db,
    );
    transfer(300_000);
    receive(100_000);
    const list = (shopAccountId: string) =>
      listBankTransactions({ ...ALL_TIME, shopAccountId, includeDeleted: false, page: 0, pageSize: 50 }, ctx.db);
    expect(list(mine.id).total).toBe(2);
    expect(list(other.id).total).toBe(0);
  });

  it('takes internal transfer bank charges from the FROM account only', () => {
    const a = saveShopBankAccount(
      { bankAccountId: kpay, accountNumber: '111', accountName: 'Shop A', balance: 1_000_000, isActive: true },
      actor,
      ctx.db,
    );
    const b = saveShopBankAccount(
      { bankAccountId: aya, accountNumber: '222', accountName: 'Shop B', balance: 0, isActive: true },
      actor,
      ctx.db,
    );
    const transfer = createInternalTransfer(
      { fromShopAccountId: a.id, toShopAccountId: b.id, amount: 300_000, bankCharges: 1_000, transferAt: at(), notes: undefined },
      actor,
      ctx.db,
    );
    expect(transfer.bankCharges).toBe(1_000);
    expect(getShopBankAccount(a.id, ctx.db).balance).toBe(699_000);
    expect(getShopBankAccount(b.id, ctx.db).balance).toBe(300_000);
    // The provider totals agree.
    const accounts = bankingOverview(ALL_TIME, ctx.db).accounts;
    expect(accounts.find((x) => x.accountId === kpay)!.balance).toBe(699_000);

    // The amount and the charges together must fit in the balance.
    expect(() =>
      createInternalTransfer(
        { fromShopAccountId: a.id, toShopAccountId: b.id, amount: 699_000, bankCharges: 1, transferAt: at(), notes: undefined },
        actor,
        ctx.db,
      ),
    ).toThrow(/including the bank charges/);
  });

  it('upgrading keeps every balance the screen showed before', () => {
    // Recreate what the old code left behind: openings written into the stored
    // balance, internal transfers added to it as well.
    const a = saveShopBankAccount(
      { bankAccountId: kpay, accountNumber: '001-22-3333', accountName: 'Green Mobile', balance: 2_000_000, isActive: true },
      actor,
      ctx.db,
    );
    const b = saveShopBankAccount(
      { bankAccountId: kpay, accountNumber: '777', accountName: 'Green Mobile 2', balance: 500_000, isActive: true },
      actor,
      ctx.db,
    );
    createInternalTransfer(
      { fromShopAccountId: a.id, toShopAccountId: b.id, amount: 200_000, transferAt: at(), notes: undefined },
      actor,
      ctx.db,
    );
    const setStored = ctx.db.prepare(`UPDATE "ShopBankAccount" SET balance = ? WHERE id = ?`);
    setStored.run(1_800_000, a.id);
    setStored.run(700_000, b.id);
    transfer(300_000, { otherFees: 1_000 }); // from A's number

    // Old screen: A had transactions, so only movements counted (opening lost):
    // -300,000 - 200,000. B had none, so its stored figure: 700,000.
    ctx.db.exec(
      fs.readFileSync(path.join(MIGRATIONS_DIR, '0013_shop_account_opening_balance', 'migration.sql'), 'utf8'),
    );
    expect(getShopBankAccount(a.id, ctx.db).balance).toBe(-500_000);
    expect(getShopBankAccount(b.id, ctx.db).balance).toBe(700_000);
  });
});

describe('cash in hand history', () => {
  it('lists every change newest first, with its source, in/out and balance after', () => {
    emptyTill();
    saveCashCount({ amount: 1_000_000, notes: 'Morning till' }, actor, ctx.db);
    const cashIn = transfer(300_000); // customer hands over 300,000
    receive(100_000, { feeBasisPoints: 100 }); // we give 99,000 cash
    deleteBankTransaction(cashIn.id, 'Wrong account', actor, ctx.db);

    const { rows, total } = listCashHistory({ page: 0, pageSize: 50 }, ctx.db);
    expect(total).toBe(4);
    expect(rows.map((r) => [r.source, r.change, r.balance])).toEqual([
      ['Reversal', -300_000, 901_000],
      ['Cash Out', -99_000, 1_201_000],
      ['Cash In', 300_000, 1_300_000],
      ['Cash count', 1_000_000, 1_000_000],
    ]);
    expect(rows[3].notes).toBe('Morning till');
    expect(rows[0].notes).toContain('Wrong account');
    expect(rows[0].countedByName).toBe('Owner');
  });

  it('names the customer and account behind each cash in and out', () => {
    emptyTill();
    saveCashCount({ amount: 1_000_000, notes: 'Morning till' }, actor, ctx.db);
    const cashIn = transfer(300_000, { toName: 'Ko Aung' });
    receive(100_000, { fromName: 'Ma Hla' });
    deleteBankTransaction(cashIn.id, 'Wrong account', actor, ctx.db);

    const parties = listCashHistory({ page: 0, pageSize: 50 }, ctx.db).rows.map((r) => [
      r.partyRole,
      r.partyName,
      r.partyAccount,
    ]);
    expect(parties).toEqual([
      ['Sent to', 'Ko Aung', '09-333-4444'],
      ['Received from', 'Ma Hla', '09-111-2222'],
      ['Sent to', 'Ko Aung', '09-333-4444'],
      [null, null, null],
    ]);

    const search = (s: string) =>
      listCashHistory({ page: 0, pageSize: 50, search: s }, ctx.db).rows.map((r) => r.source);
    expect(search('ma hla')).toEqual(['Cash Out']);
    expect(search('Ko Aung')).toEqual(['Reversal', 'Cash In']);
  });

  it('filters by source, in/out, day and search, keeping each balance as it really was', () => {
    emptyTill();
    saveCashCount({ amount: 1_000_000, notes: 'Morning till' }, actor, ctx.db);
    transfer(300_000);
    receive(100_000, { feeBasisPoints: 100 });

    const list = (q: Parameters<typeof listCashHistory>[0]) => listCashHistory(q, ctx.db);
    const base = { page: 0, pageSize: 50 };

    const out = list({ ...base, direction: 'OUT' });
    expect(out.total).toBe(1);
    expect(out.rows.map((r) => [r.source, r.change, r.balance])).toEqual([['Cash Out', -99_000, 1_201_000]]);
    expect(out.sources).toEqual(expect.arrayContaining(['Cash count', 'Cash In', 'Cash Out']));

    expect(list({ ...base, direction: 'IN' }).rows.map((r) => r.source)).toEqual(['Cash In', 'Cash count']);
    expect(list({ ...base, source: 'Cash In' }).rows.map((r) => r.balance)).toEqual([1_300_000]);
    expect(list({ ...base, search: 'morning' }).rows.map((r) => r.source)).toEqual(['Cash count']);
    expect(list({ ...base, from: '2000-01-01', to: '2000-01-02' }).total).toBe(0);
  });

  it('labels entries recorded before sources were kept', () => {
    emptyTill();
    const insert = ctx.db.prepare(
      `INSERT INTO "CashCount" (id, amount, countedAt, countedDay, source, notes, createdBy, createdAt)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`,
    );
    const now = new Date().toISOString();
    insert.run('old-1', 500, now, businessDay(), 'Receive (Cash Out) · BNK-1', actor.id, now);
    insert.run('old-2', 400, now, businessDay(), 'Shop Advance Repayment · SET-1 (ADV-1)', actor.id, now);
    insert.run('old-3', 300, now, businessDay(), 'Counted after lunch', actor.id, now);
    // The column already exists here; run the migration's backfill only.
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, '0015_cash_count_source', 'migration.sql'), 'utf8');
    ctx.db.exec(sql.slice(sql.indexOf('UPDATE "CashCount"')));

    const sources = listCashHistory({ page: 0, pageSize: 50 }, ctx.db).rows.map((r) => r.source);
    expect(sources).toEqual(['Cash count', 'Shop advance repayment', 'Cash Out']);
  });
});

describe('cash in hand', () => {
  it('distinguishes "never counted" from "counted zero"', () => {
    emptyTill();
    const before = cashInHand(ctx.db);
    expect(before.recorded).toBe(false);
    expect(before.amount).toBe(0);

    saveCashCount({ amount: 0, notes: 'Emptied the till' }, actor, ctx.db);

    const after = cashInHand(ctx.db);
    expect(after.recorded).toBe(true);
    expect(after.amount).toBe(0);
  });

  it('keeps the latest count and who took it', () => {
    saveCashCount({ amount: 450_000, notes: undefined }, actor, ctx.db);
    const latest = saveCashCount({ amount: 380_000, notes: 'After paying the courier' }, actor, ctx.db);

    expect(latest.amount).toBe(380_000);
    expect(latest.countedByName).toBe('Owner');
    expect(latest.notes).toBe('After paying the courier');
    expect(cashInHand(ctx.db).amount).toBe(380_000);
  });

  it('keeps every count, so the figure has a history', () => {
    emptyTill();
    saveCashCount({ amount: 100_000, notes: undefined }, actor, ctx.db);
    saveCashCount({ amount: 200_000, notes: undefined }, actor, ctx.db);

    const counts = ctx.db.prepare(`SELECT COUNT(*) AS n FROM "CashCount"`).get() as { n: number };
    expect(counts.n).toBe(2);
  });

  it('records the count against the shop’s own business day', () => {
    emptyTill();
    saveCashCount({ amount: 100_000, notes: undefined }, actor, ctx.db);
    const row = ctx.db.prepare(`SELECT countedDay FROM "CashCount"`).get() as { countedDay: string };
    // Not the UTC date: a count taken at 8pm belongs to that evening.
    expect(row.countedDay).toBe(businessDay());
  });

  it('travels on the overview, so the screen needs one call', () => {
    saveCashCount({ amount: 275_000, notes: undefined }, actor, ctx.db);
    expect(bankingOverview(TODAY, ctx.db).cashInHand.amount).toBe(275_000);
  });

  it('Account Receive (Cash Out) + Fee Received: actual is amount - fee and subtracts from cash in hand', () => {
    saveCashCount({ amount: 1_000_000, notes: 'Morning till' }, actor, ctx.db);
    // Amount: 500,000, Fee Received: 2,500 (50 bps) -> Actual: 497,500
    receive(500_000, { feeBasisPoints: 50, feeDirection: 'RECEIVE' });
    expect(cashInHand(ctx.db).amount).toBe(502_500); // 1,000,000 - 497,500
  });

  it('Cash Out with the fee already included: the fee is the part above the cash', () => {
    saveCashCount({ amount: 1_000_000, notes: 'Morning till' }, actor, ctx.db);
    // Customer wants 500,000 at 0.5% and sends 502,500.
    const row = receive(502_500, { feeBasisPoints: 50, feeIncluded: true });
    expect(row.feeAmount).toBe(2_500);
    expect(cashInHand(ctx.db).amount).toBe(500_000); // 1,000,000 - 500,000 cash given
    // The whole 502,500 arrived in the account.
    expect(bankingOverview(ALL_TIME, ctx.db).accounts.find((a) => a.accountId === kpay)!.balance).toBe(502_500);
  });

  it('refuses "fee included" on a Cash In', () => {
    const parsed = zCreateBankTransaction.safeParse({
      type: 'TRANSFER',
      transactionAt: at(),
      fromAccountId: kpay,
      fromAccountNumber: '001',
      fromName: 'Shop',
      toAccountNumber: '002',
      toName: 'Customer',
      amount: 1_000,
      feeIncluded: true,
    });
    expect(parsed.success).toBe(false);
  });

  it('Account Transfer (Cash In) + Fee Pay: actual is amount - fee and adds to cash in hand', () => {
    saveCashCount({ amount: 500_000, notes: 'Morning till' }, actor, ctx.db);
    // Amount: 1,000,000, Fee Pay: 1,000 (10 bps) -> Actual: 999,000
    transfer(1_000_000, { feeBasisPoints: 10, feeDirection: 'PAY' });
    expect(cashInHand(ctx.db).amount).toBe(1_499_000); // 500,000 + 999,000
  });

  it('Cash In bank charges come out of our account, not the cash', () => {
    saveCashCount({ amount: 500_000, notes: 'Morning till' }, actor, ctx.db);
    transfer(1_000_000, { otherFees: 5_000 });
    expect(cashInHand(ctx.db).amount).toBe(1_500_000); // customer paid the full 1,000,000
    expect(bankingOverview(ALL_TIME, ctx.db).accounts.find((a) => a.accountId === kpay)!.balance).toBe(-1_005_000);
  });

  it('reverses cash in hand adjustment when an ordinary transaction is deleted', () => {
    saveCashCount({ amount: 500_000, notes: 'Morning till' }, actor, ctx.db);
    const movement = transfer(1_000_000, { feeBasisPoints: 10 });
    expect(cashInHand(ctx.db).amount).toBe(1_499_000);
    deleteBankTransaction(movement.id, 'Entered by mistake', actor, ctx.db);
    expect(cashInHand(ctx.db).amount).toBe(500_000);
  });
});

// -----------------------------------------------------------------------------
// In the banks / bank balances
// -----------------------------------------------------------------------------

describe('editing in the banks / bank balances', () => {
  it('increases an account balance by creating a receive adjustment and updates overview bankBalance without touching cash in hand', () => {
    saveCashCount({ amount: 500_000, notes: 'Morning till' }, actor, ctx.db);
    expect(cashInHand(ctx.db).amount).toBe(500_000);
    expect(bankingOverview(TODAY, ctx.db).bankBalance).toBe(0);

    const res = saveBankBalances(
      { balances: [{ accountId: kpay, balance: 350_000 }], notes: 'Opening bank balance' },
      actor,
      ctx.db,
    );
    expect(res.count).toBe(1);

    const overview = bankingOverview(TODAY, ctx.db);
    expect(overview.bankBalance).toBe(350_000);
    const kpayPos = overview.accounts.find((a) => a.accountId === kpay);
    expect(kpayPos?.balance).toBe(350_000);

    // Cash in hand is untouched!
    expect(cashInHand(ctx.db).amount).toBe(500_000);
  });

  it('decreases an account balance by creating a transfer adjustment without touching cash in hand', () => {
    saveBankBalances(
      { balances: [{ accountId: kpay, balance: 500_000 }] },
      actor,
      ctx.db,
    );
    expect(bankingOverview(TODAY, ctx.db).bankBalance).toBe(500_000);

    saveCashCount({ amount: 200_000, notes: undefined }, actor, ctx.db);

    const res = saveBankBalances(
      { balances: [{ accountId: kpay, balance: 300_000 }] },
      actor,
      ctx.db,
    );
    expect(res.count).toBe(1);

    const overview = bankingOverview(TODAY, ctx.db);
    expect(overview.bankBalance).toBe(300_000);
    const kpayPos = overview.accounts.find((a) => a.accountId === kpay);
    expect(kpayPos?.balance).toBe(300_000);

    // Cash in hand is untouched!
    expect(cashInHand(ctx.db).amount).toBe(200_000);
  });

  it('updates multiple accounts in a single call', () => {
    const res = saveBankBalances(
      {
        balances: [
          { accountId: kpay, balance: 400_000 },
          { accountId: aya, balance: 600_000 },
        ],
      },
      actor,
      ctx.db,
    );
    expect(res.count).toBe(2);

    const overview = bankingOverview(TODAY, ctx.db);
    expect(overview.bankBalance).toBe(1_000_000);
    expect(overview.accounts.find((a) => a.accountId === kpay)?.balance).toBe(400_000);
    expect(overview.accounts.find((a) => a.accountId === aya)?.balance).toBe(600_000);
  });

  it('skips accounts with zero delta', () => {
    saveBankBalances({ balances: [{ accountId: kpay, balance: 250_000 }] }, actor, ctx.db);
    const res = saveBankBalances(
      {
        balances: [
          { accountId: kpay, balance: 250_000 },
          { accountId: aya, balance: 100_000 },
        ],
      },
      actor,
      ctx.db,
    );
    expect(res.count).toBe(1);
    expect(bankingOverview(TODAY, ctx.db).bankBalance).toBe(350_000);
  });

  it('refuses to adjust a switched-off account', () => {
    saveBankAccount(
      { id: aya, name: 'AYA Bank', key: 'AYAPay', description: undefined, isActive: false },
      actor,
      ctx.db,
    );

    const error = captureError(() =>
      saveBankBalances({ balances: [{ accountId: aya, balance: 100_000 }] }, actor, ctx.db),
    );
    expect(error.code).toBe('INVALID_STATE');
    expect(error.message).toContain('switched off');
  });
});

// -----------------------------------------------------------------------------
// Audit
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// Customer advances
// -----------------------------------------------------------------------------

describe('customer advances', () => {
  /** A customer's money arriving into the shop's Kpay, to collect later. */
  function openAdvance(
    amount: number,
    overrides: Partial<{
      day: string;
      time: string;
      feeBasisPoints: number;
      otherFees: number;
      feeDirection: BankFeeDirection;
      customer: string;
    }> = {},
  ) {
    return openBankAdvance(
      {
        transactionAt: at(overrides.day, overrides.time),
        fromAccountId: undefined,
        fromAccountNumber: '09-555-0001',
        fromName: overrides.customer ?? 'U Aung',
        toAccountId: kpay,
        toAccountNumber: '001-22-3333',
        toName: 'Green Mobile',
        amount,
        feeBasisPoints: overrides.feeBasisPoints ?? 0,
        otherFees: overrides.otherFees ?? 0,
        feeDirection: overrides.feeDirection ?? 'RECEIVE',
        notes: undefined,
      },
      actor,
      ctx.db,
    );
  }

  /** Paying some of it back out of the shop's Kpay to the customer. */
  function withdraw(
    advanceId: string,
    amount: number,
    overrides: Partial<{ day: string; time: string; feeBasisPoints: number; otherFees: number }> = {},
  ) {
    return withdrawFromBankAdvance(
      {
        advanceId,
        transactionAt: at(overrides.day, overrides.time),
        fromAccountId: kpay,
        fromAccountNumber: '001-22-3333',
        fromName: 'Green Mobile',
        toAccountId: undefined,
        toAccountNumber: '09-555-0001',
        toName: 'U Aung',
        amount,
        feeBasisPoints: overrides.feeBasisPoints ?? 0,
        otherFees: overrides.otherFees ?? 0,
        feeDirection: 'RECEIVE',
        notes: undefined,
      },
      actor,
      ctx.db,
    );
  }

  const MILLION = 100_000_000; // 1,000,000.00 in minor units

  it('sends the customer the amount less our fee; bank charges come off our account', () => {
    const opened = openAdvance(MILLION);
    const after = withdraw(opened.id, MILLION, { feeBasisPoints: 50, otherFees: 1_000 });

    expect(after.advance.remaining).toBe(0);
    expect(after.withdrawals[0].feeDirection).toBe('RECEIVE');
    // +1,000,000 in, then 995,000 sent and 10.00 of bank charges out.
    const balance = bankingOverview(ALL_TIME, ctx.db).accounts.find((a) => a.accountId === kpay)!.balance;
    expect(balance).toBe(MILLION - (MILLION - 500_000) - 1_000);
  });

  it('pays a cash withdrawal from the drawer as the amount less our fee, and undoes it on delete', () => {
    saveCashCount({ amount: 2 * MILLION, notes: undefined }, actor, ctx.db);
    const opened = openAdvance(MILLION);
    const after = withdrawFromBankAdvance(
      {
        advanceId: opened.id,
        transactionAt: at(),
        withdrawalMethod: 'cash',
        fromAccountNumber: '-',
        fromName: 'Cash in hand',
        toAccountNumber: '',
        toName: 'U Aung',
        amount: MILLION,
        feeBasisPoints: 50,
        otherFees: 0,
        // Sent the wrong way on purpose: a withdrawal fee is always the shop's.
        feeDirection: 'PAY',
        notes: undefined,
      },
      actor,
      ctx.db,
    );
    expect(after.withdrawals[0].feeDirection).toBe('RECEIVE');
    expect(cashInHand(ctx.db).amount).toBe(2 * MILLION - (MILLION - 500_000));

    deleteBankTransaction(after.withdrawals[0].id, 'Wrong amount', actor, ctx.db);
    expect(cashInHand(ctx.db).amount).toBe(2 * MILLION);
  });

  it('follows the shop’s own example: 3,000,000 in, 1,000,000 out, then the rest', () => {
    // 03/10/2026: the customer transfers 3,000,000 in.
    const opened = openAdvance(3 * MILLION, { day: '2026-10-03' });
    expect(opened.amount).toBe(3 * MILLION);
    expect(opened.remaining).toBe(3 * MILLION);
    expect(opened.status).toBe('OPEN');
    expect(opened.type).toBe('RECEIVE');
    expect(opened.advanceRole).toBe('DEPOSIT');

    // 10/10/2026: collects 1,000,000. Two million left.
    const partly = withdraw(opened.id, MILLION, { day: '2026-10-10' });
    expect(partly.advance.withdrawn).toBe(MILLION);
    expect(partly.advance.remaining).toBe(2 * MILLION);
    expect(partly.advance.status).toBe('OPEN');
    expect(partly.withdrawals).toHaveLength(1);
    expect(partly.withdrawals[0].type).toBe('TRANSFER');
    expect(partly.withdrawals[0].advanceDepositId).toBe(opened.id);

    // Another day: the remaining 2,000,000. Nothing left, and settled.
    const done = withdraw(opened.id, 2 * MILLION, { day: '2026-10-15' });
    expect(done.advance.remaining).toBe(0);
    expect(done.advance.status).toBe('SETTLED');
    expect(done.advance.withdrawalCount).toBe(2);
  });

  it('receives more on the same advance, and withdraws across every receipt at once', () => {
    const opened = openAdvance(MILLION, { day: '2026-10-03' });
    const more = (amount: number, day: string) =>
      openBankAdvance(
        {
          advanceId: opened.id,
          transactionAt: at(day),
          fromAccountNumber: '09-555-0001',
          fromName: 'U Aung',
          toAccountId: kpay,
          toAccountNumber: '001-22-3333',
          toName: 'Green Mobile',
          amount,
        },
        actor,
        ctx.db,
      );

    // Before the advance itself is refused.
    expect(captureError(() => more(MILLION, '2026-10-01')).code).toBe('VALIDATION');
    const added = more(2 * MILLION, '2026-10-05');
    expect(added.id).toBe(opened.id);
    expect(added).toMatchObject({ amount: MILLION, received: 3 * MILLION, remaining: 3 * MILLION });
    // Still one advance in the list, holding all of it.
    const listed = listBankAdvances({ page: 0, pageSize: 50 }, ctx.db);
    expect(listed.total).toBe(1);
    expect(listed.heldTotal).toBe(3 * MILLION);

    // One withdrawal takes more than the first deposit alone.
    const done = withdraw(opened.id, 2.5 * MILLION, { day: '2026-10-06' });
    expect(done.advance.remaining).toBe(0.5 * MILLION);
    expect(done.topUps).toHaveLength(1);
    const topUpId = done.topUps[0]!.id;

    // The extra receipt is in use, so it cannot go; nor can the first deposit while it exists.
    expect(captureError(() => deleteBankTransaction(topUpId, 'x', actor, ctx.db)).code).toBe('INVALID_STATE');
    deleteBankTransaction(done.withdrawals[0]!.id, 'Wrong amount', actor, ctx.db);
    expect(captureError(() => deleteBankTransaction(opened.id, 'x', actor, ctx.db)).code).toBe('INVALID_STATE');
    deleteBankTransaction(topUpId, 'Wrong customer', actor, ctx.db);
    expect(getBankAdvance(opened.id, ctx.db).advance.remaining).toBe(MILLION);

    // Net position history counts the advance once, with its receipts.
    const [day] = dailyPositionHistory({ from: '2026-10-05', to: '2026-10-05' }, ctx.db);
    expect(day!.customerAdvanceHeld).toBe(MILLION);
  });

  it('supports withdrawal in cash without an account number, and saves to the database', () => {
    const opened = openAdvance(MILLION, { day: '2026-10-10' });
    const withdrawn = withdrawFromBankAdvance(
      {
        advanceId: opened.id,
        transactionAt: at('2026-10-10', '15:00'),
        fromAccountId: kpay,
        fromAccountNumber: '001-22-3333',
        fromName: 'Green Mobile',
        toAccountId: undefined,
        toAccountNumber: '',
        toName: 'Cash',
        amount: 500_000,
        feeBasisPoints: 0,
        otherFees: 0,
        feeDirection: 'RECEIVE',
        notes: 'Cash withdrawal',
      },
      actor,
      ctx.db,
    );

    expect(withdrawn.advance.remaining).toBe(MILLION - 500_000);
    expect(withdrawn.withdrawals).toHaveLength(1);
    const w = withdrawn.withdrawals[0];
    expect(w.toName).toBe('Cash');
    expect(w.toAccountNumber).toBeNull();
    expect(w.toAccountId).toBeNull();
    expect(w.fromAccountId).toBeNull();

    // Verify row in database directly
    const row = ctx.db
      .prepare('SELECT toAccountId, toAccountNumber, toName, fromAccountId FROM "BankTransaction" WHERE id = ?')
      .get(w.id) as { toAccountId: string | null; toAccountNumber: string | null; toName: string | null; fromAccountId: string | null };
    expect(row.toAccountId).toBeNull();
    expect(row.toAccountNumber).toBeNull();
    expect(row.toName).toBe('Cash');
    expect(row.fromAccountId).toBeNull();
  });

  it('when user withdraws Cash from advance, minuses that amount from Cash in hand and leaves In the banks untouched', () => {
    saveCashCount({ amount: MILLION, notes: 'Morning till' }, actor, ctx.db);
    expect(cashInHand(ctx.db).amount).toBe(MILLION);

    const opened = openAdvance(MILLION, { day: '2026-10-10' }); // 1,000,000 received into kpay
    expect(bankingOverview(ALL_TIME, ctx.db).bankBalance).toBe(MILLION);
    expect(cashInHand(ctx.db).amount).toBe(MILLION);

    const withdrawn = withdrawFromBankAdvance(
      {
        advanceId: opened.id,
        transactionAt: at('2026-10-10', '15:00'),
        fromAccountNumber: '-',
        fromName: 'Cash in hand',
        toAccountNumber: '',
        toName: 'Cash',
        amount: 30_000_000,
        feeBasisPoints: 0,
        otherFees: 0,
        feeDirection: 'RECEIVE',
        withdrawalMethod: 'cash',
      },
      actor,
      ctx.db,
    );

    expect(withdrawn.advance.remaining).toBe(70_000_000);
    // Cash in hand is reduced by 300,000 (30_000_000 minor units)!
    expect(cashInHand(ctx.db).amount).toBe(70_000_000);
    // In the banks is NOT reduced! It still holds the 1,000,000 deposited.
    expect(bankingOverview(ALL_TIME, ctx.db).bankBalance).toBe(MILLION);

    // Deleting the cash withdrawal restores Cash in hand!
    deleteBankTransaction(withdrawn.withdrawals[0].id, 'Mistake', actor, ctx.db);
    expect(cashInHand(ctx.db).amount).toBe(MILLION);
    expect(bankingOverview(ALL_TIME, ctx.db).bankBalance).toBe(MILLION);
  });

  it('when user withdraws from Account from advance, minuses that amount from In the banks and leaves Cash in hand untouched', () => {
    saveCashCount({ amount: MILLION, notes: 'Morning till' }, actor, ctx.db);
    expect(cashInHand(ctx.db).amount).toBe(MILLION);

    const opened = openAdvance(MILLION, { day: '2026-10-10' }); // 1,000,000 received into kpay
    expect(bankingOverview(ALL_TIME, ctx.db).bankBalance).toBe(MILLION);

    const withdrawn = withdrawFromBankAdvance(
      {
        advanceId: opened.id,
        transactionAt: at('2026-10-10', '15:00'),
        fromAccountId: kpay,
        fromAccountNumber: '001-22-3333',
        fromName: 'Green Mobile',
        toName: 'Daw Nu',
        toAccountNumber: '09-999-8888',
        amount: 40_000_000,
        feeBasisPoints: 0,
        otherFees: 0,
        feeDirection: 'RECEIVE',
        withdrawalMethod: 'account',
      },
      actor,
      ctx.db,
    );

    expect(withdrawn.advance.remaining).toBe(60_000_000);
    // In the banks is reduced by 400,000 (40_000_000 minor units)!
    expect(bankingOverview(ALL_TIME, ctx.db).bankBalance).toBe(60_000_000);
    // Cash in hand is NOT reduced!
    expect(cashInHand(ctx.db).amount).toBe(MILLION);

    // Deleting the account withdrawal restores In the banks!
    deleteBankTransaction(withdrawn.withdrawals[0].id, 'Mistake', actor, ctx.db);
    expect(bankingOverview(ALL_TIME, ctx.db).bankBalance).toBe(MILLION);
    expect(cashInHand(ctx.db).amount).toBe(MILLION);
  });

  it('enters old advances (customer and shop) without moving any money, also when deleted', () => {
    const cash = cashInHand(ctx.db).amount;
    const bank = bankingOverview(ALL_TIME, ctx.db).bankBalance;

    const customer = openBankAdvance(
      { transactionAt: at('2026-01-01', '09:00'), fromName: 'Sunil', amount: 138_320_000, toName: 'Old record', depositMethod: 'old' },
      actor,
      ctx.db,
    );
    // More than the till holds: an old record takes nothing from it.
    const shop = createShopAdvance(
      { fromType: 'OLD', toType: 'CASH', recipientName: 'Narray', amount: cash + 36_872_500, advanceAt: at('2026-01-01', '09:00') },
      actor,
      ctx.db,
    );
    expect([customer.remaining, customer.toName, shop.fromType, shop.remaining]).toEqual([138_320_000, 'Old record', 'OLD', cash + 36_872_500]);
    expect([cashInHand(ctx.db).amount, bankingOverview(ALL_TIME, ctx.db).bankBalance]).toEqual([cash, bank]);

    deleteBankTransaction(customer.id, 'Typo', actor, ctx.db);
    deleteShopAdvance(shop.id, 'Typo', actor, ctx.db);
    expect([cashInHand(ctx.db).amount, bankingOverview(ALL_TIME, ctx.db).bankBalance]).toEqual([cash, bank]);
  });

  it('opens a customer advance in cash, adding to cash in hand and leaving bank balance untouched', () => {
    saveCashCount({ amount: 500_000, notes: 'Morning drawer' }, actor, ctx.db);
    expect(cashInHand(ctx.db).amount).toBe(500_000);
    expect(bankingOverview(ALL_TIME, ctx.db).bankBalance).toBe(0);

    const opened = openBankAdvance(
      {
        transactionAt: at('2026-10-10', '10:00'),
        fromName: 'Ko Hla',
        fromAccountNumber: '-',
        amount: 300_000,
        toName: 'Cash in hand',
        toAccountNumber: '-',
        depositMethod: 'cash',
        notes: 'Customer left cash advance',
      },
      actor,
      ctx.db,
    );

    expect(opened.amount).toBe(300_000);
    expect(opened.remaining).toBe(300_000);
    expect(opened.status).toBe('OPEN');
    expect(opened.toName).toBe('Cash in hand');

    // Cash in hand is increased by 300,000!
    expect(cashInHand(ctx.db).amount).toBe(800_000);
    // Bank balance is NOT changed!
    expect(bankingOverview(ALL_TIME, ctx.db).bankBalance).toBe(0);

    // Withdrawing cash reduces cash in hand
    const withdrawn = withdrawFromBankAdvance(
      {
        advanceId: opened.id,
        transactionAt: at('2026-10-10', '14:00'),
        amount: 100_000,
        withdrawalMethod: 'cash',
        toName: 'Cash',
      },
      actor,
      ctx.db,
    );
    expect(withdrawn.advance.remaining).toBe(200_000);
    expect(cashInHand(ctx.db).amount).toBe(700_000);

    // Deleting the cash advance deposit restores cash in hand!
    deleteBankTransaction(withdrawn.withdrawals[0].id, 'Mistake', actor, ctx.db);
    expect(cashInHand(ctx.db).amount).toBe(800_000);

    deleteBankTransaction(opened.id, 'Wrong advance', actor, ctx.db);
    expect(cashInHand(ctx.db).amount).toBe(500_000);
  });

  it('supports withdrawal to an account and saves the account details in the database', () => {
    const opened = openAdvance(MILLION, { day: '2026-10-10' });
    const withdrawn = withdrawFromBankAdvance(
      {
        advanceId: opened.id,
        transactionAt: at('2026-10-10', '16:00'),
        fromAccountId: kpay,
        fromAccountNumber: '001-22-3333',
        fromName: 'Green Mobile',
        toAccountId: undefined,
        toAccountNumber: '09-999-8888',
        toName: 'Daw Nu',
        amount: 400_000,
        feeBasisPoints: 0,
        otherFees: 0,
        feeDirection: 'RECEIVE',
        notes: 'Account transfer',
      },
      actor,
      ctx.db,
    );

    expect(withdrawn.advance.remaining).toBe(MILLION - 400_000);
    expect(withdrawn.withdrawals).toHaveLength(1);
    const w = withdrawn.withdrawals[0];
    expect(w.toName).toBe('Daw Nu');
    expect(w.toAccountNumber).toBe('09-999-8888');

    // Verify row in database directly
    const row = ctx.db
      .prepare('SELECT toAccountId, toAccountNumber, toName FROM "BankTransaction" WHERE id = ?')
      .get(w.id) as { toAccountId: string | null; toAccountNumber: string | null; toName: string | null };
    expect(row.toAccountNumber).toBe('09-999-8888');
    expect(row.toName).toBe('Daw Nu');
  });

  it('refuses to pay out more than is left', () => {
    const opened = openAdvance(3 * MILLION);
    withdraw(opened.id, MILLION);

    const tooMuch = captureError(() => withdraw(opened.id, 2 * MILLION + 1));
    expect(tooMuch.code).toBe('VALIDATION');
    expect(tooMuch.message).toContain('2,000,000.00');
    // And nothing was written by the refused attempt.
    expect(getBankAdvance(opened.id, ctx.db).advance.remaining).toBe(2 * MILLION);
  });

  it('refuses any withdrawal once settled', () => {
    const opened = openAdvance(MILLION);
    withdraw(opened.id, MILLION);
    expect(captureError(() => withdraw(opened.id, 1)).code).toBe('INVALID_STATE');
  });

  it('refuses a withdrawal dated before the deposit', () => {
    const opened = openAdvance(MILLION, { day: '2026-10-10', time: '12:00' });
    expect(
      captureError(() => withdraw(opened.id, 1_000, { day: '2026-10-09' })).code,
    ).toBe('VALIDATION');
    // Later the same day is fine.
    expect(withdraw(opened.id, 1_000, { day: '2026-10-10', time: '15:00' }).advance.withdrawn).toBe(
      1_000,
    );
  });

  it('only draws on an advance, never on an ordinary receipt', () => {
    const ordinary = receive(MILLION);
    expect(captureError(() => withdraw(ordinary.id, 1_000)).code).toBe('INVALID_STATE');
  });

  it('puts the money back when a withdrawal is deleted', () => {
    const opened = openAdvance(MILLION);
    const after = withdraw(opened.id, MILLION);
    expect(after.advance.status).toBe('SETTLED');

    deleteBankTransaction(after.withdrawals[0].id, 'Entered on the wrong advance', actor, ctx.db);

    const restored = getBankAdvance(opened.id, ctx.db);
    expect(restored.advance.remaining).toBe(MILLION);
    expect(restored.advance.status).toBe('OPEN');
    // Still listed for checking, but flagged and no longer taking anything off.
    expect(restored.withdrawals.map((w) => w.isDeleted)).toEqual([1]);
  });

  it('will not delete a deposit that withdrawals still draw on', () => {
    const opened = openAdvance(MILLION);
    withdraw(opened.id, 1_000);

    const refused = captureError(() =>
      deleteBankTransaction(opened.id, 'Mistake', actor, ctx.db),
    );
    expect(refused.code).toBe('INVALID_STATE');
    expect(refused.message).toContain('withdrawal');
  });

  it('can delete a deposit nothing has been drawn from, and the advance goes with it', () => {
    const opened = openAdvance(MILLION);
    deleteBankTransaction(opened.id, 'Recorded twice', actor, ctx.db);

    // Still readable for checking, but flagged and out of every list and total.
    expect(getBankAdvance(opened.id, ctx.db).advance.isDeleted).toBe(1);
    const listed = listBankAdvances({ page: 0, pageSize: 50 }, ctx.db);
    expect(listed.rows.map((r) => r.id)).not.toContain(opened.id);
    expect(listed.heldTotal).toBe(0);
    expect(
      listBankAdvances({ includeDeleted: true, page: 0, pageSize: 50 }, ctx.db).rows.map((r) => r.id),
    ).toContain(opened.id);
    expect(
      listBankAdvances({ status: 'DELETED', page: 0, pageSize: 50 }, ctx.db).rows.map((r) => r.id),
    ).toEqual([opened.id]);
  });

  it('tracks what is owed on the amount, never on the fee', () => {
    // A 0.5% fee on the way in is the shop's income. The customer still has
    // 3,000,000 to collect — not 3,015,000, and not 2,985,000.
    const opened = openAdvance(3 * MILLION, { feeBasisPoints: 50, feeDirection: 'RECEIVE' });
    expect(opened.feeAmount).toBe(1_500_000);
    expect(opened.remaining).toBe(3 * MILLION);

    // A fee on a withdrawal does not take more off what is owed either.
    const after = withdraw(opened.id, MILLION, { feeBasisPoints: 100 });
    expect(after.withdrawals[0].feeAmount).toBe(1_000_000);
    expect(after.advance.remaining).toBe(2 * MILLION);
  });

  it('counts advance and shop advance fees in the fee totals', () => {
    // Customer advance: 0.5% on the 3,000,000 deposit, 1% kept on a 1,000,000 withdrawal.
    const opened = openAdvance(3 * MILLION, { feeBasisPoints: 50, feeDirection: 'RECEIVE' });
    withdraw(opened.id, MILLION, { feeBasisPoints: 100 });

    // Shop advance: repaid in cash (we pay 1%) and by transfer (we receive 2%).
    saveCashCount({ amount: 500_000, notes: undefined }, actor, ctx.db);
    const shop = saveShopBankAccount(
      { bankAccountId: kpay, accountNumber: '777', accountName: 'Shop', isActive: true },
      actor,
      ctx.db,
    );
    const adv = createShopAdvance(
      { fromType: 'CASH', toType: 'CASH', recipientName: 'Ko Tun', amount: 200_000, advanceAt: at() },
      actor,
      ctx.db,
    );
    receiveShopAdvance(
      { shopAdvanceId: adv.id, toType: 'CASH', amount: 100_000, feeBasisPoints: 100, receivedAt: at() },
      actor,
      ctx.db,
    );
    receiveShopAdvance(
      {
        shopAdvanceId: adv.id, toType: 'SHOP_ACCOUNT', toShopAccountId: shop.id, fromAccountNumber: '09',
        fromAccountName: 'Ko Tun', amount: 100_000, feeBasisPoints: 200, receivedAt: at(),
      },
      actor,
      ctx.db,
    );

    const { totals } = bankingOverview(ALL_TIME, ctx.db);
    expect(totals.feeReceived).toBe(1_500_000 + 1_000_000 + 2_000);
    expect(totals.feePaid).toBe(1_000);
    // Still none of the advance money itself in the Transactions figures.
    expect(totals.received).toBe(0);
    expect(totals.count).toBe(0);
  });

  it('counts in the balances like any other movement, because the money really moved', () => {
    const opened = openAdvance(3 * MILLION);
    withdraw(opened.id, MILLION);

    const { totals, accounts } = bankingOverview(ALL_TIME, ctx.db);
    // Not in the Transactions totals — those match the list, which hides advances.
    expect(totals.received).toBe(0);
    expect(totals.transferred).toBe(0);
    expect(accounts.find((a) => a.accountId === kpay)!.balance).toBe(2 * MILLION);
  });

  it('totals what is held across every open advance, whatever the search', () => {
    const first = openAdvance(3 * MILLION, { customer: 'U Aung' });
    openAdvance(MILLION, { customer: 'Daw Hla' });
    const settled = openAdvance(500_000, { customer: 'Ko Min' });
    withdraw(first.id, MILLION);
    withdraw(settled.id, 500_000);

    const all = listBankAdvances({ page: 0, pageSize: 50 }, ctx.db);
    expect(all.total).toBe(3);
    expect(all.heldTotal).toBe(2 * MILLION + MILLION);
    expect(all.openCount).toBe(2);

    // Filters narrow the rows but must not shrink what the shop is holding.
    const searched = listBankAdvances({ search: 'Hla', page: 0, pageSize: 50 }, ctx.db);
    expect(searched.rows.map((r) => r.fromName)).toEqual(['Daw Hla']);
    expect(searched.heldTotal).toBe(all.heldTotal);

    const open = listBankAdvances({ status: 'OPEN', page: 0, pageSize: 50 }, ctx.db);
    expect(open.rows).toHaveLength(2);
    const done = listBankAdvances({ status: 'SETTLED', page: 0, pageSize: 50 }, ctx.db);
    expect(done.rows.map((r) => r.fromName)).toEqual(['Ko Min']);
  });

  it('lists by latest activity, so a withdrawal brings an older advance back to the top', () => {
    const older = openAdvance(MILLION, { day: '2026-10-09', time: '10:00', customer: 'U Aung' });
    openAdvance(MILLION, { day: '2026-10-10', time: '09:00', customer: 'Daw Hla' });
    openAdvance(MILLION, { day: '2026-10-10', time: '11:00', customer: 'Ko Min' });

    const order = () => listBankAdvances({ page: 0, pageSize: 50 }, ctx.db).rows.map((r) => r.fromName);
    expect(order()).toEqual(['Ko Min', 'Daw Hla', 'U Aung']);

    withdraw(older.id, 1_000, { day: '2026-10-10', time: '12:00' });
    expect(order()).toEqual(['U Aung', 'Ko Min', 'Daw Hla']);
  });

  it('keeps advance movements out of the ordinary history', () => {
    const opened = openAdvance(MILLION);
    withdraw(opened.id, 1_000);
    const ordinary = receive(1_000);
    // An ordinary movement is never part of an advance.
    expect(ordinary.advanceRole).toBeNull();

    const { rows, total } = listBankTransactions(
      { ...ALL_TIME, includeDeleted: false, page: 0, pageSize: 50 },
      ctx.db,
    );
    expect(rows.map((r) => r.id)).toEqual([ordinary.id]);
    expect(total).toBe(1);
  });

  it('accepts no advance link from the ordinary transaction channel', () => {
    // The link is set only by openBankAdvance / withdrawFromBankAdvance. If the
    // ordinary channel took it, a plain transfer could be filed as a withdrawal
    // against any customer's money without the remaining-balance check.
    const keys = Object.keys(zCreateBankTransaction.shape);
    expect(keys).not.toContain('advanceRole');
    expect(keys).not.toContain('advanceDepositId');
    expect(Object.keys(zWithdrawBankAdvance.shape)).toContain('advanceId');
  });
});

describe('audit trail', () => {
  it('records every banking action against the user who took it', () => {
    const movement = receive(500_000);
    deleteBankTransaction(movement.id, 'Wrong account', actor, ctx.db);
    saveCashCount({ amount: 120_000, notes: undefined }, actor, ctx.db);

    const entries = ctx.db
      .prepare(
        `SELECT action, entityName, summary FROM "AuditLog"
          WHERE entityName IN ('BankAccount', 'BankTransaction', 'CashCount')
          ORDER BY createdAt ASC, rowid ASC`,
      )
      .all() as Array<{ action: string; entityName: string; summary: string }>;

    expect(entries.map((e) => `${e.action} ${e.entityName}`)).toEqual([
      'CREATE BankAccount',
      'CREATE BankAccount',
      'CREATE BankTransaction',
      'DELETE BankTransaction',
      'CREATE CashCount',
    ]);
    expect(entries[3].summary).toContain('Wrong account');
  });

  describe('registered shop bank accounts', () => {
    it('creates, lists, updates, and deletes shop bank accounts', () => {
      // 1. Initially empty
      expect(listShopBankAccounts(true, ctx.db)).toHaveLength(0);

      // 2. Register first shop account under kpay
      const shopAcct1 = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 123 456 789',
          accountName: 'Green Mobile KBZPay',
          isActive: true,
        },
        actor,
        ctx.db,
      );

      expect(shopAcct1.id).toBeTruthy();
      expect(shopAcct1.accountNumber).toBe('09 123 456 789');
      expect(shopAcct1.accountName).toBe('Green Mobile KBZPay');
      expect(shopAcct1.bankName).toBe('Kanbawza');
      expect(shopAcct1.bankKey).toBe('Kpay');
      expect(shopAcct1.isActive).toBe(1);

      // 3. Register second shop account under aya
      const shopAcct2 = saveShopBankAccount(
        {
          bankAccountId: aya,
          accountNumber: '09 987 654 321',
          accountName: 'Green Mobile AYA Pay',
          isActive: true,
        },
        actor,
        ctx.db,
      );

      const activeList = listShopBankAccounts(false, ctx.db);
      expect(activeList).toHaveLength(2);

      // 4. Refuse duplicate account number under same bank
      expect(() =>
        saveShopBankAccount(
          {
            bankAccountId: kpay,
            accountNumber: '09 123 456 789',
            accountName: 'Duplicate Kpay',
            isActive: true,
          },
          actor,
          ctx.db,
        ),
      ).toThrow();

      // 5. Update shop account (rename and change number)
      const updated = saveShopBankAccount(
        {
          id: shopAcct1.id,
          bankAccountId: kpay,
          accountNumber: '09 111 222 333',
          accountName: 'Green Mobile Main',
          isActive: true,
        },
        actor,
        ctx.db,
      );
      expect(updated.accountNumber).toBe('09 111 222 333');
      expect(updated.accountName).toBe('Green Mobile Main');

      // 6. Deactivate account and check filter
      saveShopBankAccount(
        {
          id: shopAcct1.id,
          bankAccountId: kpay,
          accountNumber: '09 111 222 333',
          accountName: 'Green Mobile Main',
          isActive: false,
        },
        actor,
        ctx.db,
      );
      expect(listShopBankAccounts(false, ctx.db)).toHaveLength(1);
      expect(listShopBankAccounts(true, ctx.db)).toHaveLength(2);

      // 7. Delete account
      const delResult = deleteShopBankAccount(shopAcct2.id, actor, ctx.db);
      expect(delResult.deleted).toBe(true);
      expect(listShopBankAccounts(true, ctx.db)).toHaveLength(1);
    });

    it('refuses to register shop account with non-existent bank', () => {
      expect(() =>
        saveShopBankAccount(
          {
            bankAccountId: 'non-existent-bank-id',
            accountNumber: '09 000 000 000',
            accountName: 'Nowhere',
            isActive: true,
          },
          actor,
          ctx.db,
        ),
      ).toThrow();
    });

    it('adjusts shop bank account balance and records ledger transaction', () => {
      const shopAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 555 666 777',
          accountName: 'Shop KPay 1',
          isActive: true,
        },
        actor,
        ctx.db,
      );
      expect(shopAcct.balance).toBe(0);

      // Increase balance to 500,000
      const res = saveBankBalances(
        {
          shopAccountBalances: [{ shopAccountId: shopAcct.id, balance: 500_000 }],
        },
        actor,
        ctx.db,
      );
      expect(res.count).toBe(1);

      // Shop bank account reflects new balance
      const updated = getShopBankAccount(shopAcct.id, ctx.db);
      expect(updated.balance).toBe(500_000);

      const list = listShopBankAccounts(false, ctx.db);
      expect(list.find((a) => a.id === shopAcct.id)?.balance).toBe(500_000);

      // Parent bank and overview reflect the balance
      const overview = bankingOverview(TODAY, ctx.db);
      expect(overview.bankBalance).toBe(500_000);

      // Decrease balance to 300,000
      saveBankBalances(
        {
          shopAccountBalances: [{ shopAccountId: shopAcct.id, balance: 300_000 }],
        },
        actor,
        ctx.db,
      );
      expect(getShopBankAccount(shopAcct.id, ctx.db).balance).toBe(300_000);
      expect(bankingOverview(TODAY, ctx.db).bankBalance).toBe(300_000);
    });

    it('refuses to adjust balance of switched-off shop bank account', () => {
      const shopAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 888 999 000',
          accountName: 'Retired Account',
          isActive: false,
        },
        actor,
        ctx.db,
      );

      const err = captureError(() =>
        saveBankBalances(
          {
            shopAccountBalances: [{ shopAccountId: shopAcct.id, balance: 100_000 }],
          },
          actor,
          ctx.db,
        ),
      );
      expect(err.code).toBe('INVALID_STATE');
      expect(err.message).toContain('switched off');
    });
  });

  describe('internal account transfers', () => {
    it('transfers amount directly between two shop bank accounts without touching cash in hand or charging fees', () => {
      const fromAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 111 222 333',
          accountName: 'Shop Kpay 1',
          balance: 1_000_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );
      const toAcct = saveShopBankAccount(
        {
          bankAccountId: aya,
          accountNumber: '09 444 555 666',
          accountName: 'Shop AYA 1',
          balance: 200_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );

      const cashBefore = cashInHand(ctx.db).amount;
      const overviewBefore = bankingOverview({ from: businessDay(), to: businessDay() }, ctx.db);

      const transfer = createInternalTransfer(
        {
          fromShopAccountId: fromAcct.id,
          toShopAccountId: toAcct.id,
          amount: 300_000,
          transferAt: at(),
          notes: 'Moving money from Kpay to AYA',
        },
        actor,
        ctx.db,
      );

      expect(transfer.id).toBeDefined();
      expect(transfer.transferNumber).toMatch(/^BNK-\d{6}-\d{4}/);
      expect(transfer.amount).toBe(300_000);
      expect(transfer.fromAccountNumber).toBe('09 111 222 333');
      expect(transfer.toAccountNumber).toBe('09 444 555 666');
      expect(transfer.fromBankKey).toBe('Kpay');
      expect(transfer.toBankKey).toBe('AYAPay');

      // Cash in hand is completely untouched
      expect(cashInHand(ctx.db).amount).toBe(cashBefore);

      // Account balances updated
      expect(getShopBankAccount(fromAcct.id, ctx.db).balance).toBe(700_000);
      expect(getShopBankAccount(toAcct.id, ctx.db).balance).toBe(500_000);

      // No BankTransaction entries created — they clutter the ledger
      const txs = listBankTransactions({ search: '', page: 0, pageSize: 50, includeDeleted: false }, ctx.db);
      expect(txs.rows.filter((r) => r.notes?.includes('Internal transfer'))).toHaveLength(0);

      // Appears in listInternalTransfers
      const list = listInternalTransfers({ page: 0, pageSize: 50, search: '', includeDeleted: false }, ctx.db);
      expect(list.total).toBe(1);
      expect(list.totalAmount).toBe(300_000);
      expect(list.rows[0].id).toBe(transfer.id);
    });

    it('updates recipient and sender balances correctly when accounts have existing bank transactions / set balances', () => {
      // AN has 1,500,000, ST has 5,000,000 (both created then balance set via saveBankBalances)
      const anAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 254 243 046',
          accountName: 'AN',
          isActive: true,
        },
        actor,
        ctx.db,
      );
      const stAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 403 113 003',
          accountName: 'ST',
          isActive: true,
        },
        actor,
        ctx.db,
      );

      saveBankBalances(
        {
          shopAccountBalances: [
            { shopAccountId: anAcct.id, balance: 1_500_000 },
            { shopAccountId: stAcct.id, balance: 5_000_000 },
          ],
        },
        actor,
        ctx.db,
      );

      // Verify initial balances before transfer
      expect(getShopBankAccount(anAcct.id, ctx.db).balance).toBe(1_500_000);
      expect(getShopBankAccount(stAcct.id, ctx.db).balance).toBe(5_000_000);
      const initialList = listShopBankAccounts(false, ctx.db);
      expect(initialList.find((a) => a.id === anAcct.id)?.balance).toBe(1_500_000);
      expect(initialList.find((a) => a.id === stAcct.id)?.balance).toBe(5_000_000);

      // Transfer 500,000 from AN to ST
      const transfer = createInternalTransfer(
        {
          fromShopAccountId: anAcct.id,
          toShopAccountId: stAcct.id,
          amount: 500_000,
          transferAt: at(),
          notes: 'Transfer 500k from AN to ST',
        },
        actor,
        ctx.db,
      );

      // AN balance must be 1,000,000 and ST balance must be 5,500,000
      expect(getShopBankAccount(anAcct.id, ctx.db).balance).toBe(1_000_000);
      expect(getShopBankAccount(stAcct.id, ctx.db).balance).toBe(5_500_000);

      const afterList = listShopBankAccounts(false, ctx.db);
      expect(afterList.find((a) => a.id === anAcct.id)?.balance).toBe(1_000_000);
      expect(afterList.find((a) => a.id === stAcct.id)?.balance).toBe(5_500_000);

      // Delete transfer, balances should restore to 1,500,000 and 5,000,000
      deleteInternalTransfer(transfer.id, 'Wrong transfer', actor, ctx.db);
      expect(getShopBankAccount(anAcct.id, ctx.db).balance).toBe(1_500_000);
      expect(getShopBankAccount(stAcct.id, ctx.db).balance).toBe(5_000_000);
      const restoredList = listShopBankAccounts(false, ctx.db);
      expect(restoredList.find((a) => a.id === anAcct.id)?.balance).toBe(1_500_000);
      expect(restoredList.find((a) => a.id === stAcct.id)?.balance).toBe(5_000_000);
    });

    it('refuses to transfer more than the current balance of the FROM account', () => {
      const fromAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 111 333 444',
          accountName: 'Shop Kpay Limited',
          balance: 300_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );
      const toAcct = saveShopBankAccount(
        {
          bankAccountId: aya,
          accountNumber: '09 222 333 444',
          accountName: 'Shop AYA Target',
          balance: 100_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );

      // Attempt to transfer 300,001 (exceeds 300,000)
      const err = captureError(() =>
        createInternalTransfer(
          {
            fromShopAccountId: fromAcct.id,
            toShopAccountId: toAcct.id,
            amount: 300_001,
            transferAt: at(),
          },
          actor,
          ctx.db,
        ),
      );
      expect(err.code).toBe('VALIDATION');
      expect(err.message).toContain('more than the current balance');
    });

    it('refuses to transfer when the FROM account has zero or negative balance', () => {
      const zeroAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 000 000 000',
          accountName: 'Shop Kpay Zero',
          balance: 0,
          isActive: true,
        },
        actor,
        ctx.db,
      );
      const toAcct = saveShopBankAccount(
        {
          bankAccountId: aya,
          accountNumber: '09 555 666 777',
          accountName: 'Shop AYA Target 2',
          balance: 100_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );

      const err = captureError(() =>
        createInternalTransfer(
          {
            fromShopAccountId: zeroAcct.id,
            toShopAccountId: toAcct.id,
            amount: 10_000,
            transferAt: at(),
          },
          actor,
          ctx.db,
        ),
      );
      expect(err.code).toBe('VALIDATION');
      expect(err.message).toContain('no available balance');
    });

    it('refuses to transfer to the same account', () => {
      const acct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 777 777 777',
          accountName: 'Shop Kpay Single',
          balance: 500_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );

      const err = captureError(() =>
        createInternalTransfer(
          {
            fromShopAccountId: acct.id,
            toShopAccountId: acct.id,
            amount: 50_000,
            transferAt: at(),
          },
          actor,
          ctx.db,
        ),
      );
      expect(err.code).toBe('VALIDATION');
      expect(err.message).toContain('different');
    });

    it('refuses to transfer if either account is inactive', () => {
      const activeAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 111 000 111',
          accountName: 'Active Account',
          balance: 500_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );
      const inactiveAcct = saveShopBankAccount(
        {
          bankAccountId: aya,
          accountNumber: '09 222 000 222',
          accountName: 'Inactive Account',
          isActive: false,
          balance: 100_000,
        },
        actor,
        ctx.db,
      );

      const err1 = captureError(() =>
        createInternalTransfer(
          {
            fromShopAccountId: inactiveAcct.id,
            toShopAccountId: activeAcct.id,
            amount: 50_000,
            transferAt: at(),
          },
          actor,
          ctx.db,
        ),
      );
      expect(err1.code).toBe('VALIDATION');

      const err2 = captureError(() =>
        createInternalTransfer(
          {
            fromShopAccountId: activeAcct.id,
            toShopAccountId: inactiveAcct.id,
            amount: 50_000,
            transferAt: at(),
          },
          actor,
          ctx.db,
        ),
      );
      expect(err2.code).toBe('VALIDATION');
    });

    it('deletes an internal transfer and restores both account balances', () => {
      const fromAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 333 444 555',
          accountName: 'Kpay For Delete',
          balance: 1_000_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );
      const toAcct = saveShopBankAccount(
        {
          bankAccountId: aya,
          accountNumber: '09 666 777 888',
          accountName: 'AYA For Delete',
          balance: 100_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );

      const transfer = createInternalTransfer(
        {
          fromShopAccountId: fromAcct.id,
          toShopAccountId: toAcct.id,
          amount: 250_000,
          transferAt: at(),
        },
        actor,
        ctx.db,
      );

      expect(getShopBankAccount(fromAcct.id, ctx.db).balance).toBe(750_000);
      expect(getShopBankAccount(toAcct.id, ctx.db).balance).toBe(350_000);

      const delResult = deleteInternalTransfer(transfer.id, 'Wrong amount transferred', actor, ctx.db);
      expect(delResult.deleted).toBe(true);

      // Balances restored
      expect(getShopBankAccount(fromAcct.id, ctx.db).balance).toBe(1_000_000);
      expect(getShopBankAccount(toAcct.id, ctx.db).balance).toBe(100_000);

      // Deleted transfer is marked deleted
      const updated = getInternalTransfer(transfer.id, ctx.db);
      expect(updated.isDeleted).toBe(1);
      expect(updated.deletedReason).toBe('Wrong amount transferred');

      // Excluded from standard listing
      const list = listInternalTransfers({ page: 0, pageSize: 50, search: '', includeDeleted: false }, ctx.db);
      expect(list.total).toBe(0);

      // Refuses to delete again
      const err = captureError(() =>
        deleteInternalTransfer(transfer.id, 'Trying again', actor, ctx.db),
      );
      expect(err.code).toBe('INVALID_STATE');
    });

    it('prevents deleting a ShopBankAccount that has internal transfers', () => {
      const fromAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 999 111 222',
          accountName: 'Kpay Cannot Delete',
          balance: 500_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );
      const toAcct = saveShopBankAccount(
        {
          bankAccountId: aya,
          accountNumber: '09 999 333 444',
          accountName: 'AYA Cannot Delete',
          balance: 100_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );

      createInternalTransfer(
        {
          fromShopAccountId: fromAcct.id,
          toShopAccountId: toAcct.id,
          amount: 50_000,
          transferAt: at(),
        },
        actor,
        ctx.db,
      );

      const err = captureError(() => deleteShopBankAccount(fromAcct.id, actor, ctx.db));
      expect(err.code).toBe('INVALID_STATE');
      expect(err.message).toContain('internal transfers');
    });
  });

  describe('shop advances', () => {
    it('creates a shop advance from cash in hand, deducting from cash in hand', () => {
      saveCashCount({ amount: 500_000, notes: 'Starting cash' }, actor, ctx.db);
      expect(cashInHand(ctx.db).amount).toBe(500_000);

      const adv = createShopAdvance(
        {
          fromType: 'CASH',
          toType: 'ACCOUNT',
          recipientName: 'Ko Aung',
          recipientPhone: '09111222333',
          toBankName: 'KBZ Bank',
          toAccountNumber: '123456789',
          toAccountName: 'Ko Aung',
          amount: 200_000,
          advanceAt: at(),
          notes: 'Emergency advance',
        },
        actor,
        ctx.db,
      );

      expect(adv.advanceNumber).toMatch(/^BNK-\d{6}-\d{4}$/);
      expect(adv.fromType).toBe('CASH');
      expect(adv.toType).toBe('ACCOUNT');
      expect(adv.amount).toBe(200_000);
      expect(adv.received).toBe(0);
      expect(adv.remaining).toBe(200_000);
      expect(adv.status).toBe('OPEN');

      // Cash in hand is reduced
      expect(cashInHand(ctx.db).amount).toBe(300_000);
    });

    it('refuses shop advance from cash when amount exceeds cash in hand', () => {
      saveCashCount({ amount: 100_000, notes: 'Low cash' }, actor, ctx.db);

      const err = captureError(() =>
        createShopAdvance(
          {
            fromType: 'CASH',
            toType: 'CASH',
            recipientName: 'Ma Hla',
            amount: 150_000,
            advanceAt: at(),
          },
          actor,
          ctx.db,
        ),
      );
      expect(err.code).toBe('VALIDATION');
      expect(err.message).toContain('cash in hand balance');
    });

    it('creates a shop advance from shop account, deducting from shop account balance', () => {
      const shopAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 555 666 777',
          accountName: 'Shop Kpay 1',
          balance: 1_000_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );

      const adv = createShopAdvance(
        {
          fromType: 'SHOP_ACCOUNT',
          fromShopAccountId: shopAcct.id,
          toType: 'CASH',
          recipientName: 'Mg Ba',
          amount: 400_000,
          advanceAt: at(),
        },
        actor,
        ctx.db,
      );

      expect(adv.fromBankKey).toBe('Kpay');
      expect(adv.amount).toBe(400_000);

      const updatedAcct = getShopBankAccount(shopAcct.id, ctx.db);
      expect(updatedAcct.balance).toBe(600_000);
    });

    it('takes bank charges from the shop account on top of the amount, not from the recipient', () => {
      const shopAcct = saveShopBankAccount(
        { bankAccountId: kpay, accountNumber: '09 222 333 444', accountName: 'Shop Kpay 3', balance: 1_000_000, isActive: true },
        actor,
        ctx.db,
      );
      const send = (amount: number, bankCharges: number) =>
        createShopAdvance(
          { fromType: 'SHOP_ACCOUNT', fromShopAccountId: shopAcct.id, toType: 'ACCOUNT', recipientName: 'U Mya', toAccountNumber: '987654', amount, bankCharges, advanceAt: at() },
          actor,
          ctx.db,
        );

      // 900,000 fits the balance, but not with 200,000 of charges on top.
      expect(captureError(() => send(900_000, 200_000)).message).toContain('including the bank charges');

      const adv = send(400_000, 2_000);
      expect([adv.amount, adv.bankCharges, adv.remaining]).toEqual([400_000, 2_000, 400_000]);
      expect(getShopBankAccount(shopAcct.id, ctx.db).balance).toBe(598_000);
      const history = getShopBankAccountHistory({ id: shopAcct.id }, ctx.db).transactions;
      expect(history.find((t) => t.reference === adv.advanceNumber)?.outAmount).toBe(402_000);

      deleteShopAdvance(adv.id, 'Typo', actor, ctx.db);
      expect(getShopBankAccount(shopAcct.id, ctx.db).balance).toBe(1_000_000);
    });

    it('adds up every bank charge on the overview: transactions, shop advances, internal transfers', () => {
      const a = saveShopBankAccount(
        { bankAccountId: kpay, accountNumber: '111', accountName: 'Shop A', balance: 1_000_000, isActive: true },
        actor,
        ctx.db,
      );
      const b = saveShopBankAccount(
        { bankAccountId: aya, accountNumber: '222', accountName: 'Shop B', balance: 0, isActive: true },
        actor,
        ctx.db,
      );
      transfer(100_000, { otherFees: 1_000 });
      createInternalTransfer(
        { fromShopAccountId: a.id, toShopAccountId: b.id, amount: 100_000, bankCharges: 2_000, transferAt: at(), notes: undefined },
        actor,
        ctx.db,
      );
      createShopAdvance(
        { fromType: 'SHOP_ACCOUNT', fromShopAccountId: a.id, toType: 'ACCOUNT', recipientName: 'U Mya', toAccountNumber: '9', amount: 100_000, bankCharges: 3_000, advanceAt: at() },
        actor,
        ctx.db,
      );
      expect(bankingOverview(ALL_TIME, ctx.db).totals.bankCharges).toBe(6_000);
    });

    it('stores a fee typed in money as it is, with the rate worked out from it', () => {
      saveCashCount({ amount: 1_000_000, notes: undefined }, actor, ctx.db);
      // Transactions: a Cash Out with a typed fee.
      const tx = createBankTransaction(
        {
          type: 'RECEIVE', transactionAt: at(), fromAccountNumber: '09', fromName: 'A customer',
          toAccountId: kpay, toAccountNumber: '001', toName: 'Green Mobile', amount: 100_000,
          feeBasisPoints: 0, feeAmount: 1_234, feeDirection: 'RECEIVE', otherFees: 0, notes: undefined,
        },
        actor,
        ctx.db,
      );
      expect([tx.feeAmount, tx.feeBasisPoints]).toEqual([1_234, 123]);
      expect(cashInHand(ctx.db).amount).toBe(1_000_000 - 98_766);

      // Customer advance withdrawal: the customer gets the amount less the typed fee.
      const opened = openBankAdvance(
        { transactionAt: at(), fromName: 'Ko Hla', fromAccountNumber: '-', amount: 300_000, toName: 'Cash in hand', toAccountNumber: '-', depositMethod: 'cash' },
        actor,
        ctx.db,
      );
      const { withdrawals } = withdrawFromBankAdvance(
        { advanceId: opened.id, transactionAt: at(), amount: 100_000, feeAmount: 500, withdrawalMethod: 'cash', toName: 'Cash' },
        actor,
        ctx.db,
      );
      expect([withdrawals[0]!.feeAmount, withdrawals[0]!.feeBasisPoints]).toEqual([500, 50]);
      expect(cashInHand(ctx.db).amount).toBe(1_000_000 - 98_766 + 300_000 - 99_500);

      // Shop advance repayment.
      const adv = createShopAdvance(
        { fromType: 'OLD', toType: 'CASH', recipientName: 'Ko Tun', amount: 200_000, advanceAt: at() },
        actor,
        ctx.db,
      );
      receiveShopAdvance(
        { shopAdvanceId: adv.id, toType: 'CASH', amount: 100_000, feeAmount: 777, receivedAt: at() },
        actor,
        ctx.db,
      );
      expect(ctx.db.prepare(`SELECT feeAmount, feeBasisPoints FROM "ShopAdvanceSettlement"`).get()).toEqual({
        feeAmount: 777,
        feeBasisPoints: 78,
      });

      // The fee histories list exactly what the Fees received / Fees paid cards add up.
      const { totals } = bankingOverview(ALL_TIME, ctx.db);
      const got = listFeeHistory({ direction: 'RECEIVE', page: 0, pageSize: 50 }, ctx.db);
      expect(got.rows.map((r) => [r.kind, r.feeAmount]).sort()).toEqual([
        ['Advance withdrawal', 500],
        ['Cash Out', 1_234],
      ]);
      expect(got.feeTotal).toBe(totals.feeReceived);
      const paid = listFeeHistory({ direction: 'PAY', page: 0, pageSize: 50 }, ctx.db);
      expect(paid.rows.map((r) => [r.kind, r.party, r.feeAmount])).toEqual([['Shop advance repayment', 'Ko Tun', 777]]);
      expect(paid.feeTotal).toBe(totals.feePaid);
      expect(listFeeHistory({ direction: 'RECEIVE', kind: 'Cash Out', page: 0, pageSize: 50 }, ctx.db).feeTotal).toBe(1_234);

      // Net position history: today's row matches the cards, yesterday had none of today's activity.
      const [today, yesterday] = dailyPositionHistory({ from: addDays(businessDay(), -1), to: businessDay() }, ctx.db);
      expect(today).toMatchObject({
        day: businessDay(),
        bank: bankingOverview(ALL_TIME, ctx.db).bankBalance,
        cash: cashInHand(ctx.db).amount,
        customerAdvanceIn: 300_000,
        customerAdvanceHeld: listBankAdvances({ page: 0, pageSize: 1 }, ctx.db).heldTotal,
        shopAdvanceOut: 200_000,
        shopAdvanceOutstanding: 100_000,
        feeReceived: totals.feeReceived,
        feePaid: totals.feePaid,
        bankCharges: totals.bankCharges,
      });
      expect(today!.customerAdvanceHeld).toBe(200_000);
      expect(yesterday).toMatchObject({ customerAdvanceHeld: 0, shopAdvanceOutstanding: 0, feeReceived: 0, feePaid: 0 });

      // Profit & Loss: banking profit from the same totals, and in net profit.
      const pl = profitAndLoss(ALL_TIME, ctx.db);
      expect(pl.banking.profit).toBe(totals.feeReceived - (totals.feePaid + totals.bankCharges));
      expect(pl.netProfit).toBe(pl.totalGrossProfit + pl.banking.profit - pl.expenses);

      expect(resolveFee(100_000, 0, 1_000, true)).toEqual({ feeAmount: 1_000, feeBasisPoints: 101 });
      expect(() => resolveFee(100, 0, 101)).toThrow();
    });

    it('refuses shop advance from shop account when amount exceeds balance', () => {
      const shopAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 111 444 777',
          accountName: 'Shop Kpay 2',
          balance: 200_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );

      const err = captureError(() =>
        createShopAdvance(
          {
            fromType: 'SHOP_ACCOUNT',
            fromShopAccountId: shopAcct.id,
            toType: 'ACCOUNT',
            recipientName: 'U Mya',
            toAccountNumber: '987654',
            amount: 250_000,
            advanceAt: at(),
          },
          actor,
          ctx.db,
        ),
      );
      expect(err.code).toBe('VALIDATION');
      expect(err.message).toContain('current balance');
    });

    it('receives repayment by cash, increasing cash in hand and settling advance', () => {
      saveCashCount({ amount: 1_000_000, notes: 'Initial' }, actor, ctx.db);
      const adv = createShopAdvance(
        {
          fromType: 'CASH',
          toType: 'CASH',
          recipientName: 'Ko Zaw',
          amount: 300_000,
          advanceAt: at(),
        },
        actor,
        ctx.db,
      );
      expect(cashInHand(ctx.db).amount).toBe(700_000);

      // Partial repayment of 100,000
      const part1 = receiveShopAdvance(
        {
          shopAdvanceId: adv.id,
          toType: 'CASH',
          amount: 100_000,
          receivedAt: at(),
        },
        actor,
        ctx.db,
      );
      expect(part1.advance.received).toBe(100_000);
      expect(part1.advance.remaining).toBe(200_000);
      expect(part1.advance.status).toBe('OPEN');
      expect(cashInHand(ctx.db).amount).toBe(800_000);

      // Final repayment of 200,000
      const part2 = receiveShopAdvance(
        {
          shopAdvanceId: adv.id,
          toType: 'CASH',
          amount: 200_000,
          receivedAt: at(),
        },
        actor,
        ctx.db,
      );
      expect(part2.advance.received).toBe(300_000);
      expect(part2.advance.remaining).toBe(0);
      expect(part2.advance.status).toBe('SETTLED');
      expect(cashInHand(ctx.db).amount).toBe(1_000_000);
    });

    it('pays more on an existing advance and collects it all in one repayment', () => {
      saveCashCount({ amount: 1_000_000, notes: 'Initial' }, actor, ctx.db);
      const shopAcct = saveShopBankAccount(
        { bankAccountId: kpay, accountNumber: '09 222 333 444', accountName: 'Shop Kpay 3', balance: 500_000, isActive: true },
        actor,
        ctx.db,
      );
      const adv = createShopAdvance(
        { fromType: 'CASH', toType: 'CASH', recipientName: 'Ko Min', amount: 100_000, advanceAt: at() },
        actor,
        ctx.db,
      );
      const more = createShopAdvance(
        {
          fromType: 'SHOP_ACCOUNT',
          fromShopAccountId: shopAcct.id,
          toType: 'CASH',
          recipientName: 'ignored',
          amount: 150_000,
          parentId: adv.id,
          advanceAt: at(),
        },
        actor,
        ctx.db,
      );
      // Returns the advance itself, now carrying both payments.
      expect(more.id).toBe(adv.id);
      expect(more.amount).toBe(250_000);
      expect(more.remaining).toBe(250_000);
      expect(cashInHand(ctx.db).amount).toBe(900_000);
      expect(getShopBankAccount(shopAcct.id, ctx.db).balance).toBe(350_000);

      const detail = getShopAdvance(adv.id, ctx.db);
      // Newest first.
      expect(detail.payments.map((p) => p.amount)).toEqual([150_000, 100_000]);
      const later = detail.payments[0]!;

      // The list shows one advance, not the later payment.
      const list = listShopAdvances({ status: 'ALL' }, ctx.db);
      expect(list.rows.map((r) => r.id)).toEqual([adv.id]);
      expect(list.totalAdvanced).toBe(250_000);

      // Repayments go on the advance itself.
      expect(captureError(() =>
        receiveShopAdvance({ shopAdvanceId: later.id, toType: 'CASH', amount: 1, receivedAt: at() }, actor, ctx.db),
      ).code).toBe('INVALID_STATE');

      const { advance } = receiveShopAdvance(
        { shopAdvanceId: adv.id, toType: 'CASH', amount: 200_000, receivedAt: at() },
        actor,
        ctx.db,
      );
      expect(advance.remaining).toBe(50_000);

      // Removing the later payment would leave more repaid than given.
      expect(captureError(() => deleteShopAdvance(later.id, 'mistake', actor, ctx.db)).code).toBe('INVALID_STATE');
      // The advance itself cannot go while later payments hang off it.
      expect(captureError(() => deleteShopAdvance(adv.id, 'mistake', actor, ctx.db)).code).toBe('INVALID_STATE');
    });

    it('receives repayment by shop account, updating shop account balance', () => {
      saveCashCount({ amount: 500_000, notes: 'Cash' }, actor, ctx.db);
      const shopAcct = saveShopBankAccount(
        {
          bankAccountId: aya,
          accountNumber: '09 888 777 666',
          accountName: 'Shop AYA',
          balance: 100_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );

      const adv = createShopAdvance(
        {
          fromType: 'CASH',
          toType: 'CASH',
          recipientName: 'Ko Tun',
          amount: 200_000,
          advanceAt: at(),
        },
        actor,
        ctx.db,
      );

      const res = receiveShopAdvance(
        {
          shopAdvanceId: adv.id,
          toType: 'SHOP_ACCOUNT',
          toShopAccountId: shopAcct.id,
          amount: 200_000,
          receivedAt: at(),
        },
        actor,
        ctx.db,
      );

      expect(res.advance.status).toBe('SETTLED');
      const updatedAcct = getShopBankAccount(shopAcct.id, ctx.db);
      expect(updatedAcct.balance).toBe(300_000);
    });

    it('refuses repayment exceeding remaining balance', () => {
      saveCashCount({ amount: 500_000, notes: 'Cash' }, actor, ctx.db);
      const adv = createShopAdvance(
        {
          fromType: 'CASH',
          toType: 'CASH',
          recipientName: 'Ma Ni',
          amount: 100_000,
          advanceAt: at(),
        },
        actor,
        ctx.db,
      );

      const err = captureError(() =>
        receiveShopAdvance(
          {
            shopAdvanceId: adv.id,
            toType: 'CASH',
            amount: 150_000,
            receivedAt: at(),
          },
          actor,
          ctx.db,
        ),
      );
      expect(err.code).toBe('VALIDATION');
      expect(err.message).toContain('cannot exceed remaining balance');
    });

    it('deletes repayment and reverses balance change', () => {
      saveCashCount({ amount: 500_000, notes: 'Cash' }, actor, ctx.db);
      const adv = createShopAdvance(
        {
          fromType: 'CASH',
          toType: 'CASH',
          recipientName: 'Ko Kyaw',
          amount: 200_000,
          advanceAt: at(),
        },
        actor,
        ctx.db,
      );

      const { settlement } = receiveShopAdvance(
        {
          shopAdvanceId: adv.id,
          toType: 'CASH',
          amount: 200_000,
          receivedAt: at(),
        },
        actor,
        ctx.db,
      );
      expect(cashInHand(ctx.db).amount).toBe(500_000);

      deleteShopAdvanceSettlement(settlement.id, 'Wrong repayment', actor, ctx.db);

      const restored = getShopAdvance(adv.id, ctx.db);
      expect(restored.advance.status).toBe('OPEN');
      expect(restored.advance.remaining).toBe(200_000);
      expect(restored.advance.received).toBe(0);
      expect(cashInHand(ctx.db).amount).toBe(300_000);
    });

        it('receives repayment with percent and fees, adjusting cash in hand by actual repayment amount', () => {
      saveCashCount({ amount: 500_000, notes: 'Cash' }, actor, ctx.db);
      const adv = createShopAdvance(
        {
          fromType: 'CASH',
          toType: 'CASH',
          recipientName: 'Ko Tun',
          amount: 200_000,
          advanceAt: at(),
        },
        actor,
        ctx.db,
      );
      expect(cashInHand(ctx.db).amount).toBe(300_000);

      // 1. Cash: 100,000 at 1% — the shop PAYS the fee, so 99,000 comes in
      const res1 = receiveShopAdvance(
        {
          shopAdvanceId: adv.id,
          toType: 'CASH',
          amount: 100_000,
          feeBasisPoints: 100,
          receivedAt: at(),
        },
        actor,
        ctx.db,
      );
      expect(res1.advance.remaining).toBe(100_000);
      expect(res1.advance.received).toBe(100_000);
      expect(res1.settlement.feeAmount).toBe(1_000);
      expect(res1.settlement.feeDirection).toBe('PAY');
      expect(res1.settlement.actualAmount).toBe(99_000);
      expect(res1.settlement.fromAccountNumber).toBeNull();
      expect(cashInHand(ctx.db).amount).toBe(399_000);

      // 2. Transfer of 102,000 that already includes a 2% fee — the shop
      // RECEIVES it: repays the remaining 100,000 (SETTLED), fee 2,000.
      const shop = saveShopBankAccount(
        { bankAccountId: kpay, accountNumber: '001-22-3333', accountName: 'Green Mobile', isActive: true },
        actor,
        ctx.db,
      );
      const res2 = receiveShopAdvance(
        {
          shopAdvanceId: adv.id,
          toType: 'SHOP_ACCOUNT',
          toShopAccountId: shop.id,
          fromAccountId: aya,
          fromAccountNumber: '09-777-1234',
          fromAccountName: 'Ko Tun',
          amount: 102_000,
          feeBasisPoints: 200,
          feeIncluded: true,
          receivedAt: at(),
        },
        actor,
        ctx.db,
      );
      expect(res2.advance.status).toBe('SETTLED');
      expect(res2.advance.remaining).toBe(0);
      expect(res2.advance.received).toBe(200_000);
      expect(res2.settlement.feeAmount).toBe(2_000);
      expect(res2.settlement.feeDirection).toBe('RECEIVE');
      expect(res2.settlement.amount).toBe(100_000);
      expect(res2.settlement.actualAmount).toBe(102_000);
      expect(res2.settlement.fromBankName).toBe('AYA Bank');
      expect(res2.settlement.fromAccountNumber).toBe('09-777-1234');
      expect(res2.settlement.fromAccountName).toBe('Ko Tun');
      expect(getShopBankAccount(shop.id, ctx.db).balance).toBe(102_000);
      expect(cashInHand(ctx.db).amount).toBe(399_000);

      // 3. Deleting each puts back exactly what it moved
      deleteShopAdvanceSettlement(res2.settlement.id, 'Delete partial', actor, ctx.db);
      expect(getShopBankAccount(shop.id, ctx.db).balance).toBe(0);
      deleteShopAdvanceSettlement(res1.settlement.id, 'Delete partial', actor, ctx.db);
      expect(cashInHand(ctx.db).amount).toBe(300_000);
      const afterDel = getShopAdvance(adv.id, ctx.db);
      expect(afterDel.advance.status).toBe('OPEN');
      expect(afterDel.advance.remaining).toBe(200_000);
    });

    it('requires the account a transfer repayment came from', () => {
      const base = {
        shopAdvanceId: 'x'.repeat(25),
        toType: 'SHOP_ACCOUNT' as const,
        toShopAccountId: 'y'.repeat(25),
        amount: 1_000,
        receivedAt: at(),
      };
      expect(zReceiveShopAdvance.safeParse(base).success).toBe(false);
      expect(
        zReceiveShopAdvance.safeParse({ ...base, fromAccountNumber: '09-1', fromAccountName: 'Ko Tun' }).success,
      ).toBe(true);
    });

    it('refuses deleting advance when repayments exist', () => {
      saveCashCount({ amount: 500_000, notes: 'Cash' }, actor, ctx.db);
      const adv = createShopAdvance(
        {
          fromType: 'CASH',
          toType: 'CASH',
          recipientName: 'Ko Myo',
          amount: 200_000,
          advanceAt: at(),
        },
        actor,
        ctx.db,
      );

      receiveShopAdvance(
        {
          shopAdvanceId: adv.id,
          toType: 'CASH',
          amount: 50_000,
          receivedAt: at(),
        },
        actor,
        ctx.db,
      );

      const err = captureError(() => deleteShopAdvance(adv.id, 'Cancelled', actor, ctx.db));
      expect(err.code).toBe('INVALID_STATE');
      expect(err.message).toContain('repayments recorded');
    });

    it('deletes advance and restores source balance', () => {
      const shopAcct = saveShopBankAccount(
        {
          bankAccountId: kpay,
          accountNumber: '09 777 888 999',
          accountName: 'Shop Kpay Delete Test',
          balance: 800_000,
          isActive: true,
        },
        actor,
        ctx.db,
      );

      const adv = createShopAdvance(
        {
          fromType: 'SHOP_ACCOUNT',
          fromShopAccountId: shopAcct.id,
          toType: 'CASH',
          recipientName: 'Ko Lwin',
          amount: 300_000,
          advanceAt: at(),
        },
        actor,
        ctx.db,
      );

      expect(getShopBankAccount(shopAcct.id, ctx.db).balance).toBe(500_000);

      deleteShopAdvance(adv.id, 'Mistake', actor, ctx.db);

      expect(getShopBankAccount(shopAcct.id, ctx.db).balance).toBe(800_000);
      const list = listShopAdvances({ status: 'ALL', page: 0, pageSize: 50 }, ctx.db);
      expect(list.rows.find((r) => r.id === adv.id)).toBeUndefined();
    });

    it('lists and filters shop advances by search and status', () => {
      saveCashCount({ amount: 2_000_000, notes: 'Cash' }, actor, ctx.db);

      const adv1 = createShopAdvance(
        {
          fromType: 'CASH',
          toType: 'ACCOUNT',
          recipientName: 'Alice',
          toAccountNumber: '111222',
          amount: 100_000,
          advanceAt: at(),
        },
        actor,
        ctx.db,
      );

      const adv2 = createShopAdvance(
        {
          fromType: 'CASH',
          toType: 'CASH',
          recipientName: 'Bob',
          amount: 200_000,
          advanceAt: at(),
        },
        actor,
        ctx.db,
      );

      // Settle Alice
      receiveShopAdvance(
        {
          shopAdvanceId: adv1.id,
          toType: 'CASH',
          amount: 100_000,
          receivedAt: at(),
        },
        actor,
        ctx.db,
      );

      const openOnly = listShopAdvances({ status: 'OPEN', page: 0, pageSize: 50 }, ctx.db);
      expect(openOnly.rows.map((r) => r.id)).toContain(adv2.id);
      expect(openOnly.rows.map((r) => r.id)).not.toContain(adv1.id);
      expect(openOnly.openCount).toBe(1);
      expect(openOnly.outstandingTotal).toBe(200_000);

      const settledOnly = listShopAdvances({ status: 'SETTLED', page: 0, pageSize: 50 }, ctx.db);
      expect(settledOnly.rows.map((r) => r.id)).toContain(adv1.id);

      const searchBob = listShopAdvances({ search: 'Bob', status: 'ALL', page: 0, pageSize: 50 }, ctx.db);
      expect(searchBob.rows).toHaveLength(1);
      expect(searchBob.rows[0].recipientName).toBe('Bob');
    });
  });
});

/** Runs `fn`, and fails the test unless it threw an AppError. */
function captureError(fn: () => unknown): AppError {
  try {
    fn();
  } catch (err) {
    if (err instanceof AppError) return err;
    throw err;
  }
  throw new Error('Expected an AppError to be thrown, but the call succeeded');
}
