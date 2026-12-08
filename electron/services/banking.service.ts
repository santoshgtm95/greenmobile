/**
 * Banking — money moved between the shop and its banks and mobile wallets.
 *
 * The shop registers its own accounts, because which banks and wallets a shop
 * uses is local knowledge: "Kanbawza" with the key "Kpay", "AYA" with "AYAPay".
 * Two rules follow from that, and they are the reason this file exists rather
 * than a generic lookup table:
 *
 *   THE KEY NEVER CHANGES.  It is the short handle printed on every listed
 *   movement and in every export. Editing it would silently relabel history, so
 *   an UPDATE here never touches the column and an attempt to change it is
 *   refused rather than quietly ignored.
 *
 *   A USED ACCOUNT IS NEVER DELETED.  Deleting it would either orphan the
 *   movements or take them with it, and either way a balance shown last week
 *   stops adding up. An account that has been used can only be deactivated,
 *   which hides it from the new-transaction form but leaves the history intact.
 *
 * The per-account balance is simply what arrived less what left:
 *
 *   balance = SUM(amount WHERE toAccountId = a) - SUM(amount WHERE fromAccountId = a)
 *
 * That only adds up if every movement has one of the shop's own accounts on the
 * side the money moved, so createBankTransaction insists on it. Without that a
 * "receive" belonging to no account would raise the headline received total
 * while changing nobody's balance, and the two figures on the same screen would
 * contradict each other.
 *
 * Cash in hand is a *recorded* figure, not a derived one. Cash also moves
 * through sales, refunds, expenses and service deposits, so a number calculated
 * from this table alone would be a guess presented as a fact. The shop counts
 * the drawer and saves what it counted; each count is kept.
 */
import type { Database as Db } from 'better-sqlite3';
import { getDatabase, transaction } from '../database/connection';
import { newId } from '../utils/id';
import {
  nowInstant,
  businessDay,
  nowLocalDateTime,
  localDateTimeToInstant,
  localDateTimeToDay,
} from '../../shared/datetime';
import { errors } from '../../shared/errors';
import { recordAudit } from './audit.service';
import { nextNumber } from './sequence.service';
import type { SessionUser } from '../session';
import {
  BANK_ADVANCE_ROLE_LABELS,
  BANK_FEE_DIRECTION_LABELS,
  BANK_TRANSACTION_TYPE_LABELS,
  type BankAdvanceRole,
  type BankAdvanceStatus,
  type BankFeeDirection,
  type BankTransactionType,
  type ShopAdvanceSourceType,
  type ShopAdvanceFromType,
  type ShopAdvanceDestinationType,
  type ShopAdvanceStatus,
  OLD_RECORD,
} from '../../shared/domain';
import {
  addMoney,
  amountAfterFee,
  formatMoney,
  resolveFee,
  subtractMoney,
} from '../../shared/money';
import type {
  BankHistoryEntry,
  BankingSaleRow,
  BankingSalesResult,
  ShopBankAccountHistoryResult,
  ShopBankAccountTransactionItem,
  FeeHistoryResult,
} from '../../shared/api';
import {
  zShopBankAccountHistoryQuery,
  type ShopBankAccountHistoryQueryInput,
  type BankingSalesQuery,
  BankAdvanceListQuery,
  BankTransactionListQuery,
  CreateBankTransactionInput,
  OpenBankAdvanceInput,
  WithdrawBankAdvanceInput,
  DayRangeInput,
  SaveBankAccountInput,
  SaveShopBankAccountInput,
  SaveCashCountInput,
  SaveBankBalancesInput,
  BankAccountBalanceAdjustment,
  CreateInternalTransferInput,
  InternalTransferListQuery,
  CashHistoryQuery,
  FeeHistoryQuery,
  CreateShopAdvanceInput,
  ReceiveShopAdvanceInput,
  ShopAdvanceListQuery,
  ShopAdvanceListQueryInput,
  DeleteShopAdvanceInput,
  DeleteShopAdvanceSettlementInput,
} from '../../shared/validation';

// -----------------------------------------------------------------------------
// Accounts
// -----------------------------------------------------------------------------

export interface BankAccountRow {
  id: string;
  name: string;
  key: string;
  description: string | null;
  isActive: number;
  transactionCount: number;
  canDelete: boolean;
}

/** Account-history source of bank charges on a new product's opening stock; the totals SQL sums entries with this exact text. */
export const PRODUCT_PURCHASE_CHARGES = 'Product purchase charges';

/** Movements against an account, ignoring deleted ones. */
const BANK_ACCOUNT_USE_COUNT = `
  (SELECT COUNT(*) FROM "BankTransaction" t
    WHERE (t.fromAccountId = a.id OR t.toAccountId = a.id) AND t.isDeleted = 0)
`;

/**
 * Whether an account has EVER been used, including by movements since deleted.
 *
 * Deliberately different from the count above: a soft-deleted movement still
 * holds a foreign key to the account, so hard-deleting the account would fail on
 * the constraint — or, worse, succeed and take a piece of history with it.
 */
function hasAnyTransaction(accountId: string, db: Db): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM "BankTransaction"
        WHERE fromAccountId = ? OR toAccountId = ?`,
    )
    .get(accountId, accountId) as { n: number };
  return row.n > 0;
}

export function listBankAccounts(includeInactive = false, db: Db = getDatabase()): BankAccountRow[] {
  const rows = db
    .prepare(
      `SELECT a.id, a.name, a.key, a.description, a.isActive,
              ${BANK_ACCOUNT_USE_COUNT} AS transactionCount,
              (SELECT COUNT(*) FROM "BankTransaction" t
                WHERE t.fromAccountId = a.id OR t.toAccountId = a.id) AS everUsed
         FROM "BankAccount" a
        ${includeInactive ? '' : 'WHERE a.isActive = 1'}
        ORDER BY a.name ASC`,
    )
    .all() as Array<Omit<BankAccountRow, 'canDelete'> & { everUsed: number }>;

  return rows.map(({ everUsed, ...row }) => ({ ...row, canDelete: everUsed === 0 }));
}

export function getBankAccount(id: string, db: Db = getDatabase()): BankAccountRow {
  const row = listBankAccounts(true, db).find((account) => account.id === id);
  if (!row) throw errors.notFound('account');
  return row;
}

/**
 * Creates an account, or renames / retires an existing one.
 *
 * The key is written exactly once. On update it is compared and refused, not
 * ignored: a caller trying to change it has misunderstood something, and
 * answering "saved" while keeping the old value would hide that.
 */
export function saveBankAccount(
  input: SaveBankAccountInput,
  actor: SessionUser,
  db: Db = getDatabase(),
): BankAccountRow {
  return transaction(() => {
    const nameClash = db
      .prepare(`SELECT id FROM "BankAccount" WHERE name = ? COLLATE NOCASE AND id IS NOT ?`)
      .get(input.name, input.id ?? null) as { id: string } | undefined;
    if (nameClash) {
      throw errors.validation('An account with that name already exists.', {
        name: 'Already in use',
      });
    }

    const now = nowInstant();

    if (input.id) {
      const before = db
        .prepare(
          `SELECT id, name, key, description, isActive FROM "BankAccount" WHERE id = ?`,
        )
        .get(input.id) as
        | { id: string; name: string; key: string; description: string | null; isActive: number }
        | undefined;
      if (!before) throw errors.notFound('account');

      if (input.key !== before.key) {
        throw errors.invalidState(
          `The key "${before.key}" cannot be changed — it labels every transaction already ` +
            `recorded against ${before.name}. Create a new account instead, and deactivate this one.`,
        );
      }

      // No `key` column here, so the rule holds even if the check above is ever
      // refactored away.
      db.prepare(
        // No `key` column here, so the rule holds even if the check above is ever
        // refactored away.
        `UPDATE "BankAccount" SET name = ?, description = ?, isActive = ?, updatedAt = ?
          WHERE id = ?`,
      ).run(input.name, input.description ?? null, input.isActive ? 1 : 0, now, input.id);

      recordAudit(
        {
          userId: actor.id,
          action: 'UPDATE',
          entityName: 'BankAccount',
          entityId: input.id,
          summary: `Updated account "${input.name}" (${before.key})`,
          oldValues: before,
          newValues: input,
        },
        db,
      );

      return getBankAccount(input.id, db);
    }

    const keyClash = db
      .prepare(`SELECT id, name FROM "BankAccount" WHERE key = ? COLLATE NOCASE`)
      .get(input.key) as { id: string; name: string } | undefined;
    if (keyClash) {
      throw errors.validation(`The key "${input.key}" is already used by ${keyClash.name}.`, {
        key: 'Already in use',
      });
    }

    const id = newId();
    db.prepare(
      `INSERT INTO "BankAccount" (id, name, key, description, isActive, createdBy,
         createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.name,
      input.key,
      input.description ?? null,
      input.isActive ? 1 : 0,
      actor.id,
      now,
      now,
    );

    recordAudit(
      {
        userId: actor.id,
        action: 'CREATE',
        entityName: 'BankAccount',
        entityId: id,
        summary: `Registered account "${input.name}" with key ${input.key}`,
        newValues: input,
      },
      db,
    );

    return getBankAccount(id, db);
  }, db);
}

/**
 * Removes an account that was never used.
 *
 * Once a key appears on a transaction the account is part of the shop's
 * financial history and this refuses — the way to retire it is isActive = 0,
 * which is what the message says.
 */
export function deleteBankAccount(
  id: string,
  actor: SessionUser,
  db: Db = getDatabase(),
): { deleted: true } {
  return transaction(() => {
    const before = getBankAccount(id, db);

    if (hasAnyTransaction(id, db)) {
      throw errors.invalidState(
        `"${before.name}" (${before.key}) has transactions recorded against it, so it can no ` +
          `longer be deleted. Switch it off instead — the history stays and it disappears from ` +
          `the new-transaction form.`,
      );
    }

    db.prepare(`DELETE FROM "BankAccount" WHERE id = ?`).run(id);

    recordAudit(
      {
        userId: actor.id,
        action: 'DELETE',
        entityName: 'BankAccount',
        entityId: id,
        summary: `Deleted unused account "${before.name}" (${before.key})`,
        oldValues: before,
      },
      db,
    );

    return { deleted: true as const };
  }, db);
}

// -----------------------------------------------------------------------------
// Shop Registered Bank Accounts
// -----------------------------------------------------------------------------

export interface ShopBankAccountRow {
  id: string;
  bankAccountId: string;
  bankName: string;
  bankKey: string;
  accountNumber: string;
  accountName: string;
  balance: number;
  isActive: number;
  createdAt: string;
  updatedAt: string;
}

export function listShopBankAccounts(
  includeInactive = false,
  db: Db = getDatabase(),
): ShopBankAccountRow[] {
  const rows = db
    .prepare(
      `SELECT s.id, s.bankAccountId, s.accountNumber, s.accountName, s.balance, s.isActive,
              s.createdAt, s.updatedAt,
              b.name AS bankName, b.key AS bankKey,
              COALESCE((SELECT SUM(t.amount - t.otherFees) FROM "BankTransaction" t
                         WHERE t.type = 'RECEIVE' AND t.toAccountId = s.bankAccountId
                           AND t.toAccountNumber = s.accountNumber AND t.isDeleted = 0), 0)
              - COALESCE((SELECT SUM(t.amount + t.otherFees - CASE WHEN t.advanceRole = 'WITHDRAWAL' THEN t.feeAmount ELSE 0 END) FROM "BankTransaction" t
                         WHERE t.type = 'TRANSFER' AND t.fromAccountId = s.bankAccountId
                           AND t.fromAccountNumber = s.accountNumber AND t.isDeleted = 0), 0)
              + COALESCE((SELECT SUM(i.amount) FROM "InternalTransfer" i
                           WHERE i.toShopAccountId = s.id AND i.isDeleted = 0), 0)
              - COALESCE((SELECT SUM(i.amount + i.bankCharges) FROM "InternalTransfer" i
                           WHERE i.fromShopAccountId = s.id AND i.isDeleted = 0), 0)
              + COALESCE((SELECT SUM(sas.actualAmount) FROM "ShopAdvanceSettlement" sas
                           WHERE sas.toShopAccountId = s.id AND sas.isDeleted = 0), 0)
              - COALESCE((SELECT SUM(sa.amount + sa.bankCharges) FROM "ShopAdvance" sa
                           WHERE sa.fromShopAccountId = s.id AND sa.isDeleted = 0), 0)
              + COALESCE((SELECT SUM(e.amount) FROM "ShopAccountEntry" e
                           WHERE e.shopAccountId = s.id), 0) AS calculatedBalance,
              (SELECT COUNT(*) FROM "BankTransaction" t
                WHERE ((t.toAccountId = s.bankAccountId AND t.toAccountNumber = s.accountNumber)
                   OR (t.fromAccountId = s.bankAccountId AND t.fromAccountNumber = s.accountNumber))
                  AND t.isDeleted = 0) AS txCount
         FROM "ShopBankAccount" s
         JOIN "BankAccount" b ON b.id = s.bankAccountId
        ${includeInactive ? '' : 'WHERE s.isActive = 1 AND b.isActive = 1'}
        ORDER BY b.name ASC, s.accountNumber ASC`,
    )
    .all() as Array<ShopBankAccountRow & { calculatedBalance: number; txCount: number }>;

  return rows.map((r) => ({
    ...r,
    // The stored balance is the opening balance; every movement since is added.
    balance: (r.balance ?? 0) + r.calculatedBalance,
  }));
}

export function getShopBankAccount(id: string, db: Db = getDatabase()): ShopBankAccountRow {
  const row = db
    .prepare(
      `SELECT s.id, s.bankAccountId, s.accountNumber, s.accountName, s.balance, s.isActive,
              s.createdAt, s.updatedAt,
              b.name AS bankName, b.key AS bankKey,
              COALESCE((SELECT SUM(t.amount - t.otherFees) FROM "BankTransaction" t
                         WHERE t.type = 'RECEIVE' AND t.toAccountId = s.bankAccountId
                           AND t.toAccountNumber = s.accountNumber AND t.isDeleted = 0), 0)
              - COALESCE((SELECT SUM(t.amount + t.otherFees - CASE WHEN t.advanceRole = 'WITHDRAWAL' THEN t.feeAmount ELSE 0 END) FROM "BankTransaction" t
                         WHERE t.type = 'TRANSFER' AND t.fromAccountId = s.bankAccountId
                           AND t.fromAccountNumber = s.accountNumber AND t.isDeleted = 0), 0)
              + COALESCE((SELECT SUM(i.amount) FROM "InternalTransfer" i
                           WHERE i.toShopAccountId = s.id AND i.isDeleted = 0), 0)
              - COALESCE((SELECT SUM(i.amount + i.bankCharges) FROM "InternalTransfer" i
                           WHERE i.fromShopAccountId = s.id AND i.isDeleted = 0), 0)
              + COALESCE((SELECT SUM(sas.actualAmount) FROM "ShopAdvanceSettlement" sas
                           WHERE sas.toShopAccountId = s.id AND sas.isDeleted = 0), 0)
              - COALESCE((SELECT SUM(sa.amount + sa.bankCharges) FROM "ShopAdvance" sa
                           WHERE sa.fromShopAccountId = s.id AND sa.isDeleted = 0), 0)
              + COALESCE((SELECT SUM(e.amount) FROM "ShopAccountEntry" e
                           WHERE e.shopAccountId = s.id), 0) AS calculatedBalance,
              (SELECT COUNT(*) FROM "BankTransaction" t
                WHERE ((t.toAccountId = s.bankAccountId AND t.toAccountNumber = s.accountNumber)
                   OR (t.fromAccountId = s.bankAccountId AND t.fromAccountNumber = s.accountNumber))
                  AND t.isDeleted = 0) AS txCount
         FROM "ShopBankAccount" s
         JOIN "BankAccount" b ON b.id = s.bankAccountId
        WHERE s.id = ?`,
    )
    .get(id) as (ShopBankAccountRow & { calculatedBalance: number; txCount: number }) | undefined;
  if (!row) throw errors.notFound('shop bank account');
  return {
    ...row,
    balance: (row.balance ?? 0) + row.calculatedBalance,
  };
}

