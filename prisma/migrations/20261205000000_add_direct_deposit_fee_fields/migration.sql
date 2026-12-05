-- AlterTable
ALTER TABLE "direct_deposits" ADD COLUMN "feeKobo" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "direct_deposits" ADD COLUMN "netToSpace" INTEGER;
