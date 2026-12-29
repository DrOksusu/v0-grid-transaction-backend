-- 재고 되돌림: 업비트 매수 미체결분을 본전가 지정가로 걸어 두는 대기 주문 추적 (#154)
ALTER TABLE `arb_reclaim_trades`
  ADD COLUMN `pendingBuyUuid` VARCHAR(191) NULL,
  ADD COLUMN `pendingBuyPrice` DOUBLE NULL,
  ADD COLUMN `sellGrossKrw` DOUBLE NULL,
  ADD COLUMN `sellFeeKrw` DOUBLE NULL,
  ADD COLUMN `baseBuyFilled` DOUBLE NULL,
  ADD COLUMN `baseBuyGrossKrw` DOUBLE NULL,
  ADD COLUMN `baseBuyFeeKrw` DOUBLE NULL;

CREATE INDEX `arb_reclaim_trades_pendingBuyUuid_idx` ON `arb_reclaim_trades`(`pendingBuyUuid`);
