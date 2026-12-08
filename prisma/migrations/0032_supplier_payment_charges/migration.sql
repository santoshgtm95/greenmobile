-- Bank charges on a supplier payment made from a shop account. Minor units,
-- taken from that account on top of the amount; they do not reduce what is owed.
ALTER TABLE "SupplierPayment" ADD COLUMN "bankCharges" INTEGER NOT NULL DEFAULT 0;
