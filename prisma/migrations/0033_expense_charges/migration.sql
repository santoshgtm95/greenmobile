-- Bank charges on an expense paid from a shop account. Minor units, taken from
-- that account on top of the amount; counted as bank charges, not in the expense.
ALTER TABLE "Expense" ADD COLUMN "bankCharges" INTEGER NOT NULL DEFAULT 0;
