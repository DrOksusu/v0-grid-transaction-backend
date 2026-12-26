// 재고 되돌림 scanOnce — 로밍과 같은 코인 동시 주문 방지 (이슈 #123)
const mockGetKrwHoldings = jest.fn();
const mockExecuteReclaim = jest.fn();
const mockTradeCreate = jest.fn(async (..._a: any[]) => ({}));
// 빗썸에서 가동 중인 그리드 봇 (#149) — 기본은 없음
const mockBotFindMany = jest.fn(async (..._a: any[]): Promise<any[]> => []);

jest.mock('../../src/config/env', () => ({ config: { adminEmail: 'admin@test' } }));
jest.mock('../../src/config/database', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn(async () => ({ id: 2 })) },
    credential: { findFirst: jest.fn(async () => ({ apiKey: 'k', secretKey: 's', updatedAt: new Date(0) })) },
    arbReclaimConfig: {
      upsert: jest.fn(async () => ({
        enabled: true, killSwitch: false, minNetPct: 0.5, maxOrderKrw: 200000,
        dailyMaxCount: 50, dailyMaxKrw: 5000000, imbalanceCapKrw: 300000,
        withdrawFeePctThreshold: 0.3, excludeMajors: true,
      })),
    },
    arbReclaimTrade: { findMany: jest.fn(async () => []), create: (...a: any[]) => mockTradeCreate(...a) },
    inventoryArbBot: { findMany: jest.fn(async () => []) },
    inventoryArbTrade: { findMany: jest.fn(async () => []) },
    bot: { findMany: (...a: any[]) => mockBotFindMany(...a) },
  },
}));
jest.mock('../../src/utils/encryption', () => ({ decrypt: (v: string) => v }));
jest.mock('../../src/services/upbit.service', () => ({ UpbitService: class {} }));
jest.mock('../../src/services/exchange/bithumb-client', () => ({ BithumbClient: class {} }));
jest.mock('../../src/services/exchange-leg', () => ({ UpbitLeg: class {}, BithumbLeg: class {} }));
jest.mock('../../src/services/inventory-arb.service', () => ({
  inventoryArbService: { getKrwHoldings: (...a: any[]) => mockGetKrwHoldings(...a) },
}));
jest.mock('../../src/services/inventory-arb/orderbook-depth', () => ({
  fetchUpbitDepthBatch: jest.fn(async (syms: string[]) => new Map(syms.map((s) => [s, { ask: 10, askQty: 100000 }]))),
  fetchOrderbookDepth: jest.fn(async (ex: string) => (ex === 'upbit' ? mockUpbitFresh() : { bid: 10.2, bidQty: 100000 })),
}));
// 발주 직전 재조회되는 업비트 호가 (#145)
const mockUpbitFresh = jest.fn((): any => ({ ask: 10, askQty: 100000 }));
// 대상 선별은 두 코인 고정 (선별 로직은 reclaim-target.test.ts가 검증)
jest.mock('../../src/services/reclaim/target-selector', () => ({ selectReclaimTargets: () => ['T', 'WAXP'] }));
jest.mock('../../src/services/reclaim/executor', () => ({ executeReclaim: (...a: any[]) => mockExecuteReclaim(...a) }));

import { reclaimService } from '../../src/services/reclaim/reclaim.service';
import { tryLockSymbol, unlockSymbol, isSymbolLocked } from '../../src/services/inventory-arb/symbol-lock';

const filled = { status: 'filled', sellFilled: 1, buyFilled: 1, sellGrossKrw: 10, buyGrossKrw: 9, feeKrw: 0, netKrw: 1, note: '' };

