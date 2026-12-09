-- Amount agreed with the supplier before the products are entered; NULL = the sum of the lines.
ALTER TABLE "PurchaseInvoice" ADD COLUMN "agreedSubtotal" INTEGER;
