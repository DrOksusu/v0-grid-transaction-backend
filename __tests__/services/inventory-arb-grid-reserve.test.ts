// 같은 거래소 그리드 봇 몫으로 남겨 둘 재고 (이슈 #149)
const mockBotFindMany = jest.fn();

jest.mock('../../src/config/database', () => ({
  __esModule: true,
  default: { bot: { findMany: (...a: any[]) => mockBotFindMany(...a) } },
}));

import { fetchGridReserveKrw, tradeableAfterGridReserve } from '../../src/services/inventory-arb/grid-reserve';

describe('tradeableAfterGridReserve', () => {
  it('HYPE 사례: 잔고 0.11826513개에서 그리드 1회분(10,000원 ÷ 92,900원)을 빼면 최소주문 미만만 남는다', () => {
    const left = tradeableAfterGridReserve(0.11826513, 10000, 92900);
    expect(left).toBeCloseTo(0.11826513 - 10000 / 92900, 8);
    expect(left * 92900).toBeLessThan(5000);
  });

  it('그리드 봇이 없으면(예약 0원) 잔고 그대로', () => {
    expect(tradeableAfterGridReserve(100, 0, 1000)).toBe(100);
  });

  it('잔고가 예약분보다 적으면 0 (음수 아님)', () => {
    expect(tradeableAfterGridReserve(5, 10000, 1000)).toBe(0);
  });

  it('가격이 없으면 계산하지 않고 잔고 그대로', () => {
    expect(tradeableAfterGridReserve(100, 10000, 0)).toBe(100);
  });
});

describe('fetchGridReserveKrw', () => {
  beforeEach(() => jest.clearAllMocks());

  it('같은 거래소·코인의 가동 중인 그리드 봇 1회 주문 금액을 합산한다', async () => {
    mockBotFindMany.mockResolvedValue([{ orderAmount: 10000 }, { orderAmount: 5500 }]);
    await expect(fetchGridReserveKrw(2, 'upbit', 'HYPE')).resolves.toBe(15500);
    expect(mockBotFindMany.mock.calls[0][0].where).toEqual({
      userId: 2, exchange: 'upbit', ticker: 'KRW-HYPE', status: 'running', deletedAt: null,
    });
  });

  it('그리드 봇이 없으면 0', async () => {
    mockBotFindMany.mockResolvedValue([]);
    await expect(fetchGridReserveKrw(2, 'bithumb', 'XRP')).resolves.toBe(0);
  });
});
