-- Regular bills (rent, salary, electricity): set up once with a usual amount and the
-- day of the month they fall due. Paying one records an ordinary expense linked back
-- to the bill, so "paid this month" is simply a live expense in this month.
CREATE TABLE "RecurringBill" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "dueDay" INTEGER NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TEXT NOT NULL,
    "updatedAt" TEXT NOT NULL,
    CONSTRAINT "RecurringBill_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "ExpenseCategory" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
ALTER TABLE "Expense" ADD COLUMN "recurringBillId" TEXT REFERENCES "RecurringBill" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "Expense_recurringBillId_idx" ON "Expense"("recurringBillId");
