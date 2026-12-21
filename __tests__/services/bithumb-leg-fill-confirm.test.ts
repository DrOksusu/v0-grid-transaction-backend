import { BithumbLeg, UpbitLeg, type ExchangeLeg } from '../../src/services/exchange-leg';
import { executeArb } from '../../src/services/inventory-arb/executor';

// executor — 다리가 정리 전용 주문을 지원하면 시장가 대신 그것을 쓴다 (#143)
describe('executeArb 정리 주문 선택', () => {
  const base = { symbol: 'XRP', qty: 10, buyPrice: 1000, sellPrice: 1010, fallbackMode: 'market_flatten' as const };
  const legOf = (o: Partial<Record<keyof ExchangeLeg, any>>) => o as unknown as ExchangeLeg;

  it('net short: sellLeg.flattenBuy가 있으면 기준가×1.05 상한으로 호출 (buyIoc 미사용)', async () => {
    const flattenBuy = jest.fn().mockResolvedValue({ filledQty: 6, grossKrw: 6060, feeKrw: 2 });
    const flattenBuyIoc = jest.fn();
    const sellLeg = legOf({ sellIoc: async () => ({ filledQty: 10, grossKrw: 10100, feeKrw: 4 }), buyIoc: flattenBuyIoc, flattenBuy });
    const buyLeg = legOf({ buyIoc: async () => ({ filledQty: 4, grossKrw: 4000, feeKrw: 3 }) });
    const r = await executeArb({ ...base, buyLeg, sellLeg, flattenBuyRefPrice: 1012 });
    expect(r.kind).toBe('partial_flattened');
    expect(flattenBuy).toHaveBeenCalledWith('XRP', 6, 1012 * 1.05);
    expect(flattenBuyIoc).not.toHaveBeenCalled();
  });

  it('net long: buyLeg.flattenSell이 있으면 매수가×0.95 하한으로 호출 (sellIoc 미사용)', async () => {
    const flattenSell = jest.fn().mockResolvedValue({ filledQty: 6, grossKrw: 5990, feeKrw: 2 });
    const flattenSellIoc = jest.fn();
    const sellLeg = legOf({ sellIoc: async () => ({ filledQty: 4, grossKrw: 4040, feeKrw: 2 }) });
    const buyLeg = legOf({ buyIoc: async () => ({ filledQty: 10, grossKrw: 10000, feeKrw: 5 }), sellIoc: flattenSellIoc, flattenSell });
    const r = await executeArb({ ...base, buyLeg, sellLeg });
    expect(r.kind).toBe('partial_flattened');
    expect(flattenSell).toHaveBeenCalledWith('XRP', 6, 1000 * 0.95);
    expect(flattenSellIoc).not.toHaveBeenCalled();
  });

  it('flattenBuy가 목표 미달이면 여전히 flatten_failed (터미널 유지)', async () => {
    const sellLeg = legOf({
      sellIoc: async () => ({ filledQty: 10, grossKrw: 10100, feeKrw: 4 }),
      flattenBuy: async () => ({ filledQty: 2, grossKrw: 2020, feeKrw: 1 }),
    });
    const buyLeg = legOf({ buyIoc: async () => ({ filledQty: 4, grossKrw: 4000, feeKrw: 3 }) });
    const r = await executeArb({ ...base, buyLeg, sellLeg });
    expect(r.kind).toBe('flatten_failed');
  });
});

// 빗썸 체결 확인 — 조회가 늦게 반영된 체결을 미체결(null)로 오판하지 않는다 (#143)
const pending = { orderId: 'o1', status: 'pending', filledQty: 0, avgFillPrice: 0, totalFeeKrw: 0 };
const filled = { orderId: 'o1', status: 'filled', filledQty: 306.66, avgFillPrice: 88.62, totalFeeKrw: 10.87 };

function mockBithumb(orderResps: any[]) {
  const getOrder = jest.fn();
  for (const r of orderResps) getOrder.mockResolvedValueOnce(r);
  getOrder.mockResolvedValue(orderResps[orderResps.length - 1]);
  return {
    placeMarketBuyKrw: jest.fn().mockResolvedValue({ orderId: 'o1' }),
    placeMarketOrder: jest.fn().mockResolvedValue({ orderId: 'o1' }),
    getOrder,
  };
}

