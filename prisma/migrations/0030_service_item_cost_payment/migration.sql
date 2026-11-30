-- A part or outside service bought for a repair (the line's cost) can be paid
-- from cash in hand or a shop account when the line is added; removing the
-- line puts the money back. costMoneyLinked says whether money actually moved.
ALTER TABLE "ServiceItem" ADD COLUMN "costShopAccountId" TEXT REFERENCES "ShopBankAccount" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ServiceItem" ADD COLUMN "costMoneyLinked" BOOLEAN NOT NULL DEFAULT false;