describe('reclaimService.scanOnce 코인 잠금', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // 캐시(오래된) 잔고: 빗썸 T·WAXP 모두 보유
    const stale = { upbit: { KRW: 1_000_000 }, bithumb: { T: 1000, WAXP: 1000 } };
    mockGetKrwHoldings.mockImplementation(async (_u: number, opts?: { fresh?: boolean }) => (opts?.fresh ? freshHoldings : stale));
    mockExecuteReclaim.mockResolvedValue(filled);
    mockUpbitFresh.mockReturnValue({ ask: 10, askQty: 100000 });
    mockBotFindMany.mockResolvedValue([]);
    freshHoldings = { upbit: { KRW: 1_000_000 }, bithumb: { T: 1000, WAXP: 1000 } };
  });
  afterEach(() => { unlockSymbol(2, 'T'); unlockSymbol(2, 'WAXP'); });

  let freshHoldings: { upbit: Record<string, number>; bithumb: Record<string, number> };

  it('로밍이 잠근 코인(T)은 건너뛰고 다른 코인(WAXP)만 되돌린다', async () => {
    expect(tryLockSymbol(2, 'T')).toBe(true); // 로밍 실행 중
    await reclaimService.scanOnce();
    const symbols = mockExecuteReclaim.mock.calls.map((c) => c[0].symbol);
    expect(symbols).toEqual(['WAXP']);
    expect(isSymbolLocked(2, 'T')).toBe(true); // 남의 잠금은 건드리지 않음
  });

  it('수량은 잠금 후 최신 잔고로 계산 — 캐시엔 있어도 실제 재고가 0이면 주문하지 않는다', async () => {
    freshHoldings = { upbit: { KRW: 1_000_000 }, bithumb: { T: 0, WAXP: 1000 } }; // 방금 로밍이 T를 다 팔았음
    await reclaimService.scanOnce();
    const symbols = mockExecuteReclaim.mock.calls.map((c) => c[0].symbol);
    expect(symbols).toEqual(['WAXP']);
    expect(mockGetKrwHoldings).toHaveBeenCalledWith(2, { fresh: true });
  });

  // #145: 묶음 조회 호가는 앞 종목을 처리하는 동안 낡는다 → 발주 직전 재조회 값으로 판단·주문
  it('발주 직전 업비트 호가가 올라 순차익 조건을 못 채우면 주문하지 않는다', async () => {
    mockUpbitFresh.mockReturnValue({ ask: 10.19, askQty: 100000 }); // 묶음 조회 땐 10이었음
    await reclaimService.scanOnce();
    expect(mockExecuteReclaim).not.toHaveBeenCalled();
  });

  // #151: 현재가가 그리드 범위 밖이면 그 봇은 매수 체결이 없으므로 재고를 남기지 않는다
  it('빗썸 현재가가 그리드 범위 밖인 봇은 재고를 남기지 않는다', async () => {
    mockBotFindMany.mockImplementation(async (q: any) =>
      q.where.ticker === 'KRW-T' ? [{ orderAmount: 4080, lowerPrice: 20, upperPrice: 40, priceChangePercent: 1 }] : [],
    );
    await reclaimService.scanOnce();
    const bysymbol = Object.fromEntries(mockExecuteReclaim.mock.calls.map((c) => [c[0].symbol, c[0].qty]));
    expect(bysymbol.T).toBe(1000);
  });

  it('주문가·수량은 재조회한 업비트 호가로 계산한다', async () => {
    mockUpbitFresh.mockReturnValue({ ask: 10.05, askQty: 600 });
    await reclaimService.scanOnce();
    expect(mockExecuteReclaim.mock.calls[0][0]).toMatchObject({ upbitAsk: 10.05, qty: 600 });
    expect(mockTradeCreate.mock.calls[0][0].data.upbitBuyPrice).toBe(10.05);
  });

  it('재조회가 실패(null)하면 주문하지 않는다', async () => {
    mockUpbitFresh.mockReturnValue(null);
    await reclaimService.scanOnce();
    expect(mockExecuteReclaim).not.toHaveBeenCalled();
  });

  // #149: 빗썸 그리드 봇이 방금 산 코인을 되돌림이 팔지 않도록 1회 주문분은 남긴다
  it('빗썸 그리드 봇 1회 주문분을 뺀 재고로 수량을 계산한다', async () => {
    // 재고 1000개, 그리드 1회분 4,080원 ÷ 빗썸 매수호가 10.2 = 400개 → 600개만 되돌림
    mockBotFindMany.mockImplementation(async (q: any) => (q.where.ticker === 'KRW-T' ? [{ orderAmount: 4080, lowerPrice: 5, upperPrice: 20, priceChangePercent: 1 }] : []));
    await reclaimService.scanOnce();
    const bysymbol = Object.fromEntries(mockExecuteReclaim.mock.calls.map((c) => [c[0].symbol, c[0].qty]));
    expect(bysymbol.T).toBeCloseTo(600, 6);
    expect(bysymbol.WAXP).toBe(1000); // 그리드 봇 없는 코인은 그대로
    expect(mockBotFindMany.mock.calls[0][0].where).toMatchObject({ userId: 2, exchange: 'bithumb', status: 'running' });
  });

  it('그리드 1회분을 빼고 남은 재고가 최소 주문 미만이면 주문하지 않는다', async () => {
    mockBotFindMany.mockResolvedValue([{ orderAmount: 10000, lowerPrice: 0.01, upperPrice: 100000, priceChangePercent: 1 }]); // 10,000원 ÷ 10.2 ≈ 980개 → 20개(200원) 남음
    await reclaimService.scanOnce();
    expect(mockExecuteReclaim).not.toHaveBeenCalled();
  });

  it('주문 오류가 나도 잠금을 해제한다', async () => {
    mockExecuteReclaim.mockRejectedValue(new Error('boom'));
    await reclaimService.scanOnce();
    expect(isSymbolLocked(2, 'T')).toBe(false);
    expect(isSymbolLocked(2, 'WAXP')).toBe(false);
  });
});