// 테스트는 대기 없이(0ms) 조회, 최대 20회
const leg = (client: any) => new BithumbLeg(client, 0);

describe('BithumbLeg 체결 확인', () => {
  it('buyIoc: 7번째 조회에야 done이 보여도 체결량을 반환 (ZRX #1952 — 기존엔 6회 후 null)', async () => {
    const client = mockBithumb([pending, pending, pending, pending, pending, pending, filled]);
    const r = await leg(client).buyIoc('ZRX', 306.66, 88.62);
    expect(r).toEqual({ filledQty: 306.66, grossKrw: 88.62 * 306.66, feeKrw: 10.87 });
  });

  it('sellIoc: 늦게 반영된 체결도 반환', async () => {
    const client = mockBithumb([pending, pending, pending, pending, pending, pending, pending, filled]);
    const r = await leg(client).sellIoc('ZRX', 306.66, 88.62);
    expect(r?.filledQty).toBe(306.66);
  });

  it('buyIoc: 취소 상태여도 체결량이 있으면 그만큼 반환 (KRW 잔액 남기고 종료)', async () => {
    const client = mockBithumb([{ ...filled, status: 'cancelled', filledQty: 100 }]);
    const r = await leg(client).buyIoc('ZRX', 306.66, 88.62);
    expect(r?.filledQty).toBe(100);
  });

  it('buyIoc: 취소 + 체결량 0이면 null', async () => {
    const client = mockBithumb([{ ...pending, status: 'cancelled' }]);
    expect(await leg(client).buyIoc('ZRX', 306.66, 88.62)).toBeNull();
  });

  it('buyIoc: 끝까지 확정되지 않으면 null이 아니라 예외 (추정 금지)', async () => {
    const client = mockBithumb([pending]);
    await expect(leg(client).buyIoc('ZRX', 306.66, 88.62)).rejects.toThrow('체결 상태 미확정');
    expect(client.getOrder).toHaveBeenCalledTimes(20);
  });

  it('sellIoc: 끝까지 확정되지 않으면 예외', async () => {
    const client = mockBithumb([pending]);
    await expect(leg(client).sellIoc('ZRX', 306.66, 88.62)).rejects.toThrow('체결 상태 미확정');
  });
});

// 업비트 정리 주문 — best IOC는 1호가만 체결하므로 지정가 IOC로 여러 호가를 체결한다 (#143)
function mockUpbit(order: any) {
  return {
    placeLimitOrder: jest.fn().mockResolvedValue({ uuid: 'u1', state: 'wait' }),
    placeBestIoc: jest.fn(),
    getOrder: jest.fn().mockResolvedValue(order),
  };
}

describe('UpbitLeg 정리 주문', () => {
  it('flattenBuy: 상한가를 호가 단위로 올림한 지정가 IOC 매수', async () => {
    const upbit = mockUpbit({ state: 'done', executed_volume: '306.66', executed_funds: '27500', paid_fee: '13.75' });
    // 89.6 × 1.05 = 94.08 → 100원 미만은 0.1원 단위 → 94.1
    const r = await new UpbitLeg(upbit as any).flattenBuy('ZRX', 306.66, 94.08);
    expect(upbit.placeLimitOrder).toHaveBeenCalledWith('KRW-ZRX', 'bid', { price: '94.1', volume: '306.66', ioc: true });
    expect(upbit.placeBestIoc).not.toHaveBeenCalled();
    expect(r).toEqual({ filledQty: 306.66, grossKrw: 27500, feeKrw: 13.75 });
  });

  it('flattenSell: 하한가를 호가 단위로 내림한 지정가 IOC 매도', async () => {
    const upbit = mockUpbit({ state: 'done', executed_volume: '10', executed_funds: '36000', paid_fee: '18' });
    // 3,612.4 → 1,000원 이상은 1원 단위 → 3612
    await new UpbitLeg(upbit as any).flattenSell('EGLD', 10, 3612.4);
    expect(upbit.placeLimitOrder).toHaveBeenCalledWith('KRW-EGLD', 'ask', { price: '3612', volume: '10', ioc: true });
  });
});
