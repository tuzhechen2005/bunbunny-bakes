-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "couponId" UUID,
ADD COLUMN     "discountCents" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "isGift" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "DrawCampaign" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "startAt" TIMESTAMPTZ(3) NOT NULL,
    "endAt" TIMESTAMPTZ(3) NOT NULL,
    "couponEndAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DrawCampaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DrawPrize" (
    "id" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "thresholdCents" INTEGER NOT NULL DEFAULT 0,
    "amountCents" INTEGER NOT NULL DEFAULT 0,
    "productId" UUID,
    "flavorId" UUID,
    "qty" INTEGER NOT NULL DEFAULT 1,
    "weight" INTEGER NOT NULL,
    "cap" INTEGER,
    "awarded" INTEGER NOT NULL DEFAULT 0,
    "sort" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "DrawPrize_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DrawCode" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "orderId" UUID,
    "usedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DrawCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DrawCoupon" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "drawCodeId" UUID NOT NULL,
    "prizeId" UUID NOT NULL,
    "wechatIdNorm" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "thresholdCents" INTEGER NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "productId" UUID,
    "flavorId" UUID,
    "qty" INTEGER NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'AVAILABLE',
    "voided" BOOLEAN NOT NULL DEFAULT false,
    "redeemedOrderId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DrawCoupon_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DrawOwnerClaim" (
    "wechatIdNorm" TEXT NOT NULL,
    "couponId" UUID NOT NULL,

    CONSTRAINT "DrawOwnerClaim_pkey" PRIMARY KEY ("wechatIdNorm")
);

-- CreateIndex
CREATE UNIQUE INDEX "DrawCode_code_key" ON "DrawCode"("code");

-- CreateIndex
CREATE UNIQUE INDEX "DrawCode_orderId_key" ON "DrawCode"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "DrawCoupon_code_key" ON "DrawCoupon"("code");

-- CreateIndex
CREATE UNIQUE INDEX "DrawCoupon_drawCodeId_key" ON "DrawCoupon"("drawCodeId");

-- CreateIndex
CREATE UNIQUE INDEX "DrawCoupon_redeemedOrderId_key" ON "DrawCoupon"("redeemedOrderId");

-- CreateIndex
CREATE INDEX "DrawCoupon_wechatIdNorm_source_idx" ON "DrawCoupon"("wechatIdNorm", "source");

-- CreateIndex
CREATE UNIQUE INDEX "DrawOwnerClaim_couponId_key" ON "DrawOwnerClaim"("couponId");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "DrawCoupon"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DrawCode" ADD CONSTRAINT "DrawCode_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DrawCoupon" ADD CONSTRAINT "DrawCoupon_drawCodeId_fkey" FOREIGN KEY ("drawCodeId") REFERENCES "DrawCode"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DrawCoupon" ADD CONSTRAINT "DrawCoupon_prizeId_fkey" FOREIGN KEY ("prizeId") REFERENCES "DrawPrize"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DrawCampaign" ADD CHECK (id = 1 AND "startAt" < "endAt" AND "endAt" <= "couponEndAt");
ALTER TABLE "DrawPrize" ADD CHECK (kind IN ('COUPON','GIFT') AND weight BETWEEN 1 AND 1000000 AND awarded >= 0 AND (cap IS NULL OR cap >= awarded) AND qty BETWEEN 1 AND 999 AND "thresholdCents" >= 0 AND "amountCents" >= 0);
ALTER TABLE "DrawCode" ADD CHECK (source IN ('OWNER','ORDER') AND (source = 'ORDER') = ("orderId" IS NOT NULL));
ALTER TABLE "DrawCoupon" ADD CHECK (status IN ('AVAILABLE','REDEEMED','EXPIRED') AND kind IN ('COUPON','GIFT') AND source IN ('OWNER','ORDER') AND "wechatIdNorm" = lower(btrim("wechatIdNorm")) AND length("wechatIdNorm") > 0);
ALTER TABLE "Order" ADD CHECK ("discountCents" >= 0 AND "discountCents" <= "subtotalCents");
ALTER TABLE "OrderItem" ADD CHECK (NOT "isGift" OR ("unitPriceCents" = 0 AND "lineTotalCents" = 0));
DROP INDEX "OrderItem_line_identity";
CREATE UNIQUE INDEX "OrderItem_line_identity" ON "OrderItem" ("orderId", "productId", COALESCE("flavorId"::text, ''), COALESCE("stockLotId"::text, ''), "isGift");
INSERT INTO "DrawCampaign" (id,enabled,"startAt","endAt","couponEndAt") VALUES (1,CURRENT_TIMESTAMP <= '2026-12-07T05:59:59.999Z'::timestamptz, LEAST(CURRENT_TIMESTAMP,'2026-12-07T05:59:59.998Z'::timestamptz),'2026-12-07T05:59:59.999Z','2026-12-14T05:59:59.999Z');
INSERT INTO "DrawPrize" (id,label,kind,"thresholdCents","amountCents",weight,cap,sort)
VALUES (gen_random_uuid(),'满$15减$2','COUPON',1500,200,23,NULL,0),
(gen_random_uuid(),'满$20减$3','COUPON',2000,300,22,NULL,1),
(gen_random_uuid(),'满$25减$4','COUPON',2500,400,18,NULL,2),
(gen_random_uuid(),'满$30减$6','COUPON',3000,600,14,NULL,3),
(gen_random_uuid(),'满$40减$10','COUPON',4000,1000,8,40,4);
INSERT INTO "DrawPrize" (id,label,kind,"productId",qty,"thresholdCents",weight,cap,sort,active)
SELECT gen_random_uuid(),v.label,'GIFT',p.id,v.qty,v.threshold,v.weight,v.cap,v.sort,p.id IS NOT NULL
FROM (VALUES ('送奶酥红豆包×1','奶酥红豆包',1,0,8,40,5),('送焦糖布蕾×1','焦糖布蕾',1,0,6,25,6),('大奖 整只巴斯克','巴斯克',6,2000,1,2,7)) AS v(label,name,qty,threshold,weight,cap,sort)
LEFT JOIN LATERAL (SELECT id FROM "Product" WHERE name=v.name OR (v.name='巴斯克' AND name LIKE '%巴斯克%') ORDER BY "sortOrder",id LIMIT 1) p ON true;
