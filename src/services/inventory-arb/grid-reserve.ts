// 같은 거래소 그리드 봇 몫으로 남겨 둘 재고 (#149)
// 그리드 봇이 방금 매수한 코인은 매도 주문이 걸리기 전 잠깐 주문 가능 잔고로 보인다.
// 로밍·되돌림이 그것을 자기 재고로 팔지 않도록, 그리드 봇 1회 주문분은 매도 가능 재고에서 뺀다.
import mainPrisma from '../../config/database';

/**
 * 같은 거래소·코인에서 가동 중인 그리드 봇의 1회 주문 금액 합(KRW). 봇이 여럿이면 합산, 없으면 0.
 * 현재가가 그리드 범위 밖인 봇은 매수 체결이 없으므로 제외한다 (#151).
 * 경계 근처 재진입에 대비해 범위는 위아래로 그리드 한 칸(priceChangePercent)만큼 넓혀 본다.
 */
export async function fetchGridReserveKrw(userId: number, exchange: 'upbit' | 'bithumb', symbol: string, price: number): Promise<number> {
  const bots = await mainPrisma.bot.findMany({
    where: { userId, exchange, ticker: `KRW-${symbol}`, status: 'running', deletedAt: null },
    select: { orderAmount: true, lowerPrice: true, upperPrice: true, priceChangePercent: true },
  });
  return bots
    .filter((b) => {
      const step = 1 + b.priceChangePercent / 100;
      return price >= b.lowerPrice / step && price <= b.upperPrice * step;
    })
    .reduce((sum, b) => sum + b.orderAmount, 0);
}

/** 주문 가능 잔고에서 그리드 봇 몫(reserveKrw ÷ price 수량)을 뺀 매도 가능 수량. */
export function tradeableAfterGridReserve(balance: number, reserveKrw: number, price: number): number {
  if (!(reserveKrw > 0) || !(price > 0)) return balance;
  return Math.max(0, balance - reserveKrw / price);
}
