// 되돌림 대기 주문 체결 확인 (이슈 #154)
const mockTradeFindMany = jest.fn();
const mockTradeUpdate = jest.fn(async (..._a: any[]) => ({}));
const mockGetOrderState = jest.fn();

jest.mock('../../src/config/env', () => ({ config: { adminEmail: 'admin@test' } }));
jest.mock('../../src/config/database', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn(async () => ({ id: 2 })) },
    credential: { findFirst: jest.fn(async () => ({ apiKey: 'k', secretKey: 's', updatedAt: new Date(0) })) },
    // 되돌림이 꺼져 있어도 대기 주문 확인은 돌아야 한다
    arbReclaimConfig: { upsert: jest.fn(async () => ({ enabled: false, killSwitch: false })) },
    arbReclaimTrade: {
      findMany: (...a: any[]) => mockTradeFindMany(...a),
      update: (...a: any[]) => mockTradeUpdate(...a),
    },
  },
}));
jest.mock('../../src/utils/encryption', () => ({ decrypt: (v: string) => v }));
jest.mock('../../src/services/upbit.service', () => ({ UpbitService: class {} }));
jest.mock('../../src/services/exchange/bithumb-client', () => ({ BithumbClient: class {} }));
jest.mock('../../src/services/exchange-leg', () => ({
  UpbitLeg: class { getOrderState(...a: any[]) { return mockGetOrderState(...a); } },
  BithumbLeg: class {},
}));
jest.mock('../../src/services/inventory-arb.service', () => ({ inventoryArbService: { getKrwHoldings: jest.fn() } }));

import { reclaimService } from '../../src/services/reclaim/reclaim.service';

// VVV 4개를 50,750원에 팔고 50,700원 대기 주문이 걸린 기록
const pendingRow = {
  id: 1319, symbol: 'VVV', sellFilled: 4, buyFilled: 0,
  sellGrossKrw: 203000, sellFeeKrw: 81, baseBuyFilled: 0, baseBuyGrossKrw: 0, baseBuyFeeKrw: 0,
  pendingBuyUuid: 'u1', pendingBuyPrice: 50700,
};

describe('reclaimService 대기 주문 체결 확인', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTradeFindMany.mockImplementation(async (q: any) => (q.where.pendingBuyUuid ? [pendingRow] : []));
  });

  it('전량 체결되면 기록을 체결로 바꾸고 순손익을 채운다 (되돌림이 꺼져 있어도)', async () => {
    mockGetOrderState.mockResolvedValue({ open: false, filledQty: 4, grossKrw: 202800, feeKrw: 101.4 });
    await reclaimService.scanOnce();
    expect(mockGetOrderState).toHaveBeenCalledWith('u1');
    const { where, data } = mockTradeUpdate.mock.calls[0][0];
    expect(where).toEqual({ id: 1319 });
    expect(data).toMatchObject({ status: 'filled', buyFilled: 4, netKrw: 18, feeKrw: 182, grossKrw: 200, pendingBuyUuid: null });
    expect(data.note).toContain('대기 주문 체결');
  });

  it('아직 체결이 없으면 기록을 건드리지 않는다', async () => {
    mockGetOrderState.mockResolvedValue({ open: true, filledQty: 0, grossKrw: 0, feeKrw: 0 });
    await reclaimService.scanOnce();
    expect(mockTradeUpdate).not.toHaveBeenCalled();
  });

  it('일부만 체결되면 수량·손익만 갱신하고 계속 기다린다', async () => {
    mockGetOrderState.mockResolvedValue({ open: true, filledQty: 1, grossKrw: 50700, feeKrw: 25.35 });
    await reclaimService.scanOnce();
    const { data } = mockTradeUpdate.mock.calls[0][0];
    expect(data).toMatchObject({ status: 'partial', buyFilled: 1 });
    expect(data.pendingBuyUuid).toBeUndefined();
    expect(data.note).toContain('업비트 대기 주문 50700원');
  });

  it('IOC로 먼저 산 수량에 대기 주문 체결분을 더한다', async () => {
    mockTradeFindMany.mockImplementation(async (q: any) => (q.where.pendingBuyUuid
      ? [{ ...pendingRow, buyFilled: 3, baseBuyFilled: 3, baseBuyGrossKrw: 152100, baseBuyFeeKrw: 76, pendingBuyPrice: 50710 }] : []));
    mockGetOrderState.mockResolvedValue({ open: false, filledQty: 1, grossKrw: 50710, feeKrw: 25.36 });
    await reclaimService.scanOnce();
    const { data } = mockTradeUpdate.mock.calls[0][0];
    expect(data).toMatchObject({ status: 'filled', buyFilled: 4, pendingBuyUuid: null });
    expect(data.netKrw).toBe(Math.round(203000 - 152100 - 50710 - 81 - 76 - 25.36));
  });

  it('업비트에서 취소된 주문은 그때까지 체결분으로 마감한다', async () => {
    mockGetOrderState.mockResolvedValue({ open: false, filledQty: 0, grossKrw: 0, feeKrw: 0 });
    await reclaimService.scanOnce();
    const { data } = mockTradeUpdate.mock.calls[0][0];
    expect(data).toMatchObject({ status: 'partial', buyFilled: 0, netKrw: 0, pendingBuyUuid: null });
    expect(data.note).toContain('대기 주문 취소');
    expect(data.note).toContain('미매수 현금 202919원');
  });

  it('조회가 실패하면 그 주문은 다음 주기로 미루고 throw하지 않는다', async () => {
    mockGetOrderState.mockRejectedValue(new Error('timeout'));
    await expect(reclaimService.scanOnce()).resolves.toBeUndefined();
    expect(mockTradeUpdate).not.toHaveBeenCalled();
  });
});