export function saveShopBankAccount(
  input: SaveShopBankAccountInput,
  actor: SessionUser,
  db: Db = getDatabase(),
): ShopBankAccountRow {
  return transaction(() => {
    const bank = db
      .prepare(`SELECT id, name, key, isActive FROM "BankAccount" WHERE id = ?`)
      .get(input.bankAccountId) as { id: string; name: string; key: string; isActive: number } | undefined;
    if (!bank) {
      throw errors.validation('Please choose a valid bank or wallet provider.', {
        bankAccountId: 'Provider not found',
      });
    }

    const numberClash = db
      .prepare(
        `SELECT id FROM "ShopBankAccount"
          WHERE bankAccountId = ? AND accountNumber = ? COLLATE NOCASE AND id IS NOT ?`,
      )
      .get(input.bankAccountId, input.accountNumber.trim(), input.id ?? null) as { id: string } | undefined;
    if (numberClash) {
      throw errors.validation(`This account number is already registered under ${bank.name}.`, {
        accountNumber: 'Already registered',
      });
    }

    const now = nowInstant();

    if (input.id) {
      const before = db
        .prepare(
          `SELECT id, bankAccountId, accountNumber, accountName, isActive FROM "ShopBankAccount" WHERE id = ?`,
        )
        .get(input.id) as
        | { id: string; bankAccountId: string; accountNumber: string; accountName: string; isActive: number }
        | undefined;
      if (!before) throw errors.notFound('shop bank account');

      db.prepare(
        `UPDATE "ShopBankAccount"
            SET bankAccountId = ?, accountNumber = ?, accountName = ?, isActive = ?, updatedAt = ?
          WHERE id = ?`,
      ).run(
        input.bankAccountId,
        input.accountNumber.trim(),
        input.accountName.trim(),
        (input.isActive ?? true) ? 1 : 0,
        now,
        input.id,
      );

      recordAudit(
        {
          userId: actor.id,
          action: 'UPDATE',
          entityName: 'ShopBankAccount',
          entityId: input.id,
          summary: `Updated shop account "${input.accountNumber.trim()}" (${input.accountName.trim()}) under ${bank.name}`,
          oldValues: before,
          newValues: input,
        },
        db,
      );

      return getShopBankAccount(input.id, db);
    }

    const id = newId();
    db.prepare(
      `INSERT INTO "ShopBankAccount" (id, bankAccountId, accountNumber, accountName, balance, isActive, createdBy, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.bankAccountId,
      input.accountNumber.trim(),
      input.accountName.trim(),
      input.balance ?? 0,
      (input.isActive ?? true) ? 1 : 0,
      actor.id,
      now,
      now,
    );

    recordAudit(
      {
        userId: actor.id,
        action: 'CREATE',
        entityName: 'ShopBankAccount',
        entityId: id,
        summary: `Registered shop account "${input.accountNumber.trim()}" (${input.accountName.trim()}) under ${bank.name}`,
        newValues: input,
      },
      db,
    );

    return getShopBankAccount(id, db);
  }, db);
}

export function deleteShopBankAccount(
  id: string,
  actor: SessionUser,
  db: Db = getDatabase(),
): { deleted: true } {
  return transaction(() => {
    const before = getShopBankAccount(id, db);

    const inUseTransfer = db
      .prepare(
        `SELECT COUNT(*) AS c FROM "InternalTransfer" WHERE fromShopAccountId = ? OR toShopAccountId = ?`,
      )
      .get(id, id) as { c: number } | undefined;
    if (inUseTransfer && inUseTransfer.c > 0) {
      throw errors.invalidState(
        `"${before.accountNumber}" (${before.accountName}) has internal transfers recorded against it, so it cannot be deleted. Deactivate it instead.`,
      );
    }

    const inUseShopAdvance = db
      .prepare(
        `SELECT COUNT(*) AS c FROM "ShopAdvance" WHERE fromShopAccountId = ?`,
      )
      .get(id) as { c: number } | undefined;
    if (inUseShopAdvance && inUseShopAdvance.c > 0) {
      throw errors.invalidState(
        `"${before.accountNumber}" (${before.accountName}) has shop advances recorded against it, so it cannot be deleted. Deactivate it instead.`,
      );
    }

    const inUseSettlement = db
      .prepare(
        `SELECT COUNT(*) AS c FROM "ShopAdvanceSettlement" WHERE toShopAccountId = ?`,
      )
      .get(id) as { c: number } | undefined;
    if (inUseSettlement && inUseSettlement.c > 0) {
      throw errors.invalidState(
        `"${before.accountNumber}" (${before.accountName}) has shop advance repayments recorded against it, so it cannot be deleted. Deactivate it instead.`,
      );
    }

    const inUseEntries = db
      .prepare(`SELECT COUNT(*) AS c FROM "ShopAccountEntry" WHERE shopAccountId = ?`)
      .get(id) as { c: number };
    if (inUseEntries.c > 0) {
      throw errors.invalidState(
        `"${before.accountNumber}" (${before.accountName}) has sales, expenses or other payments recorded against it, so it cannot be deleted. Deactivate it instead.`,
      );
    }

    db.prepare(`DELETE FROM "ShopBankAccount" WHERE id = ?`).run(id);

    recordAudit(
      {
        userId: actor.id,
        action: 'DELETE',
        entityName: 'ShopBankAccount',
        entityId: id,
        summary: `Deleted shop account "${before.accountNumber}" (${before.accountName})`,
        oldValues: before,
      },
      db,
    );

    return { deleted: true as const };
  }, db);
}
export function getShopBankAccountHistory(
  rawQuery: ShopBankAccountHistoryQueryInput,
  db: Db = getDatabase(),
): ShopBankAccountHistoryResult {
  const query = zShopBankAccountHistoryQuery.parse(rawQuery);
  const account = getShopBankAccount(query.id, db);

  const items: ShopBankAccountTransactionItem[] = [];

  // 1. BankTransaction
  const bankTxRows = db
    .prepare(
      `SELECT t.id, t.transactionNumber, t.transactionDate, t.transactionDay,
              t.type, t.amount, t.feeBasisPoints, t.feeAmount, t.feeDirection, t.otherFees,
              t.fromAccountId, t.fromAccountNumber, t.fromName,
              t.toAccountId, t.toAccountNumber, t.toName,
              t.notes, t.advanceRole,
              fb.name AS fromBankName, fb.key AS fromBankKey,
              tb.name AS toBankName, tb.key AS toBankKey,
              u.fullName AS createdByName
         FROM "BankTransaction" t
         LEFT JOIN "BankAccount" fb ON fb.id = t.fromAccountId
         LEFT JOIN "BankAccount" tb ON tb.id = t.toAccountId
         LEFT JOIN "User" u ON u.id = t.createdBy
        WHERE ((t.toAccountId = ? AND t.toAccountNumber = ?)
           OR (t.fromAccountId = ? AND t.fromAccountNumber = ?))
          AND t.isDeleted = 0
        ORDER BY t.transactionDate ASC, t.createdAt ASC`,
    )
    .all(
      account.bankAccountId,
      account.accountNumber,
      account.bankAccountId,
      account.accountNumber,
    ) as Array<{
      id: string;
      transactionNumber: string;
      transactionDate: string;
      transactionDay: string;
      type: BankTransactionType;
      amount: number;
      feeBasisPoints: number;
      feeAmount: number;
      feeDirection: BankFeeDirection;
      otherFees: number;
      fromAccountId: string | null;
      fromAccountNumber: string;
      fromName: string;
      toAccountId: string | null;
      toAccountNumber: string;
      toName: string;
      notes: string | null;
      advanceRole: BankAdvanceRole | null;
      fromBankName: string | null;
      fromBankKey: string | null;
      toBankName: string | null;
      toBankKey: string | null;
      createdByName: string | null;
    }>;

  for (const t of bankTxRows) {
    const isToThis =
      t.toAccountId === account.bankAccountId && t.toAccountNumber === account.accountNumber;
    const isFromThis =
      t.fromAccountId === account.bankAccountId && t.fromAccountNumber === account.accountNumber;

    if (isToThis && isFromThis) {
      // same account transfer — count only once as IN
    }

    if (isToThis) {
      const netCredited = t.amount - (t.otherFees ?? 0);
      let typeLabel = 'Account Receive (Cash Out)';
      if (t.advanceRole === 'DEPOSIT') {
        typeLabel = 'Customer Advance Deposit';
      } else if (t.advanceRole === 'WITHDRAWAL') {
        typeLabel = 'Customer Advance Return';
      } else if (t.type === 'TRANSFER') {
        typeLabel = 'Account Transfer Received';
      }

      const fromLabel = t.fromName
        ? `${t.fromBankName ? t.fromBankName + ' · ' : ''}${t.fromName} (${t.fromAccountNumber || '-'})`
        : t.fromAccountNumber || '-';
      const toLabel = `${account.bankName} (${account.accountNumber}) · ${account.accountName}`;

      items.push({
        id: t.id,
        date: t.transactionDate,
        day: t.transactionDay,
        reference: t.transactionNumber,
        source: 'BANK_TRANSACTION',
        type: t.type,
        typeLabel,
        direction: 'IN',
        from: fromLabel,
        fromAccount: t.fromAccountNumber || undefined,
        to: toLabel,
        toAccount: account.accountNumber,
        amount: t.amount,
        inAmount: netCredited,
        outAmount: 0,
        feeAmount: t.feeAmount ?? 0,
        feeDirection: t.feeDirection,
        netAmount: netCredited,
        runningBalance: 0,
        notes: t.notes || null,
        createdByName: t.createdByName || null,
      });
    } else if (isFromThis) {
      const netDebited =
        t.amount + (t.otherFees ?? 0) - (t.advanceRole === 'WITHDRAWAL' ? (t.feeAmount ?? 0) : 0);
      let typeLabel = 'Account Transfer (Cash In)';
      if (t.advanceRole === 'WITHDRAWAL') {
        typeLabel = 'Customer Advance Withdrawal';
      } else if (t.type === 'RECEIVE') {
        typeLabel = 'Account Receive Sent';
      }

      const fromLabel = `${account.bankName} (${account.accountNumber}) · ${account.accountName}`;
      const toLabel = t.toName
        ? `${t.toBankName ? t.toBankName + ' · ' : ''}${t.toName} (${t.toAccountNumber || '-'})`
        : t.toAccountNumber || '-';

      items.push({
        id: t.id,
        date: t.transactionDate,
        day: t.transactionDay,
        reference: t.transactionNumber,
        source: 'BANK_TRANSACTION',
        type: t.type,
        typeLabel,
        direction: 'OUT',
        from: fromLabel,
        fromAccount: account.accountNumber,
        to: toLabel,
        toAccount: t.toAccountNumber || undefined,
        amount: t.amount,
        inAmount: 0,
        outAmount: netDebited,
        feeAmount: t.feeAmount ?? 0,
        feeDirection: t.feeDirection,
        netAmount: -netDebited,
        runningBalance: 0,
        notes: t.notes || null,
        createdByName: t.createdByName || null,
      });
    }
  }

  // 2. InternalTransfer
  const internalRows = db
    .prepare(
      `SELECT i.id, i.transferNumber, i.transferDate, i.transferDay,
              i.fromShopAccountId, i.toShopAccountId,
              i.fromAccountId, i.toAccountId,
              i.fromAccountNumber, i.fromAccountName,
              i.toAccountNumber, i.toAccountName,
              i.amount, i.bankCharges, i.notes,
              fb.name AS fromBankName, fb.key AS fromBankKey,
              tb.name AS toBankName, tb.key AS toBankKey,
              u.fullName AS createdByName
         FROM "InternalTransfer" i
         LEFT JOIN "BankAccount" fb ON fb.id = i.fromAccountId
         LEFT JOIN "BankAccount" tb ON tb.id = i.toAccountId
         LEFT JOIN "User" u ON u.id = i.createdBy
        WHERE (i.toShopAccountId = ? OR i.fromShopAccountId = ?)
          AND i.isDeleted = 0
        ORDER BY i.transferDate ASC, i.createdAt ASC`,
    )
    .all(account.id, account.id) as Array<{
      id: string;
      transferNumber: string;
      transferDate: string;
      transferDay: string;
      fromShopAccountId: string;
      toShopAccountId: string;
      fromAccountNumber: string;
      fromAccountName: string;
      toAccountNumber: string;
      toAccountName: string;
      amount: number;
      bankCharges: number;
      notes: string | null;
      fromBankName: string | null;
      fromBankKey: string | null;
      toBankName: string | null;
      toBankKey: string | null;
      createdByName: string | null;
    }>;

  for (const i of internalRows) {
    if (i.toShopAccountId === account.id) {
      items.push({
        id: i.id,
        date: i.transferDate,
        day: i.transferDay,
        reference: i.transferNumber,
        source: 'INTERNAL_TRANSFER',
        type: 'INTERNAL_TRANSFER_IN',
        typeLabel: 'Internal Transfer (Received)',
        direction: 'IN',
        from: `${i.fromBankName || 'Shop Account'} (${i.fromAccountNumber}) · ${i.fromAccountName}`,
        fromAccount: i.fromAccountNumber,
        to: `${account.bankName} (${account.accountNumber}) · ${account.accountName}`,
        toAccount: account.accountNumber,
        amount: i.amount,
        inAmount: i.amount,
        outAmount: 0,
        feeAmount: 0,
        netAmount: i.amount,
        runningBalance: 0,
        notes: i.notes || null,
        createdByName: i.createdByName || null,
      });
    } else if (i.fromShopAccountId === account.id) {
      items.push({
        id: i.id,
        date: i.transferDate,
        day: i.transferDay,
        reference: i.transferNumber,
        source: 'INTERNAL_TRANSFER',
        type: 'INTERNAL_TRANSFER_OUT',
        typeLabel: 'Internal Transfer (Sent)',
        direction: 'OUT',
        from: `${account.bankName} (${account.accountNumber}) · ${account.accountName}`,
        fromAccount: account.accountNumber,
        to: `${i.toBankName || 'Shop Account'} (${i.toAccountNumber}) · ${i.toAccountName}`,
        toAccount: i.toAccountNumber,
        amount: i.amount,
        inAmount: 0,
        outAmount: i.amount + i.bankCharges,
        feeAmount: i.bankCharges,
        netAmount: -(i.amount + i.bankCharges),
        runningBalance: 0,
        notes: i.notes || null,
        createdByName: i.createdByName || null,
      });
    }
  }

  // 3. ShopAdvance (money sent OUT from this account)
  const advanceRows = db
    .prepare(
      `SELECT sa.id, sa.advanceNumber, sa.advanceDate, sa.advanceDay,
              sa.recipientName, sa.recipientPhone,
              sa.toBankName, sa.toAccountNumber, sa.toAccountName,
              sa.toType,
              sa.amount, sa.bankCharges, sa.notes,
              u.fullName AS createdByName
         FROM "ShopAdvance" sa
         LEFT JOIN "User" u ON u.id = sa.createdBy
        WHERE sa.fromShopAccountId = ?
          AND sa.isDeleted = 0
        ORDER BY sa.advanceDate ASC, sa.createdAt ASC`,
    )
    .all(account.id) as Array<{
      id: string;
      advanceNumber: string;
      advanceDate: string;
      advanceDay: string;
      recipientName: string;
      recipientPhone: string | null;
      toBankName: string | null;
      toAccountNumber: string | null;
      toAccountName: string | null;
      toType: string;
      amount: number;
      bankCharges: number;
      notes: string | null;
      createdByName: string | null;
    }>;

  for (const sa of advanceRows) {
    const toLabel =
      sa.toType === 'CASH'
        ? `${sa.recipientName}${sa.recipientPhone ? ' (' + sa.recipientPhone + ')' : ''} (Cash)`
        : `${sa.recipientName}${sa.recipientPhone ? ' (' + sa.recipientPhone + ')' : ''}${
            sa.toAccountNumber
              ? ' · ' + (sa.toBankName || 'Account') + ': ' + sa.toAccountNumber
              : ''
          }`;
    items.push({
      id: sa.id,
      date: sa.advanceDate,
      day: sa.advanceDay,
      reference: sa.advanceNumber,
      source: 'SHOP_ADVANCE',
      type: 'SHOP_ADVANCE',
      typeLabel: 'Shop Advance',
      direction: 'OUT',
      from: `${account.bankName} (${account.accountNumber}) · ${account.accountName}`,
      fromAccount: account.accountNumber,
      to: toLabel,
      toAccount: sa.toAccountNumber || undefined,
      amount: sa.amount,
      inAmount: 0,
      outAmount: sa.amount + sa.bankCharges,
      feeAmount: sa.bankCharges,
      netAmount: -(sa.amount + sa.bankCharges),
      runningBalance: 0,
      notes: sa.notes || null,
      createdByName: sa.createdByName || null,
    });
  }

  // 4. ShopAdvanceSettlement (repayments received INTO this account)
  const settlementRows = db
    .prepare(
      `SELECT sas.id, sas.settlementNumber, sas.settlementDate, sas.settlementDay,
              sas.amount, sas.feeBasisPoints, sas.feeAmount, sas.feeDirection, sas.actualAmount,
              sas.notes,
              sa.advanceNumber, sa.recipientName, sa.recipientPhone,
              u.fullName AS createdByName
         FROM "ShopAdvanceSettlement" sas
         JOIN "ShopAdvance" sa ON sa.id = sas.shopAdvanceId
         LEFT JOIN "User" u ON u.id = sas.createdBy
        WHERE sas.toShopAccountId = ?
          AND sas.isDeleted = 0
        ORDER BY sas.settlementDate ASC, sas.createdAt ASC`,
    )
    .all(account.id) as Array<{
      id: string;
      settlementNumber: string;
      settlementDate: string;
      settlementDay: string;
      amount: number;
      feeBasisPoints: number;
      feeAmount: number;
      feeDirection: BankFeeDirection;
      actualAmount: number;
      notes: string | null;
      advanceNumber: string;
      recipientName: string;
      recipientPhone: string | null;
      createdByName: string | null;
    }>;

  for (const sas of settlementRows) {
    const actual = sas.actualAmount || sas.amount;
    const fromLabel = `${sas.recipientName}${sas.recipientPhone ? ' (' + sas.recipientPhone + ')' : ''} (Adv #${sas.advanceNumber})`;
    items.push({
      id: sas.id,
      date: sas.settlementDate,
      day: sas.settlementDay,
      reference: sas.settlementNumber,
      source: 'SHOP_ADVANCE_SETTLEMENT',
      type: 'REPAYMENT',
      typeLabel: 'Advance Repayment Received',
      direction: 'IN',
      from: fromLabel,
      to: `${account.bankName} (${account.accountNumber}) · ${account.accountName}`,
      toAccount: account.accountNumber,
      amount: sas.amount,
      inAmount: actual,
      outAmount: 0,
      feeAmount: sas.feeAmount ?? 0,
      feeDirection: sas.feeDirection,
      netAmount: actual,
      runningBalance: 0,
      notes: sas.notes || null,
      createdByName: sas.createdByName || null,
    });
  }

  // 5. Sales, service payments, expenses, product purchases, refunds
  const entryRows = db
    .prepare(
      `SELECT e.id, e.entryDate, e.entryDay, e.amount, e.source, e.reference, e.notes,
              u.fullName AS createdByName
         FROM "ShopAccountEntry" e
         LEFT JOIN "User" u ON u.id = e.createdBy
        WHERE e.shopAccountId = ?`,
    )
    .all(account.id) as Array<{
      id: string;
      entryDate: string;
      entryDay: string;
      amount: number;
      source: string;
      reference: string;
      notes: string | null;
      createdByName: string | null;
    }>;
  const accountLabel = `${account.bankName} (${account.accountNumber}) · ${account.accountName}`;
  for (const e of entryRows) {
    const isIn = e.amount > 0;
    items.push({
      id: e.id,
      date: e.entryDate,
      day: e.entryDay,
      reference: e.reference,
      source: 'SHOP_ACCOUNT_ENTRY',
      type: e.source,
      typeLabel: e.source,
      direction: isIn ? 'IN' : 'OUT',
      from: isIn ? e.source : accountLabel,
      to: isIn ? accountLabel : e.source,
      amount: Math.abs(e.amount),
      inAmount: isIn ? e.amount : 0,
      outAmount: isIn ? 0 : -e.amount,
      feeAmount: 0,
      netAmount: e.amount,
      runningBalance: 0,
      notes: e.notes,
      createdByName: e.createdByName,
    });
  }

  // Sort chronologically (date ASC, id ASC) to compute running balance
  items.sort((a, b) => {
    const d = a.date.localeCompare(b.date);
    if (d !== 0) return d;
    return a.id.localeCompare(b.id);
  });

  // Compute running balance from 0 (opening = current balance - net of all transactions)
  const totalIn = items.reduce((sum, item) => sum + item.inAmount, 0);
  const totalOut = items.reduce((sum, item) => sum + item.outAmount, 0);
  const net = totalIn - totalOut;
  const currentBalance = account.balance ?? 0;
  const openingBalance = currentBalance - net;

  let running = openingBalance;
  for (const item of items) {
    if (item.direction === 'IN') {
      running += item.inAmount;
    } else {
      running -= item.outAmount;
    }
    item.runningBalance = running;
  }

  // Apply filters (direction, search, date range) AFTER running balance computed
  let filtered = items;
  if (query.direction && query.direction !== 'ALL') {
    filtered = filtered.filter((i) => i.direction === query.direction);
  }
  if (query.from) {
    filtered = filtered.filter((i) => i.day >= query.from!);
  }
  if (query.to) {
    filtered = filtered.filter((i) => i.day <= query.to!);
  }
  if (query.search && query.search.trim()) {
    const s = query.search.toLowerCase().trim();
    filtered = filtered.filter(
      (i) =>
        i.reference.toLowerCase().includes(s) ||
        i.from.toLowerCase().includes(s) ||
        i.to.toLowerCase().includes(s) ||
        i.typeLabel.toLowerCase().includes(s) ||
        (i.notes && i.notes.toLowerCase().includes(s)) ||
        (i.createdByName && i.createdByName.toLowerCase().includes(s)),
    );
  }

  // Reverse so newest is first in the list
  filtered.reverse();

  return {
    account: {
      ...account,
      isActive: (account.isActive ? 1 : 0) as 0 | 1,
    },
    openingBalance,
    currentBalance,
    totalIn,
    totalOut,
    net,
    transactions: filtered,
  };
}

export interface BankTransactionRow {
  id: string;
  transactionNumber: string;
  type: BankTransactionType;
  transactionDate: string;
  transactionDay: string;
  fromAccountId: string | null;
  fromAccountName: string | null;
  fromAccountKey: string | null;
  fromAccountNumber: string | null;
  fromName: string | null;
  toAccountId: string | null;
  toAccountName: string | null;
  toAccountKey: string | null;
  toAccountNumber: string | null;
  toName: string | null;
  amount: number;
  /** Basis points of the amount: 50 == 0.5%. */
  feeBasisPoints: number;
  /** Minor units, worked out here and stored  Enever recomputed on read. */
  feeAmount: number;
  feeDirection: BankFeeDirection;
  /** Minor units, typed by the user and added to the actual amount. */
  otherFees: number;
  /** Set when this movement is part of a customer advance. */
  advanceRole: BankAdvanceRole | null;
  /** On a withdrawal, the deposit it draws down. */
  advanceDepositId: string | null;
  notes: string | null;
  isDeleted: number;
  deletedReason: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
}

const BANK_TRANSACTION_SELECT = `
  SELECT t.id, t.transactionNumber, t.type, t.transactionDate, t.transactionDay,
         t.fromAccountId, f.name AS fromAccountName, f.key AS fromAccountKey,
         t.fromAccountNumber, t.fromName,
         t.toAccountId, o.name AS toAccountName, o.key AS toAccountKey,
         t.toAccountNumber, t.toName,
         t.amount, t.feeBasisPoints, t.feeAmount, t.feeDirection, t.otherFees,
         t.advanceRole, t.advanceDepositId,
         t.notes, t.isDeleted, t.deletedReason,
         t.createdBy, u.fullName AS createdByName, t.createdAt
    FROM "BankTransaction" t
    LEFT JOIN "BankAccount" f ON f.id = t.fromAccountId
    LEFT JOIN "BankAccount" o ON o.id = t.toAccountId
    LEFT JOIN "User" u ON u.id = t.createdBy
`;

export function listBankTransactions(
  query: BankTransactionListQuery,
  db: Db = getDatabase(),
): {
  rows: BankTransactionRow[];
  total: number;
  /**
   * By TYPE, not by direction — every listed row is one or the other, so these
   * two add up to the total value on screen.
   *
   * Deliberately not named like the overview's received/transferred, which count
   * money IN and OUT of each account: an account-to-account transfer is out of
   * one and into another, and confusing the two pairs of figures is how a screen
   * ends up showing two different "totals" for the same rows.
   */
  transferTotal: number;
  receiveTotal: number;
} {
  const where: string[] = [];
  const params: unknown[] = [];

  if (query.deletedOnly) where.push('t.isDeleted = 1');
  else if (!query.includeDeleted) where.push('t.isDeleted = 0');
  // Advance deposits and withdrawals live on the Advances tab only.
  where.push('t.advanceRole IS NULL');

  if (query.from) {
    where.push('t.transactionDay >= ?');
    params.push(query.from);
  }
  if (query.to) {
    where.push('t.transactionDay <= ?');
    params.push(query.to);
  }
  if (query.type) {
    where.push('t.type = ?');
    params.push(query.type);
  }
  if (query.accountId) {
    // Either side: "show me everything that touched this account".
    where.push('(t.fromAccountId = ? OR t.toAccountId = ?)');
    params.push(query.accountId, query.accountId);
  }
  if (query.shopAccountId) {
    // Same matching rule as the shop account's own balance and history.
    where.push(
      `EXISTS (SELECT 1 FROM "ShopBankAccount" s WHERE s.id = ?
        AND ((t.toAccountId = s.bankAccountId AND t.toAccountNumber = s.accountNumber)
          OR (t.fromAccountId = s.bankAccountId AND t.fromAccountNumber = s.accountNumber)))`,
    );
    params.push(query.shopAccountId);
  }
  if (query.search) {
    where.push(
      `(t.transactionNumber LIKE ? COLLATE NOCASE OR t.fromName LIKE ? COLLATE NOCASE
        OR t.toName LIKE ? COLLATE NOCASE OR t.notes LIKE ? COLLATE NOCASE
        OR t.fromAccountNumber LIKE ? OR t.toAccountNumber LIKE ?
        OR f.name LIKE ? COLLATE NOCASE OR f.key LIKE ? COLLATE NOCASE
        OR o.name LIKE ? COLLATE NOCASE OR o.key LIKE ? COLLATE NOCASE)`,
    );
    const like = `%${query.search}%`;
    params.push(like, like, like, like, like, like, like, like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  // The joins are needed even for the aggregate, because the search matches
  // account names and keys.
  const aggregate = db
    .prepare(
      `SELECT COUNT(*) AS n,
              -- Deleted rows may be listed for checking, but never counted.
              COALESCE(SUM(CASE WHEN t.type = 'TRANSFER' AND t.isDeleted = 0 THEN t.amount ELSE 0 END), 0) AS transferTotal,
              COALESCE(SUM(CASE WHEN t.type = 'RECEIVE' AND t.isDeleted = 0 THEN t.amount ELSE 0 END), 0) AS receiveTotal
         FROM "BankTransaction" t
         LEFT JOIN "BankAccount" f ON f.id = t.fromAccountId
         LEFT JOIN "BankAccount" o ON o.id = t.toAccountId
        ${whereSql}`,
    )
    .get(...params) as { n: number; transferTotal: number; receiveTotal: number };

  const rows = db
    .prepare(`${BANK_TRANSACTION_SELECT} ${whereSql} ORDER BY t.transactionDate DESC, t.createdAt DESC LIMIT ? OFFSET ?`)
    .all(...params, query.pageSize, query.page * query.pageSize) as BankTransactionRow[];

  return {
    rows,
    total: aggregate.n,
    transferTotal: aggregate.transferTotal,
    receiveTotal: aggregate.receiveTotal,
  };
}

export function getBankTransaction(id: string, db: Db = getDatabase()): BankTransactionRow {
  const row = db.prepare(`${BANK_TRANSACTION_SELECT} WHERE t.id = ?`).get(id) as
    | BankTransactionRow
    | undefined;
  if (!row) throw errors.notFound('transaction');
  return row;
}

/** An account that may be used on a new movement: it must exist and be switched on. */
function usableAccount(id: string, db: Db): { id: string; name: string; key: string } {
  const row = db
    .prepare(`SELECT id, name, key, isActive FROM "BankAccount" WHERE id = ?`)
    .get(id) as { id: string; name: string; key: string; isActive: number } | undefined;
  if (!row) throw errors.notFound('account');
  if (!row.isActive) {
    throw errors.invalidState(
      `"${row.name}" (${row.key}) is switched off, so no new transaction can be recorded ` +
        `against it. Switch it back on first.`,
    );
  }
  return { id: row.id, name: row.name, key: row.key };
}

/**
 * Automatically adjusts cash in hand when an ordinary transaction moves cash in or out of the shop.
 *
 * An Account Transfer (Cash In) receives cash from the customer, adding actual amount to cash in hand.
 * A Receive (Cash Out) pays cash to the customer, deducting actual amount from cash in hand.
 */
export function adjustCashInHand(
  delta: number,
  source: string,
  note: string,
  actorId: string,
  db: Db,
): void {
  const current = cashInHand(db);
  const newAmount = current.amount + delta;
  const countId = newId();
  const now = nowInstant();

  db.prepare(
    `INSERT INTO "CashCount" (id, amount, countedAt, countedDay, source, notes, createdBy, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(countId, newAmount, now, businessDay(), source, note, actorId, now);
}

/**
 * Refuses to take more out of cash in hand (no account) or a shop account
 * than it holds. Every outgoing movement goes through this.
 */
export function ensureAvailable(shopAccountId: string | null | undefined, need: number, db: Db): void {
  if (need <= 0) return;
  const account = shopAccountId ? getShopBankAccount(shopAccountId, db) : null;
  const balance = account ? account.balance : cashInHand(db).amount;
  if (need > balance) {
    const place = account ? `${account.bankName} ${account.accountNumber}` : 'cash in hand';
    throw errors.validation(`Not enough in ${place}: the balance is ${formatMoney(balance)}.`, {
      amount: `More than the ${formatMoney(balance)} in ${place}`,
    });
  }
}

/** The registered shop account behind a bank + number, if there is one. */
function shopAccountIdOf(bankAccountId: string | null | undefined, number: string | null | undefined, db: Db): string | null {
  if (!bankAccountId || !number) return null;
  const row = db
    .prepare(`SELECT id FROM "ShopBankAccount" WHERE bankAccountId = ? AND accountNumber = ?`)
    .get(bankAccountId, number) as { id: string } | undefined;
  return row?.id ?? null;
}

export function createBankTransaction(
  input: CreateBankTransactionInput,
  actor: SessionUser,
  db: Db = getDatabase(),
): BankTransactionRow {
  // An ordinary movement is never part of an advance. The link is set only by
  // openBankAdvance and withdrawFromBankAdvance, which is why it is a parameter
  // of the internal writer and not a field the renderer could send.
  return transaction(() => {
    // Cash In: the account sends the amount and the bank charges. Only a
    // registered shop account has a balance to check.
    const fromShopAccountId =
      input.type === 'TRANSFER' ? shopAccountIdOf(input.fromAccountId, input.fromAccountNumber, db) : null;
    if (fromShopAccountId) {
      ensureAvailable(fromShopAccountId, addMoney(input.amount, input.otherFees ?? 0), db);
    }
    // Cash In: the shop gives the fee. Cash Out: the shop keeps it. Fixed by the
    // type so the two can never be recorded the wrong way round.
    const row = insertMovement(
      { ...input, feeDirection: input.type === 'TRANSFER' ? 'PAY' : 'RECEIVE' },
      null,
      actor,
      db,
    );
    const actual = amountAfterFee(row.amount, row.feeAmount, row.feeDirection, row.type);
    if (row.type === 'TRANSFER') {
      adjustCashInHand(actual, 'Cash In', `Account Transfer (Cash In) · ${row.transactionNumber}`, actor.id, db);
    } else if (row.type === 'RECEIVE') {
      ensureAvailable(null, actual, db);
      adjustCashInHand(-actual, 'Cash Out', `Receive (Cash Out) · ${row.transactionNumber}`, actor.id, db);
    }
    return row;
  }, db);
}

/** How a movement belongs to a customer advance, when it does. */
interface AdvanceLink {
  role: BankAdvanceRole;
  /** The deposit a withdrawal draws down; null on the deposit itself. */
  depositId: string | null;
  /** Shown in the audit line, so the trail reads as one story. */
  depositNumber?: string;
}

/**
 * Writes one movement. Runs inside the caller's database transaction.
 *
 * Separate from createBankTransaction so that the advance functions can do
 * their own checks — what is still owed on a deposit — inside the SAME
 * transaction as the write, rather than reading a figure in one and writing
 * against it in another.
 */
function insertMovement(
  input: CreateBankTransactionInput,
  advance: AdvanceLink | null,
  actor: SessionUser,
  db: Db,
): BankTransactionRow {
  {
    // Checked here as well as at the IPC boundary, because the balances in
    // bankingOverview are only arithmetic that adds up while this holds — and
    // this function is also reachable directly from tests and future callers.
    if (input.type === 'TRANSFER' && !input.fromAccountId && advance?.role !== 'WITHDRAWAL') {
      throw errors.validation('Choose which of your accounts the money left.', {
        fromAccountId: 'Required for a transfer',
      });
    }
    if (input.type === 'RECEIVE' && !input.toAccountId && advance?.role !== 'DEPOSIT') {
      throw errors.validation('Choose which of your accounts the money arrived in.', {
        toAccountId: 'Required for a receipt',
      });
    }
    // Both sides may be the same account; see the note in shared/validation.ts.
    if (input.amount <= 0) {
      throw errors.validation('Amount must be more than zero.', { amount: 'Required' });
    }

    const from = input.fromAccountId ? usableAccount(input.fromAccountId, db) : null;
    const to = input.toAccountId ? usableAccount(input.toAccountId, db) : null;

    const id = newId();
    const number = nextNumber('banking', db);
    const now = nowInstant();
    // The form supplies a local wall-clock date and time; the instant is derived
    // from the shop's own clock so the day column and the instant always agree.
    const transactionDate = localDateTimeToInstant(input.transactionAt);
    const transactionDay = localDateTimeToDay(input.transactionAt);

    // The fee is calculated HERE, from the amount and the rate, and never taken
    // from the renderer — the same rule the cart follows for prices (§68). The
    // form shows a running figure with this exact function, so what the user saw
    // and what is stored cannot drift apart.
    const { feeAmount, feeBasisPoints } = resolveFee(
      input.amount,
      input.feeBasisPoints,
      input.feeAmount,
      input.feeIncluded,
    );

    db.prepare(
      `INSERT INTO "BankTransaction" (id, transactionNumber, type, transactionDate, transactionDay,
         fromAccountId, fromAccountNumber, fromName, toAccountId, toAccountNumber, toName,
         amount, feeBasisPoints, feeAmount, feeDirection, otherFees, advanceRole, advanceDepositId,
         notes, isDeleted, deletedReason, createdBy, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
    ).run(
      id,
      number,
      input.type,
      transactionDate,
      transactionDay,
      input.fromAccountId ?? null,
      input.fromAccountNumber,
      input.fromName,
      input.toAccountId ?? null,
      input.toAccountNumber ? input.toAccountNumber.trim() : null,
      input.toName ? input.toName.trim() : null,
      input.amount,
      feeBasisPoints,
      feeAmount,
      input.feeDirection,
      input.otherFees ?? 0,
      advance?.role ?? null,
      advance?.depositId ?? null,
      input.notes ?? null,
      actor.id,
      now,
      now,
    );

    // Names the bank when it is one of ours, and always the number that was typed.
    const side = (
      bank: { name: string; key: string } | null,
      accountNumber: string | null | undefined,
      holder: string | null | undefined,
    ) => `${bank ? `${bank.name} (${bank.key}) ` : ''}${accountNumber ? `${accountNumber} ` : ''}${holder ?? ''}`.trim();
    const route = [
      side(from, input.fromAccountNumber, input.fromName),
      side(to, input.toAccountNumber, input.toName),
    ].join(' → ');

    recordAudit(
      {
        userId: actor.id,
        action: 'CREATE',
        entityName: 'BankTransaction',
        entityId: id,
        summary:
          `${advance ? BANK_ADVANCE_ROLE_LABELS[advance.role] : BANK_TRANSACTION_TYPE_LABELS[input.type]}` +
          ` ${number} — ${input.amount}, ${route}` +
          (advance?.depositNumber ? ` (from ${advance.depositNumber})` : '') +
          (feeAmount > 0
            ? ` (fee ${feeAmount} ${BANK_FEE_DIRECTION_LABELS[input.feeDirection].toLowerCase()})`
            : '') +
          (input.feeIncluded ? ' (fee included in the amount)' : '') +
          (input.otherFees ? ` (other fees ${input.otherFees})` : ''),
        // The calculated fee too, not just the rate that was sent in.
        newValues: { ...input, feeBasisPoints, feeAmount, advanceRole: advance?.role ?? null },
      },
      db,
    );

    return getBankTransaction(id, db);
  }
}

/**
 * Soft delete, administrators only (enforced by the channel's permission).
 *
 * The row stays so that a balance somebody wrote down last month can still be
 * explained, and so the audit trail has something to point at.
 */
export function deleteBankTransaction(
  id: string,
  reason: string,
  actor: SessionUser,
  db: Db = getDatabase(),
): void {
  transaction(() => {
    const before = getBankTransaction(id, db);
    if (before.isDeleted) return;

    // A deposit that withdrawals still draw on cannot go first: the withdrawals
    // would then be paying out of nothing, and what the customer is owed would
    // read as negative. Deleting a WITHDRAWAL is always allowed — its money
    // simply goes back on the advance, which is worked out on read.
    if (before.advanceRole === 'DEPOSIT' && before.advanceDepositId) {
      // A "receive more": refused while withdrawals already pay out of it.
      const { advance } = getBankAdvance(before.advanceDepositId, db);
      if (advance.remaining < before.amount) {
        throw errors.invalidState(
          `Withdrawals from ${advance.transactionNumber} already use part of ${before.transactionNumber}. ` +
            'Delete a withdrawal first.',
        );
      }
    } else if (before.advanceRole === 'DEPOSIT') {
      const topUps = (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM "BankTransaction"
              WHERE advanceDepositId = ? AND advanceRole = 'DEPOSIT' AND isDeleted = 0`,
          )
          .get(id) as { n: number }
      ).n;
      if (topUps > 0) {
        throw errors.invalidState(
          `${before.transactionNumber} has ${topUps} later receipt${topUps === 1 ? '' : 's'} on it. Delete ${topUps === 1 ? 'that' : 'those'} first.`,
        );
      }
      const live = liveWithdrawalCount(id, db);
      if (live > 0) {
        const one = live === 1;
        throw errors.invalidState(
          `${before.transactionNumber} is an advance with ${live} withdrawal${one ? '' : 's'} ` +
            `recorded against it. Delete ${one ? 'that withdrawal' : 'those withdrawals'} first.`,
        );
      }
    }

    db.prepare(
      `UPDATE "BankTransaction" SET isDeleted = 1, deletedReason = ?, updatedAt = ? WHERE id = ?`,
    ).run(reason, nowInstant(), id);

    // If an ordinary transaction that adjusted cash in hand is deleted, reverse its cash adjustment.
    // Balance adjustments never touch cash in hand, so skip them.
    const isBalanceAdjustment =
      before.fromName === 'Balance adjustment' || before.toName === 'Balance adjustment';
    if (before.advanceRole === null && !isBalanceAdjustment) {
      const actual = amountAfterFee(before.amount, before.feeAmount, before.feeDirection, before.type);
      if (before.type === 'TRANSFER') {
        adjustCashInHand(-actual, 'Reversal', `Deleted ${before.transactionNumber} (${reason})`, actor.id, db);
      } else if (before.type === 'RECEIVE') {
        adjustCashInHand(actual, 'Reversal', `Deleted ${before.transactionNumber} (${reason})`, actor.id, db);
      }
    } else if (before.advanceRole === 'WITHDRAWAL' && (!before.fromAccountId || before.toName?.toLowerCase() === 'cash')) {
      adjustCashInHand(
        subtractMoney(before.amount, before.feeAmount),
        'Reversal', `Deleted withdrawal ${before.transactionNumber} (${reason})`,
        actor.id,
        db,
      );
    } else if (before.advanceRole === 'DEPOSIT' && before.toName !== OLD_RECORD && (!before.toAccountId || before.toName?.toLowerCase() === 'cash' || before.toName?.toLowerCase() === 'cash in hand')) {
      const actual = amountAfterFee(before.amount, before.feeAmount, before.feeDirection, before.type);
      adjustCashInHand(-actual, 'Reversal', `Deleted advance deposit ${before.transactionNumber} (${reason})`, actor.id, db);
    }

    recordAudit(
      {
        userId: actor.id,
        action: 'DELETE',
        entityName: 'BankTransaction',
        entityId: id,
        summary: `Deleted ${before.transactionNumber} (${before.amount}) — ${reason}`,
        oldValues: before,
      },
      db,
    );
  }, db);
}

// -----------------------------------------------------------------------------
// Customer advances
// -----------------------------------------------------------------------------

/**
 * One advance: the deposit that opened it, and what has happened since.
 *
 * It IS the deposit row — same number, same accounts, same fee — with the
 * running figures added. The customer is the deposit's From side: the name and
 * number on the account the money came from.
 *
 * WHAT IS OWED IS THE AMOUNT, NOT THE AMOUNT AFTER FEES. A deposit of 3,000,000
 * leaves 3,000,000 to collect whatever fee was charged on the way in, and a
 * withdrawal of 1,000,000 takes exactly 1,000,000 off it. Fees are the shop's
 * own income and costs, recorded on each movement and totalled on the Banking
 * strip; letting them move the customer's balance as well would make what a
 * customer is owed depend on a percentage typed on a different day.
 */
export interface BankAdvanceRow extends BankTransactionRow {
  /** This deposit plus every live "receive more" on it. */
  received: number;
  /** Live withdrawals, added up. */
  withdrawn: number;
  /** received - withdrawn. What the shop still holds for this customer. */
  remaining: number;
  withdrawalCount: number;
  lastWithdrawalDate: string | null;
  status: BankAdvanceStatus;
}

/**
 * Every live deposit with its withdrawals summed alongside.
 *
 * Built on BANK_TRANSACTION_SELECT rather than beside it, so an advance carries
 * exactly the columns a transaction does and the two cannot drift. A deleted
 * withdrawal does not count — its money is back on the advance. A deleted
 * deposit is kept here (flagged isDeleted) so it can be looked at; every total
 * filters it out.
 */
const BANK_ADVANCE_SELECT = `
  SELECT a.*, a.received - a.withdrawn AS remaining
    FROM (
      SELECT d.*,
             -- "Receive more": later deposits pointing at this one add to the same advance.
             d.amount + COALESCE((SELECT SUM(m.amount) FROM "BankTransaction" m
                                   WHERE m.advanceDepositId = d.id AND m.advanceRole = 'DEPOSIT'
                                     AND m.isDeleted = 0), 0) AS received,
             COALESCE((SELECT SUM(w.amount) FROM "BankTransaction" w
                        WHERE w.advanceDepositId = d.id AND w.advanceRole = 'WITHDRAWAL'
                          AND w.isDeleted = 0), 0) AS withdrawn,
             (SELECT COUNT(*) FROM "BankTransaction" w
               WHERE w.advanceDepositId = d.id AND w.advanceRole = 'WITHDRAWAL'
                 AND w.isDeleted = 0) AS withdrawalCount,
             (SELECT MAX(w.transactionDate) FROM "BankTransaction" w
               WHERE w.advanceDepositId = d.id AND w.advanceRole = 'WITHDRAWAL'
                 AND w.isDeleted = 0) AS lastWithdrawalDate
        FROM (${BANK_TRANSACTION_SELECT}
               WHERE t.advanceRole = 'DEPOSIT' AND t.advanceDepositId IS NULL) d
    ) a
`;

function withStatus(row: Omit<BankAdvanceRow, 'status'>): BankAdvanceRow {
  return { ...row, status: row.remaining > 0 ? 'OPEN' : 'SETTLED' };
}

function liveWithdrawalCount(depositId: string, db: Db): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM "BankTransaction"
          WHERE advanceDepositId = ? AND advanceRole = 'WITHDRAWAL' AND isDeleted = 0`,
      )
      .get(depositId) as { n: number }
  ).n;
}

export function listBankAdvances(
  query: Omit<BankAdvanceListQuery, 'includeDeleted'> & { includeDeleted?: boolean },
  db: Db = getDatabase(),
): {
  rows: BankAdvanceRow[];
  total: number;
  /**
   * Everything still owed to customers, across EVERY open advance — not just
   * the ones the search matches. It answers "how much of the money in my
   * accounts is not mine", which a search box must not be able to shrink.
   */
  heldTotal: number;
  openCount: number;
} {
  const where: string[] = [];
  const params: unknown[] = [];

  if (query.status === 'DELETED') where.push('a.isDeleted = 1');
  else if (!query.includeDeleted) where.push('a.isDeleted = 0');
  if (query.status === 'OPEN') where.push('a.remaining > 0');
  if (query.status === 'SETTLED') where.push('a.remaining <= 0');

  if (query.search) {
    where.push(
      `(a.transactionNumber LIKE ? COLLATE NOCASE OR a.fromName LIKE ? COLLATE NOCASE
        OR a.fromAccountNumber LIKE ? OR a.notes LIKE ? COLLATE NOCASE
        OR a.toAccountName LIKE ? COLLATE NOCASE OR a.toAccountKey LIKE ? COLLATE NOCASE)`,
    );
    const like = `%${query.search}%`;
    params.push(like, like, like, like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const total = (
    db
      .prepare(`SELECT COUNT(*) AS n FROM (${BANK_ADVANCE_SELECT}) a ${whereSql}`)
      .get(...params) as { n: number }
  ).n;

  const rows = (
    db
      .prepare(
        `SELECT * FROM (${BANK_ADVANCE_SELECT}) a ${whereSql}
          -- Latest activity first: a withdrawal brings its advance back to the top.
          ORDER BY MAX(a.transactionDate, COALESCE(a.lastWithdrawalDate, a.transactionDate)) DESC,
                   a.createdAt DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, query.pageSize, query.page * query.pageSize) as Array<
      Omit<BankAdvanceRow, 'status'>
    >
  ).map(withStatus);

  const held = db
    .prepare(
      `SELECT COALESCE(SUM(a.remaining), 0) AS heldTotal, COUNT(*) AS openCount
         FROM (${BANK_ADVANCE_SELECT}) a WHERE a.isDeleted = 0 AND a.remaining > 0`,
    )
    .get() as { heldTotal: number; openCount: number };

  return { rows, total, heldTotal: held.heldTotal, openCount: held.openCount };
}

/**
 * One advance with its withdrawals, oldest first — the order they happened in.
 * Deleted withdrawals are included (flagged isDeleted) so they can be checked;
 * the advance's own figures already leave them out.
 */
export function getBankAdvance(
  id: string,
  db: Db = getDatabase(),
): { advance: BankAdvanceRow; withdrawals: BankTransactionRow[]; topUps: BankTransactionRow[] } {
  const row = db.prepare(`SELECT * FROM (${BANK_ADVANCE_SELECT}) a WHERE a.id = ?`).get(id) as
    | Omit<BankAdvanceRow, 'status'>
    | undefined;
  if (!row) throw errors.notFound('advance');

  const linked = (role: BankAdvanceRole) =>
    db
      .prepare(
        `${BANK_TRANSACTION_SELECT}
          WHERE t.advanceDepositId = ? AND t.advanceRole = ?
          ORDER BY t.transactionDate ASC, t.createdAt ASC`,
      )
      .all(id, role) as BankTransactionRow[];

  return { advance: withStatus(row), withdrawals: linked('WITHDRAWAL'), topUps: linked('DEPOSIT') };
}

/**
 * A customer's money arriving, to be collected later. Always a RECEIVE into one
 * of the shop's accounts, so it counts in that account's balance from today —
 * which is where the money actually is.
 */
export function openBankAdvance(
  input: OpenBankAdvanceInput,
  actor: SessionUser,
  db: Db = getDatabase(),
): BankAdvanceRow {
  return transaction(() => {
    // Entered from old records: the money is already wherever it went, so nothing moves now.
    const isOld = input.depositMethod === 'old';
    const isCash =
      !isOld &&
      (input.depositMethod === 'cash' ||
        input.toName?.trim().toLowerCase() === 'cash' ||
        input.toName?.trim().toLowerCase() === 'cash in hand' ||
        (!input.toAccountId &&
          (!input.toAccountNumber ||
            input.toAccountNumber.trim() === '' ||
            input.toAccountNumber.trim() === '-')));

    const depositInput: CreateBankTransactionInput = {
      ...input,
      type: 'RECEIVE',
      toAccountId: isCash || isOld ? undefined : input.toAccountId,
      toAccountNumber: isCash || isOld ? '-' : (input.toAccountNumber?.trim() || '-'),
      toName: isOld ? OLD_RECORD : isCash ? 'Cash in hand' : (input.toName?.trim() || 'Shop Account'),
      fromAccountNumber: input.fromAccountNumber?.trim() || '-',
      feeBasisPoints: input.feeBasisPoints ?? 0,
      feeDirection: input.feeDirection ?? 'RECEIVE',
      otherFees: input.otherFees ?? 0,
    };

    // "Receive more": the customer adds to an advance they already have.
    let parent: BankTransactionRow | null = null;
    if (input.advanceId) {
      parent = getBankTransaction(input.advanceId, db);
      if (parent.advanceRole !== 'DEPOSIT' || parent.advanceDepositId || parent.isDeleted) {
        throw errors.invalidState('Receive more on an advance that is still recorded.');
      }
      if (localDateTimeToInstant(input.transactionAt) < parent.transactionDate) {
        throw errors.validation('Receiving more cannot be dated before the advance itself.', {
          transactionAt: 'Before the advance',
        });
      }
    }

    const deposit = insertMovement(
      depositInput,
      { role: 'DEPOSIT', depositId: parent?.id ?? null, depositNumber: parent?.transactionNumber },
      actor,
      db,
    );
    if (isCash) {
      const actual = amountAfterFee(deposit.amount, deposit.feeAmount, deposit.feeDirection, deposit.type);
      adjustCashInHand(actual, 'Customer advance', `Advance deposit (Cash) · ${deposit.transactionNumber}`, actor.id, db);
    }

    return getBankAdvance(parent?.id ?? deposit.id, db).advance;
  }, db);
}

/**
 * Pays some or all of an advance back out — a TRANSFER from one of the shop's
 * accounts.
 *
 * What is left is worked out INSIDE this transaction, immediately before the
 * write. Reading it earlier — on the form, or in a separate query — is how two
 * withdrawals that each fit on their own end up paying out more than was ever
 * deposited.
 */
export function withdrawFromBankAdvance(
  input: WithdrawBankAdvanceInput,
  actor: SessionUser,
  db: Db = getDatabase(),
): ReturnType<typeof getBankAdvance> {
  return transaction(() => {
    const { advanceId, ...movement } = input;

    const deposit = getBankTransaction(advanceId, db);
    if (deposit.advanceRole !== 'DEPOSIT' || deposit.advanceDepositId) {
      throw errors.invalidState(`${deposit.transactionNumber} is not an advance.`);
    }
    if (deposit.isDeleted) {
      throw errors.invalidState(
        `${deposit.transactionNumber} has been deleted, so nothing can be withdrawn from it.`,
      );
    }

    const { remaining } = getBankAdvance(deposit.id, db).advance;
    if (remaining <= 0) {
      throw errors.invalidState(
        `${deposit.transactionNumber} is settled — the whole amount has already been withdrawn.`,
      );
    }
    if (movement.amount > remaining) {
      throw errors.validation(
        `Only ${formatMoney(remaining)} is left on ${deposit.transactionNumber}.`,
        { amount: `At most ${formatMoney(remaining)}` },
      );
    }

    // The money cannot leave before it arrived. Compared as instants, so a
    // withdrawal later the same day is fine and one the day before is not.
    if (localDateTimeToInstant(movement.transactionAt) < deposit.transactionDate) {
      throw errors.validation('A withdrawal cannot be dated before the deposit it draws on.', {
        transactionAt: 'Before the deposit',
      });
    }

    const isCash =
      movement.withdrawalMethod === 'cash' ||
      movement.toName?.trim().toLowerCase() === 'cash' ||
      (!movement.toAccountId && (!movement.toAccountNumber || movement.toAccountNumber.trim() === '') && movement.toName?.trim().toLowerCase() === 'cash');

    const withdrawalInput: CreateBankTransactionInput = {
      ...movement,
      type: 'TRANSFER',
      feeBasisPoints: movement.feeBasisPoints ?? 0,
      // The shop keeps the fee: it comes out of what the customer is paid.
      feeDirection: 'RECEIVE',
      otherFees: movement.otherFees ?? 0,
      fromAccountId: isCash ? undefined : (movement.fromAccountId ?? deposit.toAccountId ?? undefined),
      fromAccountNumber: isCash ? '-' : (movement.fromAccountNumber || '-'),
      fromName: isCash ? 'Cash in hand' : (movement.fromName || 'Bank'),
      toName: movement.toName || (isCash ? 'Cash' : '-'),
      toAccountNumber: movement.toAccountNumber || '',
    };

    // Cash: the drawer pays out the amount less our fee. Transfer: the account
    // sends that plus the bank charges.
    const paidOut = subtractMoney(
      movement.amount,
      resolveFee(movement.amount, withdrawalInput.feeBasisPoints ?? 0, movement.feeAmount).feeAmount,
    );
    if (isCash) {
      ensureAvailable(null, paidOut, db);
    } else {
      const fromShopAccountId = shopAccountIdOf(withdrawalInput.fromAccountId, withdrawalInput.fromAccountNumber, db);
      if (fromShopAccountId) ensureAvailable(fromShopAccountId, addMoney(paidOut, withdrawalInput.otherFees ?? 0), db);
    }

    const row = insertMovement(
      withdrawalInput,
      { role: 'WITHDRAWAL', depositId: deposit.id, depositNumber: deposit.transactionNumber },
      actor,
      db,
    );

    if (isCash) {
      adjustCashInHand(
        -subtractMoney(row.amount, row.feeAmount),
        'Advance withdrawal', `Advance withdrawal (Cash) · ${deposit.transactionNumber}`,
        actor.id,
        db,
      );
    }

    return getBankAdvance(deposit.id, db);
  }, db);
}

// -----------------------------------------------------------------------------
// Cash in hand
// -----------------------------------------------------------------------------

export interface CashInHandRow {
  amount: number;
  countedAt: string | null;
  countedByName: string | null;
  notes: string | null;
  recorded: boolean;
}

export function cashInHand(db: Db = getDatabase()): CashInHandRow {
  const row = db
    .prepare(
      `SELECT c.amount, c.countedAt, c.notes, u.fullName AS countedByName
         FROM "CashCount" c
         LEFT JOIN "User" u ON u.id = c.createdBy
        ORDER BY c.countedAt DESC, c.createdAt DESC, c.rowid DESC
        LIMIT 1`,
    )
    .get() as Omit<CashInHandRow, 'recorded'> | undefined;

  // Zero and "never counted" are different things, and the screen says which.
  if (!row) {
    return { amount: 0, countedAt: null, countedByName: null, notes: null, recorded: false };
  }
  return { ...row, recorded: true };
}

export interface CashHistoryRow {
  id: string;
  countedAt: string;
  source: string;
  notes: string | null;
  /** Positive in, negative out: this entry less the one before it. */
  change: number;
  /** Cash in hand after this entry. */
  balance: number;
  countedByName: string | null;
  /** Who the cash came from or went to, found by the reference in the notes. */
  partyRole: string | null;
  partyName: string | null;
  partyAccount: string | null;
}

type CashParty = Pick<CashHistoryRow, 'partyRole' | 'partyName' | 'partyAccount'>;

/**
 * The customer or recipient behind each reference number in these notes.
 * Cash entries keep only a note like "Receive (Cash Out) · BT-0001", so the
 * number is the link back to the transaction, advance or repayment.
 */
const CASH_PARTY_SELECT = `
  SELECT t.transactionNumber AS ref,
         CASE WHEN t.advanceRole IS NOT NULL THEN 'Customer'
              WHEN t.type = 'RECEIVE' THEN 'Received from' ELSE 'Sent to' END AS partyRole,
         CASE WHEN t.advanceRole = 'WITHDRAWAL' THEN d.fromName
              WHEN t.type = 'RECEIVE' THEN t.fromName ELSE t.toName END AS partyName,
         CASE WHEN t.type = 'RECEIVE' THEN COALESCE(fb.name || ' · ', '') || t.fromAccountNumber
              ELSE COALESCE(tb.name || ' · ', '') || t.toAccountNumber END AS partyAccount
    FROM "BankTransaction" t
    LEFT JOIN "BankTransaction" d ON d.id = t.advanceDepositId
    LEFT JOIN "BankAccount" fb ON fb.id = t.fromAccountId
    LEFT JOIN "BankAccount" tb ON tb.id = t.toAccountId
  UNION ALL
  SELECT advanceNumber, 'Recipient',
         recipientName || COALESCE(' (' || recipientPhone || ')', ''),
         COALESCE(toBankName || ' · ', '') || toAccountNumber
    FROM "ShopAdvance"
  UNION ALL
  SELECT s.settlementNumber, 'Repaid by',
         a.recipientName || COALESCE(' (' || a.recipientPhone || ')', ''),
         COALESCE(s.fromBankName || ' · ', '') || s.fromAccountNumber
    FROM "ShopAdvanceSettlement" s JOIN "ShopAdvance" a ON a.id = s.shopAdvanceId
  UNION ALL
  -- Sales, their refunds and reversals all carry the invoice number.
  SELECT invoiceNumber, 'Customer', customerName || COALESCE(' (' || customerPhone || ')', ''), NULL
    FROM "Sale"
`;

function cashParties(notes: Array<string | null>, db: Db): Map<string, CashParty> {
  const tokens = [...new Set(notes.flatMap((n) => (n ? n.split(/[\s·()]+/).filter(Boolean) : [])))];
  const found = new Map<string, CashParty>();
  if (tokens.length === 0) return found;
  const rows = db
    .prepare(`SELECT * FROM (${CASH_PARTY_SELECT}) p WHERE p.ref IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(tokens)) as Array<CashParty & { ref: string }>;
  for (const { ref, ...party } of rows) {
    // "-" or a bare bank name means no account was given (cash).
    const account = party.partyAccount?.replace(/ · $/, '').trim();
    found.set(ref, { ...party, partyAccount: account && account !== '-' && !account.endsWith('· -') ? account : null });
  }
  return found;
}

/**
 * Ids (as a JSON array) of the rows whose text holds the reference number of a
 * customer matching the search. The customers are looked up once, not per row:
 * a correlated lookup per row hung the app on a few thousand entries.
 */
function partySearchIds(search: string, rows: Array<{ id: string; text: string | null }>, db: Db): string {
  const refs = new Set(
    (
      db
        .prepare(`SELECT p.ref FROM (${CASH_PARTY_SELECT}) p WHERE p.partyName LIKE ? COLLATE NOCASE`)
        .all(`%${search}%`) as Array<{ ref: string }>
    ).map((r) => r.ref),
  );
  if (refs.size === 0) return '[]';
  return JSON.stringify(rows.filter((r) => r.text?.split(/[\s·()]+/).some((t) => refs.has(t))).map((r) => r.id));
}

/** The first reference in the note that names a known transaction. */
function cashPartyOf(notes: string | null, parties: Map<string, CashParty>): CashParty {
  for (const token of notes?.split(/[\s·()]+/) ?? []) {
    const party = parties.get(token);
    if (party) return party;
  }
  return { partyRole: null, partyName: null, partyAccount: null };
}

/**
 * Every change to cash in hand, newest first. Each entry stores the new total;
 * the in/out is the difference from the entry before it — for a count by hand,
 * that is what the drawer was found to be over or short.
 */
/**
 * Every fee behind the Fees received / Fees paid cards: the same rows the
 * overview sums (transactions, customer advances, shop advance repayments).
 * Takes the fee direction twice.
 */
const FEE_HISTORY_SELECT = `
  SELECT t.id, t.transactionDate AS date, t.transactionDay AS day,
         CASE t.advanceRole WHEN 'DEPOSIT' THEN 'Customer advance'
                            WHEN 'WITHDRAWAL' THEN 'Advance withdrawal'
                            ELSE CASE t.type WHEN 'RECEIVE' THEN 'Cash Out' ELSE 'Cash In' END END AS kind,
         t.transactionNumber AS reference,
         CASE t.type WHEN 'RECEIVE' THEN t.fromName ELSE t.toName END AS party,
         t.amount, t.feeBasisPoints, t.feeAmount, t.notes, u.fullName AS recordedByName,
         t.createdAt
    FROM "BankTransaction" t
    LEFT JOIN "User" u ON u.id = t.createdBy
   WHERE t.isDeleted = 0 AND t.feeDirection = ? AND t.feeAmount > 0
  UNION ALL
  SELECT s.id, s.settlementDate, s.settlementDay, 'Shop advance repayment',
         s.settlementNumber, a.recipientName,
         s.amount, s.feeBasisPoints, s.feeAmount, s.notes, u.fullName,
         s.createdAt
    FROM "ShopAdvanceSettlement" s
    JOIN "ShopAdvance" a ON a.id = s.shopAdvanceId
    LEFT JOIN "User" u ON u.id = s.createdBy
   WHERE s.isDeleted = 0 AND s.feeDirection = ? AND s.feeAmount > 0
`;

export function listFeeHistory(query: FeeHistoryQuery, db: Db = getDatabase()): FeeHistoryResult {
  const where: string[] = [];
  const params: unknown[] = [query.direction, query.direction];
  if (query.kind) {
    where.push('f.kind = ?');
    params.push(query.kind);
  }
  if (query.from) {
    where.push('f.day >= ?');
    params.push(query.from);
  }
  if (query.to) {
    where.push('f.day <= ?');
    params.push(query.to);
  }
  if (query.search) {
    where.push(
      '(f.reference LIKE ? COLLATE NOCASE OR f.party LIKE ? COLLATE NOCASE OR f.notes LIKE ? COLLATE NOCASE)',
    );
    const like = `%${query.search}%`;
    params.push(like, like, like);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT f.* FROM (${FEE_HISTORY_SELECT}) f ${whereSql}
        ORDER BY f.date DESC, f.createdAt DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, query.pageSize, query.page * query.pageSize) as Array<
    FeeHistoryResult['rows'][number] & { day: string; createdAt: string }
  >;
  const sums = db
    .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(f.feeAmount), 0) AS fees FROM (${FEE_HISTORY_SELECT}) f ${whereSql}`)
    .get(...params) as { n: number; fees: number };
  const kinds = (
    db
      .prepare(`SELECT DISTINCT f.kind FROM (${FEE_HISTORY_SELECT}) f ORDER BY f.kind`)
      .all(query.direction, query.direction) as Array<{ kind: string }>
  ).map((r) => r.kind);
  return {
    rows: rows.map(({ day: _day, createdAt: _createdAt, ...row }) => row),
    total: sums.n,
    feeTotal: sums.fees,
    kinds,
  };
}

export interface DailyPositionRow {
  day: string;
  /** End-of-day balances. */
  bank: number;
  cash: number;
  /** Received that day, and still held for customers at the end of it. */
  customerAdvanceIn: number;
  customerAdvanceHeld: number;
  /** Paid out that day, and still to collect at the end of it. */
  shopAdvanceOut: number;
  shopAdvanceOutstanding: number;
  feeReceived: number;
  feePaid: number;
  bankCharges: number;
  /** That day's sales net of refunds, and expenses. */
  sales: number;
  expenses: number;
}

/**
 * One row per day, newest first. Bank balance is worked back from today's
 * balance (the same figure as the "In the banks" card) by undoing every later
 * movement, so it uses exactly the movements bankingOverview's balance does.
 */
export function dailyPositionHistory(range: DayRangeInput, db: Db = getDatabase()): DailyPositionRow[] {
  const bankNow = bankingOverview({ from: range.to, to: range.to }, db).bankBalance;
  // At most a year of rows: every row is a handful of sub-queries.
  const earliest = new Date(Date.parse(range.to) - 365 * 86_400_000).toISOString().slice(0, 10);
  const from = range.from < earliest ? earliest : range.from;
  const rows = db
    .prepare(
      `WITH RECURSIVE days(day) AS (
         SELECT ? UNION ALL SELECT date(day, '+1 day') FROM days WHERE day < ?
       ),
       moves(day, amount) AS (
         SELECT transactionDay, amount - otherFees FROM "BankTransaction"
          WHERE type = 'RECEIVE' AND toAccountId IS NOT NULL AND isDeleted = 0
         UNION ALL
         SELECT transactionDay, -(amount + otherFees - CASE WHEN advanceRole = 'WITHDRAWAL' THEN feeAmount ELSE 0 END)
           FROM "BankTransaction" WHERE type = 'TRANSFER' AND fromAccountId IS NOT NULL AND isDeleted = 0
         UNION ALL
         SELECT transferDay, -bankCharges FROM "InternalTransfer" WHERE isDeleted = 0
         UNION ALL
         SELECT settlementDay, actualAmount FROM "ShopAdvanceSettlement" WHERE toShopAccountId IS NOT NULL AND isDeleted = 0
         UNION ALL
         SELECT advanceDay, -(amount + bankCharges) FROM "ShopAdvance" WHERE fromShopAccountId IS NOT NULL AND isDeleted = 0
         UNION ALL
         SELECT entryDay, amount FROM "ShopAccountEntry"
       )
       SELECT d.day,
              (SELECT COALESCE(SUM(m.amount), 0) FROM moves m WHERE m.day > d.day) AS bankAfter,
              -- countedDay leads so the (countedDay, countedAt, createdAt) index finds it without a sort;
              -- same row as by countedAt alone, since the day always comes from the same moment.
              COALESCE((SELECT c.amount FROM "CashCount" c WHERE c.countedDay <= d.day
                         ORDER BY c.countedDay DESC, c.countedAt DESC, c.createdAt DESC, c.rowid DESC LIMIT 1), 0) AS cash,
              (SELECT COALESCE(SUM(amount), 0) FROM "BankTransaction"
                WHERE advanceRole = 'DEPOSIT' AND isDeleted = 0 AND transactionDay = d.day) AS customerAdvanceIn,
              -- Per advance: its deposit, plus "receive more", less withdrawals, all up to that day.
              (SELECT COALESCE(SUM(MAX(0, dep.amount + COALESCE((SELECT SUM(CASE WHEN w.advanceRole = 'DEPOSIT' THEN w.amount ELSE -w.amount END)
                         FROM "BankTransaction" w
                         WHERE w.advanceDepositId = dep.id
                           AND w.isDeleted = 0 AND w.transactionDay <= d.day), 0))), 0)
                 FROM "BankTransaction" dep
                WHERE dep.advanceRole = 'DEPOSIT' AND dep.advanceDepositId IS NULL AND dep.isDeleted = 0
                  AND dep.transactionDay <= d.day) AS customerAdvanceHeld,
              (SELECT COALESCE(SUM(amount), 0) FROM "ShopAdvance"
                WHERE isDeleted = 0 AND advanceDay = d.day) AS shopAdvanceOut,
              (SELECT COALESCE(SUM(MAX(0, sa.amount
                         + COALESCE((SELECT SUM(p.amount) FROM "ShopAdvance" p
                                      WHERE p.parentId = sa.id AND p.isDeleted = 0 AND p.advanceDay <= d.day), 0)
                         - COALESCE((SELECT SUM(s.amount) FROM "ShopAdvanceSettlement" s
                                      WHERE s.shopAdvanceId = sa.id AND s.isDeleted = 0 AND s.settlementDay <= d.day), 0))), 0)
                 FROM "ShopAdvance" sa
                WHERE sa.parentId IS NULL AND sa.isDeleted = 0 AND sa.advanceDay <= d.day) AS shopAdvanceOutstanding,
              (SELECT COALESCE(SUM(feeAmount), 0) FROM "BankTransaction"
                WHERE isDeleted = 0 AND feeDirection = 'RECEIVE' AND transactionDay = d.day)
                + (SELECT COALESCE(SUM(feeAmount), 0) FROM "ShopAdvanceSettlement"
                    WHERE isDeleted = 0 AND feeDirection = 'RECEIVE' AND settlementDay = d.day) AS feeReceived,
              (SELECT COALESCE(SUM(feeAmount), 0) FROM "BankTransaction"
                WHERE isDeleted = 0 AND feeDirection = 'PAY' AND transactionDay = d.day)
                + (SELECT COALESCE(SUM(feeAmount), 0) FROM "ShopAdvanceSettlement"
                    WHERE isDeleted = 0 AND feeDirection = 'PAY' AND settlementDay = d.day) AS feePaid,
              (SELECT COALESCE(SUM(otherFees), 0) FROM "BankTransaction" WHERE isDeleted = 0 AND transactionDay = d.day)
                + (SELECT COALESCE(SUM(bankCharges), 0) FROM "ShopAdvance" WHERE isDeleted = 0 AND advanceDay = d.day)
                + (SELECT COALESCE(SUM(bankCharges), 0) FROM "InternalTransfer" WHERE isDeleted = 0 AND transferDay = d.day)
                + (SELECT COALESCE(SUM(bankCharges), 0) FROM "SupplierPayment" WHERE paidDay = d.day)
                + (SELECT COALESCE(SUM(bankCharges), 0) FROM "Expense" WHERE isDeleted = 0 AND expenseDay = d.day)
                + (SELECT COALESCE(-SUM(amount), 0) FROM "ShopAccountEntry"
                    WHERE source = 'Product purchase charges' AND entryDay = d.day)
                AS bankCharges,
              -- Net of refunds, each on its own day, as in the Banking sales list.
              (SELECT COALESCE(SUM(grandTotal), 0) FROM "Sale" WHERE status <> 'CANCELLED' AND saleDay = d.day)
                - (SELECT COALESCE(SUM(r.refundAmount), 0) FROM "SaleReturn" r JOIN "Sale" s ON s.id = r.saleId
                    WHERE s.status <> 'CANCELLED' AND r.returnDay = d.day) AS sales,
              (SELECT COALESCE(SUM(amount), 0) FROM "Expense" WHERE isDeleted = 0 AND expenseDay = d.day) AS expenses
         FROM days d
        ORDER BY d.day DESC`,
    )
    .all(from, range.to) as Array<Omit<DailyPositionRow, 'bank'> & { bankAfter: number }>;
  return rows.map(({ bankAfter, ...row }) => ({ ...row, bank: bankNow - bankAfter }));
}

const CASH_HISTORY_SELECT = `
  SELECT c.id, c.countedAt, c.countedDay, COALESCE(c.source, 'Cash count') AS source, c.notes,
         c.amount AS balance,
         -- The previous row by index, not a window: a window walks every row to show one page.
         c.amount - COALESCE((SELECT p.amount FROM "CashCount" p
                               WHERE (p.countedAt, p.createdAt, p.rowid) < (c.countedAt, c.createdAt, c.rowid)
                               ORDER BY p.countedAt DESC, p.createdAt DESC, p.rowid DESC LIMIT 1), 0) AS change,
         u.fullName AS countedByName,
         c.createdAt, c.rowid AS rid
    FROM "CashCount" c
    LEFT JOIN "User" u ON u.id = c.createdBy
`;

export function listCashHistory(
  query: CashHistoryQuery,
  db: Db = getDatabase(),
): { rows: CashHistoryRow[]; total: number; sources: string[] } {
  // Filters apply outside the select, so each row keeps its true change and balance.
  const where: string[] = [];
  const params: unknown[] = [];
  if (query.source) {
    where.push('h.source = ?');
    params.push(query.source);
  }
  if (query.direction) where.push(query.direction === 'IN' ? 'h.change > 0' : 'h.change < 0');
  if (query.from) {
    where.push('h.countedDay >= ?');
    params.push(query.from);
  }
  if (query.to) {
    where.push('h.countedDay <= ?');
    params.push(query.to);
  }
  if (query.search) {
    // A customer's name matches when its reference number is a whole word of the notes.
    where.push(
      `(h.notes LIKE ? COLLATE NOCASE OR h.source LIKE ? COLLATE NOCASE OR h.countedByName LIKE ? COLLATE NOCASE
        OR h.id IN (SELECT value FROM json_each(?)))`,
    );
    const like = `%${query.search}%`;
    const notes = db.prepare(`SELECT id, notes AS text FROM "CashCount" WHERE notes IS NOT NULL`).all() as Array<{
      id: string;
      text: string;
    }>;
    params.push(like, like, like, partySearchIds(query.search, notes, db));
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT h.* FROM (${CASH_HISTORY_SELECT}) h ${whereSql}
        ORDER BY h.countedAt DESC, h.createdAt DESC, h.rid DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, query.pageSize, query.page * query.pageSize) as Array<
    Omit<CashHistoryRow, keyof CashParty> & { countedDay: string; createdAt: string; rid: number }
  >;
  const parties = cashParties(rows.map((r) => r.notes), db);
  const total = (
    db.prepare(`SELECT COUNT(*) AS n FROM (${CASH_HISTORY_SELECT}) h ${whereSql}`).get(...params) as {
      n: number;
    }
  ).n;
  const sources = (
    db
      .prepare(`SELECT DISTINCT COALESCE(source, 'Cash count') AS s FROM "CashCount" ORDER BY s`)
      .all() as Array<{ s: string }>
  ).map((r) => r.s);
  return {
    rows: rows.map(({ countedDay: _day, createdAt: _created, rid: _rid, ...row }) => ({
      ...row,
      ...cashPartyOf(row.notes, parties),
    })),
    total,
    sources,
  };
}

/**
 * Every movement in the "In the banks" balance, one row each: the same
 * movements dailyPositionHistory works back through, plus each account's
 * opening balance, so the newest row's balance is the card's figure.
 */
const BANK_HISTORY_SELECT = `
  WITH moves AS (
    SELECT t.id, t.transactionDate AS at, t.transactionDay AS day, t.createdAt,
           CASE WHEN t.advanceRole = 'DEPOSIT' THEN 'Customer advance' ELSE 'Receive' END AS source,
           COALESCE(b.name || ' · ', '') || t.toAccountNumber AS account,
           t.transactionNumber AS reference, t.notes, t.amount - t.otherFees AS change, t.createdBy
      FROM "BankTransaction" t LEFT JOIN "BankAccount" b ON b.id = t.toAccountId
     WHERE t.type = 'RECEIVE' AND t.toAccountId IS NOT NULL AND t.isDeleted = 0
    UNION ALL
    SELECT t.id, t.transactionDate, t.transactionDay, t.createdAt,
           CASE WHEN t.advanceRole = 'WITHDRAWAL' THEN 'Customer advance return' ELSE 'Transfer' END,
           COALESCE(b.name || ' · ', '') || t.fromAccountNumber,
           t.transactionNumber, t.notes,
           -(t.amount + t.otherFees - CASE WHEN t.advanceRole = 'WITHDRAWAL' THEN t.feeAmount ELSE 0 END),
           t.createdBy
      FROM "BankTransaction" t LEFT JOIN "BankAccount" b ON b.id = t.fromAccountId
     WHERE t.type = 'TRANSFER' AND t.fromAccountId IS NOT NULL AND t.isDeleted = 0
    UNION ALL
    -- Only the charges change the total; the amount leaves one account for another.
    SELECT i.id, i.transferDate, i.transferDay, i.createdAt, 'Internal transfer charges',
           i.fromAccountNumber || ' → ' || i.toAccountNumber, i.transferNumber, i.notes, -i.bankCharges, i.createdBy
      FROM "InternalTransfer" i WHERE i.isDeleted = 0 AND i.bankCharges <> 0
    UNION ALL
    SELECT sas.id, sas.settlementDate, sas.settlementDay, sas.createdAt, 'Shop advance repayment',
           COALESCE(sas.toBankName || ' · ', '') || sas.toAccountNumber, sas.settlementNumber, sas.notes,
           sas.actualAmount, sas.createdBy
      FROM "ShopAdvanceSettlement" sas WHERE sas.toShopAccountId IS NOT NULL AND sas.isDeleted = 0
    UNION ALL
    SELECT sa.id, sa.advanceDate, sa.advanceDay, sa.createdAt, 'Shop advance',
           COALESCE(sa.fromBankName || ' · ', '') || sa.fromAccountNumber, sa.advanceNumber, sa.notes,
           -(sa.amount + sa.bankCharges), sa.createdBy
      FROM "ShopAdvance" sa WHERE sa.fromShopAccountId IS NOT NULL AND sa.isDeleted = 0
    UNION ALL
    SELECT e.id, e.entryDate, e.entryDay, e.createdAt, e.source,
           COALESCE(b.name || ' · ', '') || s.accountNumber, e.reference, e.notes, e.amount, e.createdBy
      FROM "ShopAccountEntry" e
      JOIN "ShopBankAccount" s ON s.id = e.shopAccountId
      LEFT JOIN "BankAccount" b ON b.id = s.bankAccountId
    UNION ALL
    SELECT s.id, s.createdAt, substr(s.createdAt, 1, 10), s.createdAt, 'Opening balance',
           COALESCE(b.name || ' · ', '') || s.accountNumber, '', s.accountName, s.balance, s.createdBy
      FROM "ShopBankAccount" s LEFT JOIN "BankAccount" b ON b.id = s.bankAccountId
     WHERE s.balance <> 0
  )
  SELECT m.id, m.at, m.day, m.source, m.account, m.reference, m.notes, m.change,
         SUM(m.change) OVER (ORDER BY m.at, m.createdAt, m.id ROWS UNBOUNDED PRECEDING) AS balance,
         u.fullName AS byName,
         ROW_NUMBER() OVER (ORDER BY m.at, m.createdAt, m.id) AS seq
    FROM moves m
    LEFT JOIN "User" u ON u.id = m.createdBy
`;

export function listBankHistory(
  query: CashHistoryQuery,
  db: Db = getDatabase(),
): { rows: BankHistoryEntry[]; total: number; sources: string[] } {
  // Filters apply outside the window, so each row keeps its true balance.
  const where: string[] = [];
  const params: unknown[] = [];
  if (query.source) {
    where.push('h.source = ?');
    params.push(query.source);
  }
  if (query.direction) where.push(query.direction === 'IN' ? 'h.change > 0' : 'h.change < 0');
  if (query.from) {
    where.push('h.day >= ?');
    params.push(query.from);
  }
  if (query.to) {
    where.push('h.day <= ?');
    params.push(query.to);
  }
  if (query.search) {
    where.push(
      `(h.notes LIKE ? COLLATE NOCASE OR h.source LIKE ? COLLATE NOCASE OR h.account LIKE ? COLLATE NOCASE
        OR h.reference LIKE ? COLLATE NOCASE OR h.byName LIKE ? COLLATE NOCASE
        OR h.id IN (SELECT value FROM json_each(?)))`,
    );
    const like = `%${query.search}%`;
    // The reference is the number itself; a refund keeps its invoice number in the notes.
    const texts = db
      .prepare(`SELECT h.id, h.reference || ' ' || COALESCE(h.notes, '') AS text FROM (${BANK_HISTORY_SELECT}) h`)
      .all() as Array<{ id: string; text: string }>;
    params.push(like, like, like, like, like, partySearchIds(query.search, texts, db));
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const page = db
    .prepare(`SELECT h.* FROM (${BANK_HISTORY_SELECT}) h ${whereSql} ORDER BY h.seq DESC LIMIT ? OFFSET ?`)
    .all(...params, query.pageSize, query.page * query.pageSize) as Array<
    Omit<BankHistoryEntry, keyof CashParty> & { seq: number; day: string }
  >;
  // The reference is the number itself; a refund keeps its invoice number in the notes.
  const refs = page.map((r) => `${r.reference} ${r.notes ?? ''}`);
  const parties = cashParties(refs, db);
  const rows = page.map((r, i) => ({ ...r, ...cashPartyOf(refs[i], parties) }));
  const total = (
    db.prepare(`SELECT COUNT(*) AS n FROM (${BANK_HISTORY_SELECT}) h ${whereSql}`).get(...params) as { n: number }
  ).n;
  const sources = (
    db.prepare(`SELECT DISTINCT h.source AS s FROM (${BANK_HISTORY_SELECT}) h ORDER BY s`).all() as Array<{ s: string }>
  ).map((r) => r.s);
  return { rows: rows.map(({ seq: _seq, day: _day, ...row }) => row), total, sources };
}

/**
 * Sales and refunds in the period, one row each, each on its own day: a sale
 * with the cash it took (less change) and the bank money; a refund as negative
 * cash or bank, by how it was paid back. Totals are therefore net of refunds.
 */
export function listBankingSales(query: BankingSalesQuery, db: Db = getDatabase()): BankingSalesResult {
  const ledger = `
    SELECT s.id, 'SALE' AS kind, s.saleDate AS date, s.invoiceNumber AS number, NULL AS invoiceNumber,
           s.customerName, s.grandTotal AS total,
           COALESCE(SUM(CASE WHEN p.paymentMethod = 'CASH' THEN p.amount END), 0) - s.changeAmount AS cash,
           COALESCE(SUM(CASE WHEN p.paymentMethod <> 'CASH' THEN p.amount END), 0) AS bank,
           MAX(0, s.grandTotal - s.amountPaid) AS unpaid
      FROM "Sale" s LEFT JOIN "Payment" p ON p.saleId = s.id
     WHERE s.status <> 'CANCELLED' AND s.saleDay BETWEEN ? AND ?
     GROUP BY s.id
    UNION ALL
    SELECT r.id, 'REFUND', r.returnDate, r.returnNumber, s.invoiceNumber, s.customerName, -r.refundAmount,
           CASE WHEN r.shopAccountId IS NULL THEN -r.refundAmount ELSE 0 END,
           CASE WHEN r.shopAccountId IS NULL THEN 0 ELSE -r.refundAmount END,
           0
      FROM "SaleReturn" r JOIN "Sale" s ON s.id = r.saleId
     WHERE s.status <> 'CANCELLED' AND r.returnDay BETWEEN ? AND ?`;
  const where: string[] = [];
  const params: unknown[] = [query.from, query.to, query.from, query.to];
  if (query.method === 'CASH') where.push('x.cash <> 0');
  if (query.method === 'BANK') where.push('x.bank <> 0');
  if (query.search) {
    where.push('(x.number LIKE ? COLLATE NOCASE OR x.invoiceNumber LIKE ? COLLATE NOCASE OR x.customerName LIKE ? COLLATE NOCASE)');
    const like = `%${query.search}%`;
    params.push(like, like, like);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT x.* FROM (${ledger}) x ${whereSql} ORDER BY x.date DESC LIMIT ? OFFSET ?`)
    .all(...params, query.pageSize, query.page * query.pageSize) as BankingSaleRow[];
  const { n, ...totals } = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(x.total), 0) AS total, COALESCE(SUM(x.cash), 0) AS cash,
              COALESCE(SUM(x.bank), 0) AS bank, COALESCE(SUM(x.unpaid), 0) AS unpaid
         FROM (${ledger}) x ${whereSql}`,
    )
    .get(...params) as { n: number; total: number; cash: number; bank: number; unpaid: number };
  return { rows, total: n, totals };
}

export function saveCashCount(
  input: SaveCashCountInput,
  actor: SessionUser,
  db: Db = getDatabase(),
): CashInHandRow {
  return transaction(() => {
    const previous = cashInHand(db);
    const now = nowInstant();
    const id = newId();

    db.prepare(
      `INSERT INTO "CashCount" (id, amount, countedAt, countedDay, source, notes, createdBy, createdAt)
       VALUES (?, ?, ?, ?, 'Cash count', ?, ?, ?)`,
      // businessDay(), not now.slice(0, 10): the instant is UTC, and a count
      // taken at 8pm in Yangon belongs to that evening, not to tomorrow.
    ).run(id, input.amount, now, businessDay(), input.notes ?? null, actor.id, now);

    recordAudit(
      {
        userId: actor.id,
        action: 'CREATE',
        entityName: 'CashCount',
        entityId: id,
        summary: previous.recorded
          ? `Cash in hand counted as ${input.amount} (was ${previous.amount})`
          : `Cash in hand counted as ${input.amount}`,
        oldValues: previous.recorded ? previous : undefined,
        newValues: input,
      },
      db,
    );

    return cashInHand(db);
  }, db);
}

/**
 * Updates bank or mobile payment account balances to match bank statements or app balances.
 *
 * Each changed balance creates an adjustment movement without touching cash in hand.
 */
export function saveBankBalances(
  input: SaveBankBalancesInput,
  actor: SessionUser,
  db: Db = getDatabase(),
): { updated: true; count: number } {
  return transaction(() => {
    let count = 0;
    const localNow = nowLocalDateTime();
    const now = nowInstant();

    if (input.shopAccountBalances && input.shopAccountBalances.length > 0) {
      for (const item of input.shopAccountBalances) {
        const shopAccount = getShopBankAccount(item.shopAccountId, db);
        if (!shopAccount.isActive) {
          throw errors.invalidState(
            `"${shopAccount.accountNumber}" (${shopAccount.accountName}) is switched off, so its balance cannot be adjusted.`,
          );
        }

        const currentBalance = shopAccount.balance;
        const delta = item.balance - currentBalance;

        if (delta === 0) continue;

        if (delta > 0) {
          insertMovement(
            {
              type: 'RECEIVE',
              transactionAt: localNow,
              toAccountId: shopAccount.bankAccountId,
              toAccountNumber: shopAccount.accountNumber,
              toName: shopAccount.accountName,
              fromAccountId: undefined,
              fromAccountNumber: '-',
              fromName: 'Balance adjustment',
              amount: delta,
              feeBasisPoints: 0,
              otherFees: 0,
              feeDirection: 'RECEIVE',
              notes: input.notes?.trim() || `Balance adjustment · ${shopAccount.accountNumber}`,
            },
            null,
            actor,
            db,
          );
          count++;
        } else {
          insertMovement(
            {
              type: 'TRANSFER',
              transactionAt: localNow,
              fromAccountId: shopAccount.bankAccountId,
              fromAccountNumber: shopAccount.accountNumber,
              fromName: shopAccount.accountName,
              toAccountId: undefined,
              toAccountNumber: '-',
              toName: 'Balance adjustment',
              amount: Math.abs(delta),
              feeBasisPoints: 0,
              otherFees: 0,
              feeDirection: 'PAY',
              notes: input.notes?.trim() || `Balance adjustment · ${shopAccount.accountNumber}`,
            },
            null,
            actor,
            db,
          );
          count++;
        }

        recordAudit(
          {
            userId: actor.id,
            action: 'UPDATE',
            entityName: 'ShopBankAccount',
            entityId: shopAccount.id,
            summary: `Adjusted balance for shop account "${shopAccount.accountNumber}" (${shopAccount.accountName}) to ${formatMoney(item.balance)}`,
          },
          db,
        );
      }
    }

    if (input.balances && input.balances.length > 0) {
      for (const item of input.balances) {
        const account = usableAccount(item.accountId, db);

        const currentBalance =
          bankingOverview({ from: businessDay(), to: businessDay() }, db).accounts.find(
            (a) => a.accountId === item.accountId,
          )?.balance ?? 0;
        const delta = item.balance - currentBalance;

        if (delta === 0) continue;

        if (delta > 0) {
          insertMovement(
            {
              type: 'RECEIVE',
              transactionAt: localNow,
              toAccountId: account.id,
              toAccountNumber: account.key,
              toName: account.name,
              fromAccountId: undefined,
              fromAccountNumber: '-',
              fromName: 'Balance adjustment',
              amount: delta,
              feeBasisPoints: 0,
              otherFees: 0,
              feeDirection: 'RECEIVE',
              notes: input.notes?.trim() || 'Bank balance adjustment',
            },
            null,
            actor,
            db,
          );
          count++;
        } else {
          insertMovement(
            {
              type: 'TRANSFER',
              transactionAt: localNow,
              fromAccountId: account.id,
              fromAccountNumber: account.key,
              fromName: account.name,
              toAccountId: undefined,
              toAccountNumber: '-',
              toName: 'Balance adjustment',
              amount: Math.abs(delta),
              feeBasisPoints: 0,
              otherFees: 0,
              feeDirection: 'PAY',
              notes: input.notes?.trim() || 'Bank balance adjustment',
            },
            null,
            actor,
            db,
          );
          count++;
        }
      }
    }

    return { updated: true, count };
  }, db);
}

// -----------------------------------------------------------------------------
// Overview — the strip across the top of the Banking screen
// -----------------------------------------------------------------------------

export interface BankAccountPositionRow {
  accountId: string;
  name: string;
  key: string;
  isActive: number;
  received: number;
  transferred: number;
  net: number;
  balance: number;
  count: number;
}

export interface BankingOverviewResult {
  accounts: BankAccountPositionRow[];
  totals: {
    received: number;
    transferred: number;
    net: number;
    /** Fees the shop earned, and fees it was charged, over the period. */
    feeReceived: number;
    feePaid: number;
    /** Flat bank charges paid: transactions, customer advances, shop advances, internal transfers. */
    bankCharges: number;
    /** net + feeReceived - feePaid. */
    netAfterFees: number;
    count: number;
  };
  bankBalance: number;
  cashInHand: CashInHandRow;
  range: { from: string; to: string };
}

/**
 * Per-account figures for the chosen period, alongside the all-time balance.
 *
 * Both are shown because they answer different questions and one cannot stand in
 * for the other: "what moved this week" changes with the filter, while "what is
 * left in the account" must not — a balance that fell when somebody picked
 * "Today" would be read as money going missing.
 *
 * EVERY FIGURE HERE IS SPLIT BY TYPE, and each movement is counted once:
 *
 *   transferred  TRANSFER rows, against the account the money LEFT
 *   received     RECEIVE rows,  against the account the money ARRIVED IN
 *
 * An earlier version summed by direction instead — every row with a fromAccountId
 * counted as "out" and every row with a toAccountId as "in". That is wrong for the
 * way this screen is actually used: the two account pickers name the *provider* on
 * each side, so a customer paying by Kpay into the shop's Kpay produces a row with
 * Kpay on both sides. Summing by direction counted that single row as both money in
 * AND money out, and a shop with two such rows saw its own totals doubled while the
 * list underneath it showed the right split.
 *
 * The consequence to keep in mind: a TRANSFER is money out of the shop, full stop,
 * even when the receiving side happens to be another account the shop registered.
 * That matches the label the user chose on the form, which is the only thing that
 * can be trusted to say which way the money went.
 */
export function bankingOverview(
  range: DayRangeInput,
  db: Db = getDatabase(),
): BankingOverviewResult {
  const accounts = db
    .prepare(
      `SELECT a.id AS accountId, a.name, a.key, a.isActive,
              COALESCE((SELECT SUM(t.amount) FROM "BankTransaction" t
                         WHERE t.type = 'RECEIVE' AND t.toAccountId = a.id AND t.isDeleted = 0
                           AND t.transactionDay BETWEEN ? AND ?), 0) AS received,
              COALESCE((SELECT SUM(t.amount) FROM "BankTransaction" t
                         WHERE t.type = 'TRANSFER' AND t.fromAccountId = a.id AND t.isDeleted = 0
                           AND t.transactionDay BETWEEN ? AND ?), 0) AS transferred,
              -- Counted once each: a row is a receipt INTO this account or a
              -- transfer OUT of it, never both.
              (SELECT COUNT(*) FROM "BankTransaction" t
                WHERE t.isDeleted = 0 AND t.transactionDay BETWEEN ? AND ?
                  AND ((t.type = 'RECEIVE' AND t.toAccountId = a.id)
                    OR (t.type = 'TRANSFER' AND t.fromAccountId = a.id))) AS count,
              COALESCE((SELECT SUM(s.balance) FROM "ShopBankAccount" s
                         WHERE s.bankAccountId = a.id), 0)
                + COALESCE((SELECT SUM(t.amount - t.otherFees) FROM "BankTransaction" t
                         WHERE t.type = 'RECEIVE' AND t.toAccountId = a.id
                           AND t.isDeleted = 0), 0)
                - COALESCE((SELECT SUM(t.amount + t.otherFees - CASE WHEN t.advanceRole = 'WITHDRAWAL' THEN t.feeAmount ELSE 0 END) FROM "BankTransaction" t
                             WHERE t.type = 'TRANSFER' AND t.fromAccountId = a.id
                               AND t.isDeleted = 0), 0)
                + COALESCE((SELECT SUM(i.amount) FROM "InternalTransfer" i
                             WHERE i.toAccountId = a.id AND i.isDeleted = 0), 0)
                - COALESCE((SELECT SUM(i.amount + i.bankCharges) FROM "InternalTransfer" i
                             WHERE i.fromAccountId = a.id AND i.isDeleted = 0), 0)
                + COALESCE((SELECT SUM(sas.actualAmount) FROM "ShopAdvanceSettlement" sas
                             JOIN "ShopBankAccount" s ON s.id = sas.toShopAccountId
                            WHERE s.bankAccountId = a.id AND sas.isDeleted = 0), 0)
                - COALESCE((SELECT SUM(sa.amount + sa.bankCharges) FROM "ShopAdvance" sa
                             JOIN "ShopBankAccount" s ON s.id = sa.fromShopAccountId
                            WHERE s.bankAccountId = a.id AND sa.isDeleted = 0), 0)
                + COALESCE((SELECT SUM(e.amount) FROM "ShopAccountEntry" e
                             JOIN "ShopBankAccount" s ON s.id = e.shopAccountId
                            WHERE s.bankAccountId = a.id), 0) AS balance
         FROM "BankAccount" a
        WHERE a.isActive = 1
           -- A retired account holding money must stay on screen, or the figure
           -- would simply disappear the day it was switched off.
           OR EXISTS (SELECT 1 FROM "BankTransaction" t
                       WHERE (t.fromAccountId = a.id OR t.toAccountId = a.id) AND t.isDeleted = 0)
           OR EXISTS (SELECT 1 FROM "InternalTransfer" i
                       WHERE (i.fromAccountId = a.id OR i.toAccountId = a.id) AND i.isDeleted = 0)
           OR EXISTS (SELECT 1 FROM "ShopAdvance" sa JOIN "ShopBankAccount" s ON s.id = sa.fromShopAccountId
                       WHERE s.bankAccountId = a.id AND sa.isDeleted = 0)
           OR EXISTS (SELECT 1 FROM "ShopAdvanceSettlement" sas JOIN "ShopBankAccount" s ON s.id = sas.toShopAccountId
                       WHERE s.bankAccountId = a.id AND sas.isDeleted = 0)
           OR EXISTS (SELECT 1 FROM "ShopAccountEntry" e JOIN "ShopBankAccount" s ON s.id = e.shopAccountId
                       WHERE s.bankAccountId = a.id)
        ORDER BY a.name ASC`,
    )
    .all(
      range.from,
      range.to,
      range.from,
      range.to,
      range.from,
      range.to,
    ) as Array<Omit<BankAccountPositionRow, 'net'>>;

  const positions: BankAccountPositionRow[] = accounts.map((account) => ({
    ...account,
    net: account.received - account.transferred,
  }));

  /**
   * The same split, over every movement in the period.
   *
   * Identical to the transferTotal / receiveTotal that listBankTransactions
   * reports for the rows on screen, so the strip at the top of the page and the
   * line under the table can never disagree — which they did while this summed by
   * direction and that summed by type.
   */
  const totals = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN advanceRole IS NULL THEN 1 ELSE 0 END), 0) AS count,
              -- Advances are left out of these, matching the Transactions list.
              -- They still count in the account balances above: that money is there.
              COALESCE(SUM(CASE WHEN advanceRole IS NULL AND type = 'RECEIVE' THEN amount ELSE 0 END), 0) AS received,
              COALESCE(SUM(CASE WHEN advanceRole IS NULL AND type = 'TRANSFER' THEN amount ELSE 0 END), 0) AS transferred,
              -- Fees split by the DIRECTION OF THE FEE, not by the type of the
              -- movement carrying it. A commission the shop earned is money in
              -- whether it came with a receipt or a transfer, and a charge the
              -- wallet took is money out on the same footing. Fees on customer
              -- advances and on shop advance repayments are the shop's too, so
              -- they count here even though those movements are listed elsewhere.
              COALESCE(SUM(CASE WHEN feeDirection = 'RECEIVE' THEN feeAmount ELSE 0 END), 0)
                + COALESCE((SELECT SUM(feeAmount) FROM "ShopAdvanceSettlement"
                             WHERE isDeleted = 0 AND feeDirection = 'RECEIVE'
                               AND settlementDay BETWEEN ? AND ?), 0)
                AS feeReceived,
              COALESCE(SUM(CASE WHEN feeDirection = 'PAY' THEN feeAmount ELSE 0 END), 0)
                + COALESCE((SELECT SUM(feeAmount) FROM "ShopAdvanceSettlement"
                             WHERE isDeleted = 0 AND feeDirection = 'PAY'
                               AND settlementDay BETWEEN ? AND ?), 0)
                AS feePaid,
              -- Flat bank charges the shop paid, wherever they were recorded:
              -- transactions and customer advances, shop advances, internal transfers, supplier payments, expenses.
              COALESCE(SUM(otherFees), 0)
                + COALESCE((SELECT SUM(bankCharges) FROM "ShopAdvance"
                             WHERE isDeleted = 0 AND advanceDay BETWEEN ? AND ?), 0)
                + COALESCE((SELECT SUM(bankCharges) FROM "InternalTransfer"
                             WHERE isDeleted = 0 AND transferDay BETWEEN ? AND ?), 0)
                + COALESCE((SELECT SUM(bankCharges) FROM "SupplierPayment"
                             WHERE paidDay BETWEEN ? AND ?), 0)
                + COALESCE((SELECT SUM(bankCharges) FROM "Expense"
                             WHERE isDeleted = 0 AND expenseDay BETWEEN ? AND ?), 0)
                - COALESCE((SELECT SUM(amount) FROM "ShopAccountEntry"
                             WHERE source = 'Product purchase charges' AND entryDay BETWEEN ? AND ?), 0)
                AS bankCharges
         FROM "BankTransaction"
        WHERE isDeleted = 0 AND transactionDay BETWEEN ? AND ?`,
    )
    .get(
      range.from, range.to, range.from, range.to,
      range.from, range.to, range.from, range.to,
      range.from, range.to, range.from, range.to,
      range.from, range.to, range.from, range.to,
    ) as {
    count: number;
    received: number;
    transferred: number;
    feeReceived: number;
    feePaid: number;
    bankCharges: number;
  };

  const net = totals.received - totals.transferred;

  return {
    accounts: positions,
    totals: {
      ...totals,
      net,
      /**
       * What the shop is up over the period once fees are taken into account:
       * money in, less money out, plus commissions earned, less charges paid.
       *
       * NOT the sum of the Actual column in the list. That column sums money in
       * and money out together, which is the mistake this screen already made
       * once with its received/transferred split. This keeps the directions
       * apart and folds the fees in on the side each one belongs to.
       */
      netAfterFees: net + totals.feeReceived - totals.feePaid,
    },
    bankBalance: positions.reduce((total, account) => total + account.balance, 0),
    cashInHand: cashInHand(db),
    range: { from: range.from, to: range.to },
  };
}

// -----------------------------------------------------------------------------
// Internal Transfers — money moved between the shop's own bank accounts
// -----------------------------------------------------------------------------

export interface InternalTransferRow {
  id: string;
  transferNumber: string;
  transferDate: string;
  transferDay: string;
  fromShopAccountId: string;
  toShopAccountId: string;
  fromAccountId: string;
  toAccountId: string;
  fromBankName: string;
  fromBankKey: string;
  fromAccountNumber: string;
  fromAccountName: string;
  toBankName: string;
  toBankKey: string;
  toAccountNumber: string;
  toAccountName: string;
  amount: number;
  /** Taken from the FROM account on top of the amount. */
  bankCharges: number;
  notes: string | null;
  outTransactionId: string | null;
  inTransactionId: string | null;
  isDeleted: number;
  deletedReason: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

const INTERNAL_TRANSFER_SELECT = `
  SELECT it.id, it.transferNumber, it.transferDate, it.transferDay,
         it.fromShopAccountId, it.toShopAccountId,
         it.fromAccountId, it.toAccountId,
         fb.name AS fromBankName, fb.key AS fromBankKey,
         it.fromAccountNumber, it.fromAccountName,
         tb.name AS toBankName, tb.key AS toBankKey,
         it.toAccountNumber, it.toAccountName,
         it.amount, it.bankCharges, it.notes,
         it.outTransactionId, it.inTransactionId,
         it.isDeleted, it.deletedReason,
         it.createdBy, u.fullName AS createdByName,
         it.createdAt, it.updatedAt
    FROM "InternalTransfer" it
    JOIN "BankAccount" fb ON fb.id = it.fromAccountId
    JOIN "BankAccount" tb ON tb.id = it.toAccountId
    LEFT JOIN "User" u ON u.id = it.createdBy
`;

export function getInternalTransfer(id: string, db: Db = getDatabase()): InternalTransferRow {
  const row = db
    .prepare(`${INTERNAL_TRANSFER_SELECT} WHERE it.id = ?`)
    .get(id) as InternalTransferRow | undefined;
  if (!row) throw errors.notFound('internal transfer');
  return row;
}

export function listInternalTransfers(
  query: InternalTransferListQuery,
  db: Db = getDatabase(),
): {
  rows: InternalTransferRow[];
  total: number;
  totalAmount: number;
} {
  const where: string[] = [];
  const params: unknown[] = [];

  if (query.deletedOnly) where.push('it.isDeleted = 1');
  else if (!query.includeDeleted) where.push('it.isDeleted = 0');
  if (query.from) {
    where.push('it.transferDay >= ?');
    params.push(query.from);
  }
  if (query.to) {
    where.push('it.transferDay <= ?');
    params.push(query.to);
  }
  if (query.fromShopAccountId) {
    where.push('it.fromShopAccountId = ?');
    params.push(query.fromShopAccountId);
  }
  if (query.toShopAccountId) {
    where.push('it.toShopAccountId = ?');
    params.push(query.toShopAccountId);
  }
  if (query.shopAccountId) {
    where.push('(it.fromShopAccountId = ? OR it.toShopAccountId = ?)');
    params.push(query.shopAccountId, query.shopAccountId);
  }
  if (query.search) {
    where.push(
      `(it.transferNumber LIKE ? COLLATE NOCASE
        OR it.fromAccountNumber LIKE ? OR it.toAccountNumber LIKE ?
        OR it.fromAccountName LIKE ? COLLATE NOCASE OR it.toAccountName LIKE ? COLLATE NOCASE
        OR fb.name LIKE ? COLLATE NOCASE OR fb.key LIKE ? COLLATE NOCASE
        OR tb.name LIKE ? COLLATE NOCASE OR tb.key LIKE ? COLLATE NOCASE
        OR it.notes LIKE ? COLLATE NOCASE)`,
    );
    const like = `%${query.search}%`;
    params.push(like, like, like, like, like, like, like, like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const aggregate = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN it.isDeleted = 0 THEN it.amount ELSE 0 END), 0) AS totalAmount
         FROM "InternalTransfer" it
         JOIN "BankAccount" fb ON fb.id = it.fromAccountId
         JOIN "BankAccount" tb ON tb.id = it.toAccountId
       ${whereSql}`,
    )
    .get(...params) as { total: number; totalAmount: number };

  const rows = db
    .prepare(
      `${INTERNAL_TRANSFER_SELECT}
       ${whereSql}
       ORDER BY it.transferDate DESC, it.createdAt DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, query.pageSize, query.page * query.pageSize) as InternalTransferRow[];

  return {
    rows,
    total: aggregate.total,
    totalAmount: aggregate.totalAmount,
  };
}

export function createInternalTransfer(
  input: CreateInternalTransferInput,
  actor: SessionUser,
  db: Db = getDatabase(),
): InternalTransferRow {
  return transaction(() => {
    if (input.fromShopAccountId === input.toShopAccountId) {
      throw errors.validation('Source and destination accounts must be different.', {
        toShopAccountId: 'Choose a different account to transfer to',
      });
    }

    if (input.amount <= 0) {
      throw errors.validation('Amount must be more than zero.', {
        amount: 'Required',
      });
    }

    const fromShopAccount = getShopBankAccount(input.fromShopAccountId, db);
    const toShopAccount = getShopBankAccount(input.toShopAccountId, db);

    if (!fromShopAccount.isActive) {
      throw errors.validation('The source account is inactive.', {
        fromShopAccountId: 'Account is inactive',
      });
    }
    if (!toShopAccount.isActive) {
      throw errors.validation('The destination account is inactive.', {
        toShopAccountId: 'Account is inactive',
      });
    }

    if (fromShopAccount.balance <= 0) {
      throw errors.validation(
        `"${fromShopAccount.accountName}" has no available balance to transfer.`,
        {
          fromShopAccountId: 'Insufficient balance',
          amount: 'Account has zero or negative balance',
        },
      );
    }

    const bankCharges = input.bankCharges ?? 0;
    if (addMoney(input.amount, bankCharges) > fromShopAccount.balance) {
      throw errors.validation(
        `Cannot transfer more than the current balance (${formatMoney(fromShopAccount.balance)}) of "${fromShopAccount.accountName}"${bankCharges ? ', including the bank charges' : ''}.`,
        {
          amount: `Exceeds current balance of ${formatMoney(fromShopAccount.balance)}`,
        },
      );
    }

    const fromBank = usableAccount(fromShopAccount.bankAccountId, db);
    const toBank = usableAccount(toShopAccount.bankAccountId, db);

    const transferId = newId();
    const transferNumber = nextNumber('banking', db);
    const now = nowInstant();
    const transferDate = localDateTimeToInstant(input.transferAt);
    const transferDay = localDateTimeToDay(input.transferAt);

    // Insert InternalTransfer record (no BankTransaction rows — balance is tracked
    // directly on ShopBankAccount.balance, avoiding the calculatedBalance override
    // that only accounts for BankTransaction sums and would ignore the stored balance).
    db.prepare(
      `INSERT INTO "InternalTransfer" (
         id, transferNumber, transferDate, transferDay,
         fromShopAccountId, toShopAccountId,
         fromAccountId, toAccountId,
         fromAccountNumber, fromAccountName,
         toAccountNumber, toAccountName,
         amount, bankCharges, notes,
         outTransactionId, inTransactionId,
         isDeleted, deletedReason,
         createdBy, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, ?, ?)`,
    ).run(
      transferId,
      transferNumber,
      transferDate,
      transferDay,
      fromShopAccount.id,
      toShopAccount.id,
      fromShopAccount.bankAccountId,
      toShopAccount.bankAccountId,
      fromShopAccount.accountNumber,
      fromShopAccount.accountName,
      toShopAccount.accountNumber,
      toShopAccount.accountName,
      input.amount,
      bankCharges,
      input.notes?.trim() || null,
      actor.id,
      now,
      now,
    );

    recordAudit(
      {
        userId: actor.id,
        action: 'CREATE',
        entityName: 'InternalTransfer',
        entityId: transferId,
        summary: `Transferred ${formatMoney(input.amount)} from ${fromBank.name} (${fromShopAccount.accountNumber}) to ${toBank.name} (${toShopAccount.accountNumber})`,
        newValues: input,
      },
      db,
    );

    return getInternalTransfer(transferId, db);
  }, db);
}

export function deleteInternalTransfer(
  id: string,
  reason: string,
  actor: SessionUser,
  db: Db = getDatabase(),
): { deleted: true } {
  return transaction(() => {
    const transfer = getInternalTransfer(id, db);
    if (transfer.isDeleted) {
      throw errors.invalidState('This internal transfer has already been deleted.');
    }

    const now = nowInstant();

    db.prepare(
      `UPDATE "InternalTransfer"
          SET isDeleted = 1, deletedReason = ?, updatedAt = ?
        WHERE id = ?`,
    ).run(reason, now, id);

    recordAudit(
      {
        userId: actor.id,
        action: 'DELETE',
        entityName: 'InternalTransfer',
        entityId: id,
        summary: `Deleted internal transfer ${transfer.transferNumber} of ${formatMoney(transfer.amount)}: ${reason}`,
        oldValues: transfer,
      },
      db,
    );

    return { deleted: true };
  }, db);
}



// -----------------------------------------------------------------------------
// Shop Advances (Money advanced from shop cash/account to external recipients)
// -----------------------------------------------------------------------------

export interface ShopAdvanceRow {
  id: string;
  advanceNumber: string;
  fromType: ShopAdvanceFromType;
  fromShopAccountId: string | null;
  fromBankName: string | null;
  fromBankKey: string | null;
  fromAccountNumber: string | null;
  fromAccountName: string | null;
  toType: ShopAdvanceDestinationType;
  recipientName: string;
  recipientPhone: string | null;
  toBankName: string | null;
  toAccountNumber: string | null;
  toAccountName: string | null;
  amount: number;
  /** Charged to the shop's account on top of the amount; the recipient does not owe it. */
  bankCharges: number;
  advanceDate: string;
  advanceDay: string;
  notes: string | null;
  parentId: string | null;
  received: number;
  remaining: number;
  settlementCount: number;
  lastSettlementDate: string | null;
  /** Latest of the advance, its live extra payments and its live repayments. */
  lastActivityDate: string;
  status: ShopAdvanceStatus;
  isDeleted: number;
  deletedReason: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ShopAdvanceSettlementRow {
  id: string;
  shopAdvanceId: string;
  settlementNumber: string;
  toType: ShopAdvanceSourceType;
  toShopAccountId: string | null;
  toBankName: string | null;
  toBankKey: string | null;
  toAccountNumber: string | null;
  toAccountName: string | null;
  fromBankName: string | null;
  fromBankKey: string | null;
  fromAccountNumber: string | null;
  fromAccountName: string | null;
  amount: number;
  feeBasisPoints: number;
  feeAmount: number;
  feeDirection: BankFeeDirection;
  actualAmount: number;
  settlementDate: string;
  settlementDay: string;
  notes: string | null;
  isDeleted: number;
  deletedReason: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

const SHOP_ADVANCE_BASE_SELECT = `
  SELECT sa.id, sa.advanceNumber, sa.advanceDate, sa.advanceDay,
         sa.fromType, sa.fromShopAccountId,
         sa.fromBankName, sa.fromBankKey, sa.fromAccountNumber, sa.fromAccountName,
         sa.toType, sa.recipientName, sa.recipientPhone,
         sa.toBankName, sa.toAccountNumber, sa.toAccountName,
         sa.amount + COALESCE((SELECT SUM(p.amount) FROM "ShopAdvance" p
                                WHERE p.parentId = sa.id AND p.isDeleted = 0), 0) AS amount,
         sa.bankCharges + COALESCE((SELECT SUM(p.bankCharges) FROM "ShopAdvance" p
                                     WHERE p.parentId = sa.id AND p.isDeleted = 0), 0) AS bankCharges,
         sa.notes, sa.parentId,
         sa.isDeleted, sa.deletedReason,
         sa.createdBy, u.fullName AS createdByName,
         sa.createdAt, sa.updatedAt
    FROM "ShopAdvance" sa
    LEFT JOIN "User" u ON u.id = sa.createdBy
`;

const SHOP_ADVANCE_SELECT = `
  SELECT a.*,
         a.amount - a.received AS remaining,
         CASE WHEN a.amount - a.received <= 0 THEN 'SETTLED' ELSE 'OPEN' END AS status
    FROM (
      SELECT sa.*,
             COALESCE((SELECT SUM(s.amount) FROM "ShopAdvanceSettlement" s
                        WHERE s.shopAdvanceId = sa.id AND s.isDeleted = 0), 0) AS received,
             (SELECT COUNT(*) FROM "ShopAdvanceSettlement" s
                WHERE s.shopAdvanceId = sa.id AND s.isDeleted = 0) AS settlementCount,
             (SELECT MAX(s.settlementDate) FROM "ShopAdvanceSettlement" s
                WHERE s.shopAdvanceId = sa.id AND s.isDeleted = 0) AS lastSettlementDate,
             MAX(sa.advanceDate,
                 COALESCE((SELECT MAX(p.advanceDate) FROM "ShopAdvance" p
                            WHERE p.parentId = sa.id AND p.isDeleted = 0), sa.advanceDate),
                 COALESCE((SELECT MAX(s.settlementDate) FROM "ShopAdvanceSettlement" s
                            WHERE s.shopAdvanceId = sa.id AND s.isDeleted = 0), sa.advanceDate)) AS lastActivityDate
        FROM (${SHOP_ADVANCE_BASE_SELECT}) sa
    ) a
`;

const SHOP_ADVANCE_SETTLEMENT_SELECT = `
  SELECT sas.id, sas.shopAdvanceId, sas.settlementNumber, sas.settlementDate, sas.settlementDay,
         sas.toType, sas.toShopAccountId,
         sas.toBankName, sas.toBankKey, sas.toAccountNumber, sas.toAccountName,
         sas.fromBankName, sas.fromBankKey, sas.fromAccountNumber, sas.fromAccountName,
         sas.amount, sas.feeBasisPoints, sas.feeAmount, sas.feeDirection, sas.actualAmount,
         sas.notes,
         sas.isDeleted, sas.deletedReason,
         sas.createdBy, u.fullName AS createdByName,
         sas.createdAt, sas.updatedAt
    FROM "ShopAdvanceSettlement" sas
    LEFT JOIN "User" u ON u.id = sas.createdBy
`;

export type ShopAdvancePaymentRow = Pick<
  ShopAdvanceRow,
  | 'id' | 'advanceNumber' | 'advanceDate' | 'fromType' | 'fromBankName' | 'fromAccountNumber'
  | 'fromAccountName' | 'toType' | 'toBankName' | 'toAccountNumber' | 'toAccountName'
  | 'amount' | 'bankCharges' | 'notes' | 'parentId' | 'isDeleted' | 'deletedReason' | 'createdByName'
>;

/** Deleted payments and repayments are included (flagged isDeleted) so they can be checked. */
export function getShopAdvance(
  id: string,
  db: Db = getDatabase(),
): { advance: ShopAdvanceRow; payments: ShopAdvancePaymentRow[]; settlements: ShopAdvanceSettlementRow[] } {
  const advance = db
    .prepare(`SELECT * FROM (${SHOP_ADVANCE_SELECT}) a WHERE a.id = ?`)
    .get(id) as ShopAdvanceRow | undefined;
  if (!advance) throw errors.notFound('shop advance');

  const payments = db
    .prepare(
      `SELECT id, advanceNumber, advanceDate, fromType, fromBankName, fromAccountNumber,
              fromAccountName, toType, toBankName, toAccountNumber, toAccountName,
              amount, bankCharges, notes, parentId, isDeleted, deletedReason,
              (SELECT u.fullName FROM "User" u WHERE u.id = "ShopAdvance".createdBy) AS createdByName
         FROM "ShopAdvance"
        WHERE id = ? OR parentId = ?
        ORDER BY advanceDate DESC, createdAt DESC`,
    )
    .all(id, id) as ShopAdvancePaymentRow[];

  const settlements = db
    .prepare(
      `${SHOP_ADVANCE_SETTLEMENT_SELECT}
       WHERE sas.shopAdvanceId = ?
       ORDER BY sas.settlementDate DESC, sas.createdAt DESC`,
    )
    .all(id) as ShopAdvanceSettlementRow[];

  return { advance, payments, settlements };
}

export function listShopAdvances(
  query: ShopAdvanceListQueryInput,
  db: Db = getDatabase(),
): {
  rows: ShopAdvanceRow[];
  total: number;
  openCount: number;
  totalAdvanced: number;
  totalReceived: number;
  outstandingTotal: number;
} {
  const where: string[] = ['a.parentId IS NULL'];
  const params: unknown[] = [];

  if (query.status === 'DELETED') where.push('a.isDeleted = 1');
  else if (!query.includeDeleted) where.push('a.isDeleted = 0');
  if (query.status === 'OPEN') where.push('a.remaining > 0');
  if (query.status === 'SETTLED') where.push('a.remaining <= 0');
  if (query.from) {
    where.push('a.advanceDay >= ?');
    params.push(query.from);
  }
  if (query.to) {
    where.push('a.advanceDay <= ?');
    params.push(query.to);
  }
  if (query.search) {
    where.push(
      `(a.advanceNumber LIKE ? COLLATE NOCASE
        OR a.recipientName LIKE ? COLLATE NOCASE
        OR a.recipientPhone LIKE ? COLLATE NOCASE
        OR a.fromAccountNumber LIKE ? COLLATE NOCASE
        OR a.fromAccountName LIKE ? COLLATE NOCASE
        OR a.fromBankName LIKE ? COLLATE NOCASE
        OR a.toAccountNumber LIKE ? COLLATE NOCASE
        OR a.toAccountName LIKE ? COLLATE NOCASE
        OR a.toBankName LIKE ? COLLATE NOCASE
        OR a.notes LIKE ? COLLATE NOCASE)`,
    );
    const like = `%${query.search}%`;
    params.push(like, like, like, like, like, like, like, like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const countRow = db
    .prepare(`SELECT COUNT(*) AS total FROM (${SHOP_ADVANCE_SELECT}) a ${whereSql}`)
    .get(...params) as { total: number };

  const summary = db
    .prepare(
      `SELECT COUNT(CASE WHEN remaining > 0 THEN 1 END) AS openCount,
              COALESCE(SUM(amount), 0) AS totalAdvanced,
              COALESCE(SUM(received), 0) AS totalReceived,
              COALESCE(SUM(CASE WHEN remaining > 0 THEN remaining ELSE 0 END), 0) AS outstandingTotal
         FROM (${SHOP_ADVANCE_SELECT}) a
        WHERE a.isDeleted = 0 AND a.parentId IS NULL`,
    )
    .get() as {
      openCount: number;
      totalAdvanced: number;
      totalReceived: number;
      outstandingTotal: number;
    };

  const rows = db
    .prepare(
      `SELECT * FROM (${SHOP_ADVANCE_SELECT}) a
       ${whereSql}
       ORDER BY a.lastActivityDate DESC, a.createdAt DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, query.pageSize ?? 50, (query.page ?? 0) * (query.pageSize ?? 50)) as ShopAdvanceRow[];

  return {
    rows,
    total: countRow.total,
    openCount: summary.openCount,
    totalAdvanced: summary.totalAdvanced,
    totalReceived: summary.totalReceived,
    outstandingTotal: summary.outstandingTotal,
  };
}

export function createShopAdvance(
  input: CreateShopAdvanceInput,
  actor: SessionUser,
  db: Db = getDatabase(),
): ShopAdvanceRow {
  return transaction(() => {
    if (input.amount <= 0) {
      throw errors.validation('Amount must be more than zero.', {
        amount: 'Required',
      });
    }

    let recipientName = input.recipientName.trim();
    let recipientPhone = input.recipientPhone?.trim() || null;
    if (input.parentId) {
      const { advance: parent } = getShopAdvance(input.parentId, db);
      if (parent.isDeleted || parent.parentId) {
        throw errors.invalidState('Pay more on an advance that is still recorded.');
      }
      recipientName = parent.recipientName;
      recipientPhone = parent.recipientPhone;
    }

    // Only a transfer from a shop account to a bank or wallet carries bank charges.
    const bankCharges =
      input.fromType === 'SHOP_ACCOUNT' && input.toType === 'ACCOUNT' ? (input.bankCharges ?? 0) : 0;

    let fromBankName: string | null = null;
    let fromBankKey: string | null = null;
    let fromAccountNumber: string | null = null;
    let fromAccountName: string | null = null;
    let fromShopAccountId: string | null = null;

    if (input.fromType === 'CASH') {
      const cash = cashInHand(db);
      if (input.amount > cash.amount) {
        throw errors.validation(
          `Cannot advance more than current cash in hand balance (${formatMoney(cash.amount)}).`,
          { amount: `Exceeds cash in hand balance of ${formatMoney(cash.amount)}` },
        );
      }
    } else if (input.fromType === 'SHOP_ACCOUNT') {
      if (!input.fromShopAccountId) {
        throw errors.validation('Choose a shop account to transfer from.', {
          fromShopAccountId: 'Required',
        });
      }
      const fromShopAccount = getShopBankAccount(input.fromShopAccountId, db);
      if (!fromShopAccount.isActive) {
        throw errors.validation('The source account is inactive.', {
          fromShopAccountId: 'Account is inactive',
        });
      }
      if (addMoney(input.amount, bankCharges) > fromShopAccount.balance) {
        throw errors.validation(
          `Cannot advance more than current balance (${formatMoney(fromShopAccount.balance)}) of "${fromShopAccount.accountName}"${bankCharges ? ', including the bank charges' : ''}.`,
          { amount: `Exceeds current balance of ${formatMoney(fromShopAccount.balance)}` },
        );
      }
      fromShopAccountId = fromShopAccount.id;
      fromBankName = fromShopAccount.bankName;
      fromBankKey = fromShopAccount.bankKey;
      fromAccountNumber = fromShopAccount.accountNumber;
      fromAccountName = fromShopAccount.accountName;
    }

    let toBankName: string | null = null;
    let toAccountNumber: string | null = null;
    let toAccountName: string | null = null;

    if (input.toType === 'ACCOUNT') {
      if (!input.toAccountNumber?.trim()) {
        throw errors.validation('Enter recipient account number.', {
          toAccountNumber: 'Required',
        });
      }
      toBankName = input.toBankName?.trim() || null;
      toAccountNumber = input.toAccountNumber.trim();
      toAccountName = input.toAccountName?.trim() || null;
    }

    const id = newId();
    const advanceNumber = nextNumber('banking', db);
    const now = nowInstant();
    const advanceDate = localDateTimeToInstant(input.advanceAt);
    const advanceDay = localDateTimeToDay(input.advanceAt);

    db.prepare(
      `INSERT INTO "ShopAdvance" (
         id, advanceNumber, advanceDate, advanceDay,
         fromType, fromShopAccountId,
         fromBankName, fromBankKey, fromAccountNumber, fromAccountName,
         toType, recipientName, recipientPhone,
         toBankName, toAccountNumber, toAccountName,
         amount, bankCharges, notes, parentId,
         isDeleted, deletedReason,
         createdBy, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
    ).run(
      id,
      advanceNumber,
      advanceDate,
      advanceDay,
      input.fromType,
      fromShopAccountId,
      fromBankName,
      fromBankKey,
      fromAccountNumber,
      fromAccountName,
      input.toType,
      recipientName,
      recipientPhone,
      toBankName,
      toAccountNumber,
      toAccountName,
      input.amount,
      bankCharges,
      input.notes?.trim() || null,
      input.parentId ?? null,
      actor.id,
      now,
      now,
    );

    if (input.fromType === 'CASH') {
      adjustCashInHand(
        -input.amount,
        'Shop advance', `Shop Advance · ${advanceNumber} (${recipientName})`,
        actor.id,
        db,
      );
    }

    recordAudit(
      {
        userId: actor.id,
        action: 'CREATE',
        entityName: 'ShopAdvance',
        entityId: id,
        summary: `Created shop advance ${advanceNumber} of ${formatMoney(input.amount)} to ${recipientName}`,
        newValues: input,
      },
      db,
    );

    return getShopAdvance(input.parentId ?? id, db).advance;
  }, db);
}

export function receiveShopAdvance(
  input: ReceiveShopAdvanceInput,
  actor: SessionUser,
  db: Db = getDatabase(),
): { advance: ShopAdvanceRow; settlement: ShopAdvanceSettlementRow } {
  return transaction(() => {
    const { advance } = getShopAdvance(input.shopAdvanceId, db);
    if (advance.isDeleted) {
      throw errors.invalidState('This advance has been deleted.');
    }
    if (advance.parentId) {
      throw errors.invalidState('Receive repayments on the advance itself.');
    }
    if (advance.status === 'SETTLED' || advance.remaining <= 0) {
      throw errors.invalidState('This advance has already been fully settled.');
    }
    // Cash: the shop PAYS the fee, so it takes in the repayment less the fee.
    // Transfer: the shop RECEIVES the fee, paid on top of the repayment — or,
    // when the payer already included it, the part of what arrived above it.
    const isCash = input.toType === 'CASH';
    const feeDirection: BankFeeDirection = isCash ? 'PAY' : 'RECEIVE';
    const included = !isCash && Boolean(input.feeIncluded);
    const { feeAmount, feeBasisPoints } = resolveFee(
      input.amount,
      input.feeBasisPoints ?? 0,
      input.feeAmount,
      included,
    );
    const principal = included ? subtractMoney(input.amount, feeAmount) : input.amount;
    const actualAmount = isCash ? subtractMoney(principal, feeAmount) : addMoney(principal, feeAmount);

    if (principal <= 0) {
      throw errors.validation('Amount must be more than zero.', { amount: 'Required' });
    }
    if (principal > advance.remaining) {
      throw errors.validation(
        `Repayment amount cannot exceed remaining balance of ${formatMoney(advance.remaining)}.`,
        { amount: `Maximum is ${formatMoney(advance.remaining)}` },
      );
    }

    let toBankName: string | null = null;
    let toBankKey: string | null = null;
    let toAccountNumber: string | null = null;
    let toAccountName: string | null = null;
    let toShopAccountId: string | null = null;

    if (input.toType === 'SHOP_ACCOUNT') {
      if (!input.toShopAccountId) {
        throw errors.validation('Choose a shop account to receive into.', {
          toShopAccountId: 'Required',
        });
      }
      const toShopAccount = getShopBankAccount(input.toShopAccountId, db);
      if (!toShopAccount.isActive) {
        throw errors.validation('The destination account is inactive.', {
          toShopAccountId: 'Account is inactive',
        });
      }
      toShopAccountId = toShopAccount.id;
      toBankName = toShopAccount.bankName;
      toBankKey = toShopAccount.bankKey;
      toAccountNumber = toShopAccount.accountNumber;
      toAccountName = toShopAccount.accountName;
    }

    // Where a transfer came from. The bank is optional ("not listed").
    const fromBank =
      !isCash && input.fromAccountId ? getBankAccount(input.fromAccountId, db) : null;

    const settlementId = newId();
    const settlementNumber = nextNumber('banking', db);
    const now = nowInstant();
    const settlementDate = localDateTimeToInstant(input.receivedAt);
    const settlementDay = localDateTimeToDay(input.receivedAt);

    db.prepare(
      `INSERT INTO "ShopAdvanceSettlement" (
         id, shopAdvanceId, settlementNumber, settlementDate, settlementDay,
         toType, toShopAccountId,
         toBankName, toBankKey, toAccountNumber, toAccountName,
         fromBankName, fromBankKey, fromAccountNumber, fromAccountName,
         amount, feeBasisPoints, feeAmount, feeDirection, actualAmount,
         notes,
         isDeleted, deletedReason,
         createdBy, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
    ).run(
      settlementId,
      advance.id,
      settlementNumber,
      settlementDate,
      settlementDay,
      input.toType,
      toShopAccountId,
      toBankName,
      toBankKey,
      toAccountNumber,
      toAccountName,
      fromBank?.name ?? null,
      fromBank?.key ?? null,
      isCash ? null : (input.fromAccountNumber?.trim() || null),
      isCash ? null : (input.fromAccountName?.trim() || null),
      principal,
      feeBasisPoints,
      feeAmount,
      feeDirection,
      actualAmount,
      input.notes?.trim() || null,
      actor.id,
      now,
      now,
    );

    if (input.toType === 'CASH') {
      adjustCashInHand(
        actualAmount,
        'Shop advance repayment', `Shop Advance Repayment · ${settlementNumber} (${advance.advanceNumber})`,
        actor.id,
        db,
      );
    }

    recordAudit(
      {
        userId: actor.id,
        action: 'CREATE',
        entityName: 'ShopAdvanceSettlement',
        entityId: settlementId,
        summary:
          `Received repayment ${settlementNumber} of ${formatMoney(principal)} for advance ${advance.advanceNumber}` +
          (feeAmount > 0
            ? ` (${isCash ? '-' : '+'}${formatMoney(feeAmount)} fee ${isCash ? 'paid' : 'received'}${included ? ', included' : ''})`
            : ''),
        newValues: input,
      },
      db,
    );

    const updated = getShopAdvance(advance.id, db);
    const settlement = updated.settlements.find((s) => s.id === settlementId)!;
    return { advance: updated.advance, settlement };
  }, db);
}

export function deleteShopAdvanceSettlement(
  id: string,
  reason: string,
  actor: SessionUser,
  db: Db = getDatabase(),
): { deleted: true } {
  return transaction(() => {
    const settlement = db
      .prepare(`${SHOP_ADVANCE_SETTLEMENT_SELECT} WHERE sas.id = ?`)
      .get(id) as ShopAdvanceSettlementRow | undefined;
    if (!settlement) throw errors.notFound('shop advance repayment');
    if (settlement.isDeleted) {
      throw errors.invalidState('This repayment has already been deleted.');
    }

    const now = nowInstant();

    db.prepare(
      `UPDATE "ShopAdvanceSettlement"
          SET isDeleted = 1, deletedReason = ?, updatedAt = ?
        WHERE id = ?`,
    ).run(reason, now, id);

    const delta = settlement.actualAmount || settlement.amount;
    if (settlement.toType === 'CASH') {
      adjustCashInHand(
        -delta,
        'Reversal', `Deleted repayment ${settlement.settlementNumber} (${reason})`,
        actor.id,
        db,
      );
    }

    recordAudit(
      {
        userId: actor.id,
        action: 'DELETE',
        entityName: 'ShopAdvanceSettlement',
        entityId: id,
        summary: `Deleted repayment ${settlement.settlementNumber} of ${formatMoney(settlement.amount)}: ${reason}`,
        oldValues: settlement,
      },
      db,
    );

    return { deleted: true };
  }, db);
}

export function deleteShopAdvance(
  id: string,
  reason: string,
  actor: SessionUser,
  db: Db = getDatabase(),
): { deleted: true } {
  return transaction(() => {
    const detail = getShopAdvance(id, db);
    const { advance } = detail;
    // Deleted payments and repayments are listed for checking; only live ones block this.
    const payments = detail.payments.filter((p) => !p.isDeleted);
    const settlements = detail.settlements.filter((s) => !s.isDeleted);
    if (advance.isDeleted) {
      throw errors.invalidState('This advance has already been deleted.');
    }
    if (settlements.length > 0) {
      throw errors.invalidState(
        'Cannot delete a shop advance that has repayments recorded. Delete the repayments first.',
      );
    }
    if (payments.length > 1) {
      throw errors.invalidState('Delete the later payments on this advance first.');
    }
    if (advance.parentId) {
      const { advance: parent } = getShopAdvance(advance.parentId, db);
      if (parent.received > subtractMoney(parent.amount, advance.amount)) {
        throw errors.invalidState(
          'More has been repaid than would be left without this payment. Delete repayments first.',
        );
      }
    }

    const now = nowInstant();

    db.prepare(
      `UPDATE "ShopAdvance"
          SET isDeleted = 1, deletedReason = ?, updatedAt = ?
        WHERE id = ?`,
    ).run(reason, now, id);

    if (advance.fromType === 'CASH') {
      adjustCashInHand(
        advance.amount,
        'Reversal', `Deleted shop advance ${advance.advanceNumber} (${reason})`,
        actor.id,
        db,
      );
    }

    recordAudit(
      {
        userId: actor.id,
        action: 'DELETE',
        entityName: 'ShopAdvance',
        entityId: id,
        summary: `Deleted shop advance ${advance.advanceNumber} of ${formatMoney(advance.amount)}: ${reason}`,
        oldValues: advance,
      },
      db,
    );

    return { deleted: true };
  }, db);
}
