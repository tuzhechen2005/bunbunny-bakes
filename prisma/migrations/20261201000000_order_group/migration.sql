ALTER TABLE "Order" ADD COLUMN "groupId" UUID;
CREATE INDEX "Order_groupId_idx" ON "Order"("groupId");
