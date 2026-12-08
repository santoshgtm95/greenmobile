/**
 * Expenses, product purchases, POS sales and service payments move real money:
 * cash in hand, or the registered shop account chosen for a non-cash payment.
 * Each movement must change the right balance and appear in that history.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDatabase, type TestDatabase } from './helpers/test-db';
import { completeFirstRunSetup } from '../electron/services/auth.service';
import { getSessionUser, setSessionUser, type SessionUser } from '../electron/session';
import {
  cashInHand,
  getShopBankAccount,
  getShopBankAccountHistory,
  listBankHistory,
  listCashHistory,
  saveBankAccount,
  saveCashCount,
  saveShopBankAccount,
} from '../electron/services/banking.service';
import {
  createExpense,
  deleteExpense,
  listExpenseCategories,
  listRecurringBills,
  saveRecurringBill,
  updateExpense,
} from '../electron/services/expense.service';
import { applyStockCount, createProduct, stockCountSheet } from '../electron/services/product.service';
import { cancelSale, createSale, refundSale } from '../electron/services/sale.service';
import { addServiceItem, addServicePayment, changeServiceStatus, createServiceOrder, removeServiceItem, serviceSummary } from '../electron/services/service.service';
import { serviceReport } from '../electron/services/report-builder.service';
import { listDues } from '../electron/services/customer.service';
import { createPurchaseInvoice, deleteSupplierPayment, paySupplier, saveSupplier } from '../electron/services/purchase.service';
import { bankingOverview } from '../electron/services/banking.service';
import { businessDay } from '../shared/datetime';
import { zCreateExpense, zSalePayment, type FirstRunSetupInput } from '../shared/validation';

let ctx: TestDatabase;
let actor: SessionUser;
let shopAccount: string;
let rent: string;

const SETUP: FirstRunSetupInput = {
  shopName: 'Green Mobile',
  shopAddress: '',
  shopPhone: undefined,
  shopEmail: undefined,
  fullName: 'Owner',
  username: 'owner',
  password: 'owner-pass',
  confirmPassword: 'owner-pass',
  currency: 'THB',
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
  const kbz = saveBankAccount({ name: 'Kanbawza', key: 'Kpay', description: undefined, isActive: true }, actor, ctx.db);
  shopAccount = saveShopBankAccount(
    { bankAccountId: kbz.id, accountNumber: '001-22-3333', accountName: 'Green Mobile', balance: OPENING, isActive: true },
    actor,
    ctx.db,
  ).id;
  rent = listExpenseCategories(false, ctx.db).find((c) => c.name === 'Rent')!.id;
  saveCashCount({ amount: 1_000_000, notes: 'Till' }, actor, ctx.db);
});

afterEach(() => {
  setSessionUser(null);
  ctx.cleanup();
});

const cash = () => cashInHand(ctx.db).amount;
// The account starts with OPENING in it, so expenses can be paid from it; read as the change since.
const OPENING = 1_000_000;
const bank = () => getShopBankAccount(shopAccount, ctx.db).balance - OPENING;

function product(stock: number, purchaseShopAccountId?: string) {
  return createProduct(
    {
      sku: `SKU-${Math.random().toString(36).slice(2, 8)}`,
      barcode: undefined,
      name: 'USB-C Cable',
      description: undefined,
      categoryId: undefined,
      brandId: undefined,
      purchasePrice: 8_000,
      sellingPrice: 10_000,
      taxRate: 0,
      taxRateOverride: false,
      minimumStock: 0,
      unit: 'pcs',
      isSerialized: false,
      warrantyMonths: 0,
      initialStock: stock,
      serials: undefined,
      purchaseShopAccountId,
    },
    actor,
    ctx.db,
  );
}

describe('supplier payment bank charges', () => {
  it('come out of the account on top of the amount, count as bank charges, and go back on delete', () => {
    const supplier = saveSupplier({ name: 'Acme', address: undefined, phone: undefined, isActive: true }, actor, ctx.db);
    let invoice = createPurchaseInvoice(
      {
        invoiceNo: 'INV-BC',
        supplierId: supplier.id,
        invoiceAt: '2026-11-13T10:00',
        paymentMethod: 'COD',
        discount: 0,
        items: [{ productId: product(0).id, freeQty: 0, quantity: 10, unitCost: 1_000 }],
      },
      actor,
      ctx.db,
    );
    invoice = paySupplier(
      { invoiceId: invoice.id, amount: 4_000, shopAccountId: shopAccount, bankCharges: 300, paidAt: '2026-11-13T12:00' },
      actor,
      ctx.db,
    );
    expect(invoice.paid).toBe(4_000);
    expect(invoice.payments[0].bankCharges).toBe(300);
    expect(bank()).toBe(-4_300);
    const range = { from: '2026-11-13', to: '2026-11-13' };
    expect(bankingOverview(range, ctx.db).totals.bankCharges).toBe(300);

    // Cash has no bank charges.
    const before = cash();
    invoice = paySupplier({ invoiceId: invoice.id, amount: 1_000, bankCharges: 300, paidAt: '2026-11-13T12:00' }, actor, ctx.db);
    expect(cash()).toBe(before - 1_000);

    invoice = deleteSupplierPayment(invoice.payments.find((p) => p.bankCharges)!.id, 'Wrong', actor, ctx.db);
    expect(bank()).toBe(0);
    expect(bankingOverview(range, ctx.db).totals.bankCharges).toBe(0);
  });
});

describe('new product bank charges', () => {
  it('come out of the account on top of the opening stock cost and count as bank charges', () => {
    const day = businessDay();
    const p = product(2, shopAccount);
    expect(bank()).toBe(-16_000);
    createProduct({ ...p, sku: 'SKU-BC', barcode: undefined, categoryId: undefined, brandId: undefined, description: undefined,
      initialStock: 2, serials: undefined, purchaseShopAccountId: shopAccount, purchaseBankCharges: 250 }, actor, ctx.db);
    expect(bank()).toBe(-32_250);
    expect(bankingOverview({ from: day, to: day }, ctx.db).totals.bankCharges).toBe(250);
  });
});

describe('expense bank charges', () => {
  it('come out on top of the amount, follow edits, count as bank charges, and go back on delete', () => {
    const day = businessDay();
    const range = { from: day, to: day };
    const base = { categoryId: rent, expenseDay: day, description: 'Rent', paymentMethod: 'BANK_TRANSFER' as const };
    const expense = createExpense({ ...base, amount: 5_000, shopAccountId: shopAccount, bankCharges: 200 }, actor, ctx.db);
    expect(expense.bankCharges).toBe(200);
    expect(bank()).toBe(-5_200);
    expect(bankingOverview(range, ctx.db).totals.bankCharges).toBe(200);

    updateExpense({ ...base, id: expense.id, amount: 5_000, shopAccountId: shopAccount, bankCharges: 500 }, actor, ctx.db);
    expect(bank()).toBe(-5_500);

    // Switched to cash: the charges go away.
    updateExpense({ ...base, id: expense.id, amount: 5_000, paymentMethod: 'CASH', bankCharges: 500 }, actor, ctx.db);
    expect(bank()).toBe(0);
    expect(bankingOverview(range, ctx.db).totals.bankCharges).toBe(0);

    updateExpense({ ...base, id: expense.id, amount: 5_000, shopAccountId: shopAccount, bankCharges: 100 }, actor, ctx.db);
    deleteExpense(expense.id, 'Wrong', actor, ctx.db);
    expect(bank()).toBe(0);
    expect(bankingOverview(range, ctx.db).totals.bankCharges).toBe(0);
  });
});

describe('expenses', () => {
  it('cash comes out of cash in hand, bank out of the chosen account', () => {
    createExpense(
      { categoryId: rent, expenseDay: businessDay(), description: 'Rent', amount: 300_000, paymentMethod: 'CASH', referenceNumber: undefined, notes: undefined },
      actor,
      ctx.db,
    );
    createExpense(
      { categoryId: rent, expenseDay: businessDay(), description: 'Power', amount: 50_000, paymentMethod: 'BANK_TRANSFER', shopAccountId: shopAccount, referenceNumber: 'TX1', notes: undefined },
      actor,
      ctx.db,
    );
    expect(cash()).toBe(700_000);
    expect(bank()).toBe(-50_000);
    expect(listCashHistory({ page: 0, pageSize: 10 }, ctx.db).rows[0].source).toBe('Expense');
    const history = getShopBankAccountHistory({ id: shopAccount }, ctx.db);
    expect(history.transactions.map((i) => [i.typeLabel, i.outAmount])).toEqual([['Expense', 50_000]]);
  });

  it('an edit moves the difference; a delete puts it all back', () => {
    const expense = createExpense(
      { categoryId: rent, expenseDay: businessDay(), description: 'Rent', amount: 300_000, paymentMethod: 'CASH', referenceNumber: undefined, notes: undefined },
      actor,
      ctx.db,
    );
    // Now paid by bank, and less.
    updateExpense(
      { id: expense.id, categoryId: rent, expenseDay: businessDay(), description: 'Rent', amount: 200_000, paymentMethod: 'BANK_TRANSFER', shopAccountId: shopAccount, referenceNumber: undefined, notes: undefined },
      actor,
      ctx.db,
    );
    expect(cash()).toBe(1_000_000);
    expect(bank()).toBe(-200_000);

    deleteExpense(expense.id, 'Entered twice', actor, ctx.db);
    expect(bank()).toBe(0);
  });

  it('leaves expenses from before the upgrade alone when deleted', () => {
    const expense = createExpense(
      { categoryId: rent, expenseDay: businessDay(), description: 'Old', amount: 100_000, paymentMethod: 'CASH', referenceNumber: undefined, notes: undefined },
      actor,
      ctx.db,
    );
    ctx.db.prepare(`UPDATE "Expense" SET moneyLinked = 0 WHERE id = ?`).run(expense.id);
    const before = cash();
    deleteExpense(expense.id, 'Old record', actor, ctx.db);
    expect(cash()).toBe(before);
  });

  it('refuses a bank expense without an account', () => {
    expect(
      zCreateExpense.safeParse({ categoryId: rent, expenseDay: businessDay(), description: 'x', amount: 1, paymentMethod: 'BANK_TRANSFER' }).success,
    ).toBe(false);
  });

  it('refuses to pay more than cash in hand or the account holds', () => {
    const spend = (amount: number, shopAccountId?: string) => () =>
      createExpense(
        { categoryId: rent, expenseDay: businessDay(), description: 'Too much', amount, paymentMethod: shopAccountId ? 'BANK_TRANSFER' : 'CASH', shopAccountId, referenceNumber: shopAccountId && 'TX', notes: undefined },
        actor,
        ctx.db,
      );
    expect(spend(1_000_001)).toThrow(/Not enough in cash in hand/);
    expect(spend(OPENING + 1, shopAccount)).toThrow(/Not enough in Kanbawza 001-22-3333/);
    expect([cash(), bank()]).toEqual([1_000_000, 0]);
    // Exactly what is there is fine.
    spend(1_000_000)();
    expect(cash()).toBe(0);
  });
});

describe('product purchases', () => {
  it('pays for the opening stock from cash or the chosen account', () => {
    product(3); // 3 × 8,000 in cash
    product(2, shopAccount); // 2 × 8,000 from the bank
    product(0, shopAccount); // nothing bought, nothing paid
    expect(cash()).toBe(1_000_000 - 24_000);
    expect(bank()).toBe(-16_000);
  });
});

describe('POS sales', () => {
  it('puts cash (less change) in the drawer and the rest in its account; cancelling takes it back out', () => {
    const p = product(10);
    const startCash = cash();
    const { sale } = createSale(
      {
        customerId: undefined,
        items: [{ productId: p.id, quantity: 2, productSerialId: undefined }], // 20,000
        discountAmount: 0,
        payments: [
          { amount: 15_000, paymentMethod: 'MOBILE_PAYMENT', shopAccountId: shopAccount, referenceNumber: 'KPAY-1', notes: undefined },
          { amount: 10_000, paymentMethod: 'CASH', referenceNumber: undefined, notes: undefined }, // 5,000 change
        ],
        notes: undefined,
      },
      actor,
      ctx.db,
    );
    expect(cash()).toBe(startCash + 5_000);
    expect(bank()).toBe(15_000);

    cancelSale(sale.id, 'Wrong items', actor, ctx.db);
    expect(cash()).toBe(startCash);
    expect(bank()).toBe(0);
  });

  it('pays a refund out of the chosen account', () => {
    const p = product(10);
    const { sale, items } = createSale(
      {
        customerId: undefined,
        items: [{ productId: p.id, quantity: 1, productSerialId: undefined }],
        discountAmount: 0,
        payments: [{ amount: 10_000, paymentMethod: 'BANK_TRANSFER', shopAccountId: shopAccount, referenceNumber: 'TX', notes: undefined }],
        notes: undefined,
      },
      actor,
      ctx.db,
    );
    refundSale(
      { saleId: sale.id, items: [{ saleItemId: items[0].id, quantity: 1, isDefective: false }], reason: 'Changed mind', refundMethod: 'BANK_TRANSFER', shopAccountId: shopAccount, notes: undefined },
      actor,
      ctx.db,
    );
    expect(bank()).toBe(0);

    // The refund entry names the sale's customer, found by the invoice number in its notes.
    const bankRows = listBankHistory({ page: 0, pageSize: 10 }, ctx.db).rows;
    expect(bankRows.slice(0, 2).map((r) => [r.source, r.partyName])).toEqual([
      ['Refund', 'Walk-in Customer'],
      ['Sale', 'Walk-in Customer'],
    ]);
    expect(listBankHistory({ page: 0, pageSize: 10, search: 'walk-in' }, ctx.db).total).toBe(2);
  });

  it('names the customer on sale cash entries', () => {
    const p = product(10);
    createSale(
      {
        customerId: undefined,
        items: [{ productId: p.id, quantity: 1, productSerialId: undefined }],
        discountAmount: 0,
        payments: [{ amount: 10_000, paymentMethod: 'CASH', referenceNumber: undefined, notes: undefined }],
        notes: undefined,
      },
      actor,
      ctx.db,
    );
    const [row] = listCashHistory({ page: 0, pageSize: 1 }, ctx.db).rows;
    expect([row.source, row.partyRole, row.partyName]).toEqual(['Sale', 'Customer', 'Walk-in Customer']);
    expect(listCashHistory({ page: 0, pageSize: 10, search: 'walk-in' }, ctx.db).total).toBe(1);
  });

  it('refuses a non-cash payment without an account', () => {
    expect(zSalePayment.safeParse({ amount: 1, paymentMethod: 'CREDIT_CARD' }).success).toBe(false);
    expect(zSalePayment.safeParse({ amount: 1, paymentMethod: 'CASH' }).success).toBe(true);
  });
});

describe('service payments', () => {
  it('puts the deposit and later payments where they were paid', () => {
    const detail = createServiceOrder(
      {
        customerId: undefined,
        customerName: 'Walk-in',
        customerPhone: '0899999999',
        deviceBrand: 'Samsung',
        deviceModel: 'A15',
        imei: undefined,
        serialNumber: undefined,
        problemDescription: 'Screen',
        initialCondition: undefined,
        estimatedCost: 100_000,
        expectedDate: undefined,
        notes: undefined,
        depositAmount: 50_000,
        depositMethod: 'BANK_TRANSFER',
        depositShopAccountId: shopAccount,
      },
      actor,
      ctx.db,
    );
    expect(bank()).toBe(50_000);

    addServiceItem(
      { serviceOrderId: detail.order.id, productId: undefined, description: 'Labour', quantity: 1, unitCost: 0, sellingPrice: 100_000, type: 'LABOR' },
      actor,
      ctx.db,
    );
    const startCash = cash();
    addServicePayment(
      { serviceOrderId: detail.order.id, amount: 50_000, paymentMethod: 'CASH', referenceNumber: undefined, notes: undefined },
      actor,
      ctx.db,
    );
    expect(cash()).toBe(startCash + 50_000);
    expect(listCashHistory({ page: 0, pageSize: 1 }, ctx.db).rows[0].source).toBe('Service payment');
  });

  it('pays an outside cost from cash or an account, and puts it back when the line is removed', () => {
    // Full 90,000 deposit in cash; the outside repair costs 78,240, paid by bank.
    const detail = createServiceOrder(
      {
        customerId: undefined,
        customerName: 'Walk-in',
        customerPhone: undefined,
        deviceBrand: 'Apple',
        deviceModel: 'iPhone 12',
        imei: undefined,
        serialNumber: undefined,
        problemDescription: 'Board',
        initialCondition: undefined,
        estimatedCost: 90_000,
        expectedDate: undefined,
        notes: undefined,
        depositAmount: 90_000,
        depositMethod: 'CASH',
        depositShopAccountId: undefined,
      },
      actor,
      ctx.db,
    );
    const line = (payCost: boolean, costShopAccountId?: string) =>
      addServiceItem(
        { serviceOrderId: detail.order.id, productId: undefined, description: 'Board repair', quantity: 1, unitCost: 78_240, sellingPrice: 0, type: 'TAX', payCost, costShopAccountId },
        actor,
        ctx.db,
      );
    const startCash = cash();
    const { order, items } = line(true, shopAccount);
    expect(bank()).toBe(-78_240);
    // A cost line charges the customer nothing; the 90,000 estimate is still what they pay.
    expect([order.partsCost, order.finalCost, order.balance]).toEqual([78_240, 0, 0]);

    const { order: after } = removeServiceItem(items[0].id, actor, ctx.db);
    expect(bank()).toBe(0);
    expect(after.partsCost).toBe(0);

    line(true); // from cash
    expect(cash()).toBe(startCash - 78_240);
    line(false); // recorded, not paid
    expect(cash()).toBe(startCash - 78_240);
  });

  it('gives the deposit back when the job is cancelled', () => {
    const detail = createServiceOrder(
      {
        customerId: undefined, customerName: 'Walk-in', customerPhone: undefined, deviceBrand: 'Apple', deviceModel: 'iPhone 12',
        imei: undefined, serialNumber: undefined, problemDescription: 'Board', initialCondition: undefined,
        estimatedCost: 90_000, expectedDate: undefined, notes: undefined,
        depositAmount: 90_000, depositMethod: 'BANK_TRANSFER', depositShopAccountId: shopAccount,
      },
      actor,
      ctx.db,
    );
    const cancel = (paymentMethod?: 'CASH' | 'BANK_TRANSFER') =>
      changeServiceStatus(
        { serviceOrderId: detail.order.id, status: 'CANCELLED', note: undefined, paymentMethod, shopAccountId: paymentMethod ? shopAccount : undefined, referenceNumber: undefined },
        actor,
        ctx.db,
      );
    expect(() => cancel()).toThrow(/give back/);
    expect(bank()).toBe(90_000);
    const { order } = cancel('BANK_TRANSFER');
    expect([bank(), order.amountPaid, order.status]).toEqual([0, 0, 'CANCELLED']);
  });

  it('keeps part of the deposit as a cancellation charge', () => {
    const detail = createServiceOrder(
      {
        customerId: undefined, customerName: 'Walk-in', customerPhone: undefined, deviceBrand: 'Apple', deviceModel: 'iPhone 12',
        imei: undefined, serialNumber: undefined, problemDescription: 'Board', initialCondition: undefined,
        estimatedCost: 90_000, expectedDate: undefined, notes: undefined,
        depositAmount: 90_000, depositMethod: 'CASH', depositShopAccountId: undefined,
      },
      actor,
      ctx.db,
    );
    const cancel = (keepAmount: number) =>
      changeServiceStatus(
        { serviceOrderId: detail.order.id, status: 'CANCELLED', note: undefined, keepAmount, paymentMethod: 'CASH', referenceNumber: undefined },
        actor,
        ctx.db,
      );
    expect(() => cancel(90_001)).toThrow(/Keep that or less/);
    const startCash = cash();
    const { order, items } = cancel(5_000);
    expect(cash()).toBe(startCash - 85_000);
    expect([order.amountPaid, order.finalCost, order.balance, items[0].description]).toEqual([5_000, 5_000, 0, 'Cancellation charge']);
    const summary = serviceSummary({ from: '2000-01-01', to: '2999-12-31' }, ctx.db);
    expect([summary.revenue, summary.delivered, summary.outstanding]).toEqual([5_000, 0, 0]);
    const [row] = serviceReport({ from: '2000-01-01', to: '2999-12-31' }, ctx.db);
    expect([row.grossProfit, row.balance]).toEqual([5_000, 0]);
  });

  it('tracks a regular bill as overdue, due soon or paid for the month', () => {
    const bill = saveRecurringBill({ name: 'Shop rent', categoryId: rent, amount: 300_000, dueDay: 31, isActive: true }, actor, ctx.db);
    // A short month falls due on its last day.
    expect(listRecurringBills('2027-02-26', ctx.db)[0]).toMatchObject({ dueDate: '2027-02-28', state: 'DUE_SOON', daysUntilDue: 2 });
    expect(listRecurringBills('2027-03-01', ctx.db)[0]).toMatchObject({ state: 'UPCOMING' });

    const today = businessDay();
    const due = listRecurringBills(today, ctx.db)[0];
    expect(due.state).not.toBe('PAID');
    const expense = createExpense(
      { categoryId: rent, expenseDay: today, description: 'Rent', amount: 310_000, paymentMethod: 'CASH', referenceNumber: undefined, notes: undefined, recurringBillId: bill.id },
      actor,
      ctx.db,
    );
    expect(cash()).toBe(1_000_000 - 310_000);
    expect(listRecurringBills(today, ctx.db)[0]).toMatchObject({ state: 'PAID', lastPaidDay: today });
    // Deleting the payment makes the bill due again.
    deleteExpense(expense.id, 'Wrong amount', actor, ctx.db);
    expect(listRecurringBills(today, ctx.db)[0].state).not.toBe('PAID');
  });

  it('applies a stock count to counted products only, without moving money', () => {
    const a = product(5);
    const b = product(3);
    const c = product(2);
    expect(stockCountSheet(undefined, ctx.db).map((p) => p.id).sort()).toEqual([a.id, b.id, c.id].sort());
    const startCash = cash();
    const result = applyStockCount(
      { reason: 'Month end', lines: [{ productId: a.id, counted: 4 }, { productId: b.id, counted: 3 }] },
      actor,
      ctx.db,
    );
    expect(result.changed).toBe(1);
    const stock = (id: string) => stockCountSheet(undefined, ctx.db).find((p) => p.id === id)?.stockQuantity;
    expect([stock(a.id), stock(b.id), stock(c.id), cash()]).toEqual([4, 3, 2, startCash]);
  });

  it('lists open repair balances in "who owes us" until the job is cancelled', () => {
    const detail = createServiceOrder(
      {
        customerId: undefined, customerName: 'Walk-in', customerPhone: '0912', deviceBrand: 'Apple', deviceModel: 'iPhone 12',
        imei: undefined, serialNumber: undefined, problemDescription: 'Screen', initialCondition: undefined,
        estimatedCost: 30_000, expectedDate: undefined, notes: undefined,
        depositAmount: 10_000, depositMethod: 'CASH', depositShopAccountId: undefined,
      },
      actor,
      ctx.db,
    );
    addServiceItem(
      { serviceOrderId: detail.order.id, productId: undefined, description: 'Screen', quantity: 1, unitCost: 0, sellingPrice: 30_000, type: 'LABOR' },
      actor,
      ctx.db,
    );
    expect(listDues(ctx.db)).toMatchObject([{ kind: 'SERVICE', customerPhone: '0912', total: 30_000, paid: 10_000, balance: 20_000 }]);
    changeServiceStatus(
      { serviceOrderId: detail.order.id, status: 'CANCELLED', note: undefined, keepAmount: 10_000, paymentMethod: undefined, referenceNumber: undefined },
      actor,
      ctx.db,
    );
    expect(listDues(ctx.db)).toEqual([]);
  });

  it('gives back the difference when the repair comes in under what was paid', () => {
    // Estimate and full deposit 90,000 in cash; the real job is a 78,240 part (paid by bank) and a 6,000 fee.
    const detail = createServiceOrder(
      {
        customerId: undefined, customerName: 'Walk-in', customerPhone: undefined, deviceBrand: 'Apple', deviceModel: 'iPhone 12',
        imei: undefined, serialNumber: undefined, problemDescription: 'Board', initialCondition: undefined,
        estimatedCost: 90_000, expectedDate: undefined, notes: undefined,
        depositAmount: 90_000, depositMethod: 'CASH', depositShopAccountId: undefined,
      },
      actor,
      ctx.db,
    );
    const id = detail.order.id;
    const add = (type: 'PART' | 'LABOR', amount: number, payCost: boolean) =>
      addServiceItem(
        { serviceOrderId: id, productId: undefined, description: type, quantity: 1, unitCost: type === 'LABOR' ? 0 : amount, sellingPrice: amount, type, payCost, costShopAccountId: payCost ? shopAccount : undefined },
        actor,
        ctx.db,
      );
    add('PART', 78_240, true);
    const { order } = add('LABOR', 6_000, false);
    expect([order.finalCost, order.partsCost, bank()]).toEqual([84_240, 78_240, -78_240]);

    const startCash = cash();
    for (const status of ['REPAIRING', 'COMPLETED'] as const) changeServiceStatus({ serviceOrderId: id, status, note: undefined }, actor, ctx.db);
    const done = changeServiceStatus({ serviceOrderId: id, status: 'DELIVERED', note: undefined, paymentMethod: 'CASH', referenceNumber: undefined }, actor, ctx.db);
    expect(cash()).toBe(startCash - 5_760);
    expect([done.order.amountPaid, done.order.balance]).toEqual([84_240, 0]);
  });
});
