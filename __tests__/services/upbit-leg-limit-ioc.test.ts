import { UpbitLeg } from '../../src/services/exchange-leg';
import { buildKrwProtect } from '../../src/services/inventory-arb.service';

// 업비트 지정가 IOC(가격 보호) — best IOC가 1호가만 체결하는 문제 대체 (#137)
function mockUpbit(placeResp: any, orderResps: any[]) {
  const getOrder = jest.fn();
  for (const r of orderResps) getOrder.mockResolvedValueOnce(r);
  return {
    placeLimitOrder: jest.fn().mockResolvedValue(placeResp),
    placeBestIoc: jest.fn(),
    getOrder,
  };
}

describe('UpbitLeg 지정가 IOC', () => {
  it('sellLimitIoc: limit+ioc로 발주하고 최종 주문 조회의 체결량을 반환 (여러 호가 체결)', async () => {
    const upbit = mockUpbit(
      { uuid: 'u1', state: 'wait', executed_volume: '0' },
      [{ uuid: 'u1', state: 'done', executed_volume: '26.35', executed_funds: '101000', paid_fee: '50.5' }],
    );
    const leg = new UpbitLeg(upbit as any);
    const r = await leg.sellLimitIoc('EGLD', 26.35, 3832);

    expect(upbit.placeLimitOrder).toHaveBeenCalledWith('KRW-EGLD', 'ask', { price: '3832', volume: '26.35', ioc: true });
    expect(upbit.placeBestIoc).not.toHaveBeenCalled();
    expect(r).toEqual({ filledQty: 26.35, grossKrw: 101000, feeKrw: 50.5 });
  });

  it('sellLimitIoc: 부분 체결(state=cancel)도 체결량만큼 반환', async () => {
    const upbit = mockUpbit(
      { uuid: 'u1', state: 'wait', executed_volume: '0' },
      [{ uuid: 'u1', state: 'cancel', executed_volume: '12.5', executed_funds: '47900', paid_fee: '23.95' }],
    );
    const r = await new UpbitLeg(upbit as any).sellLimitIoc('EGLD', 26.35, 3832);
    expect(r).toEqual({ filledQty: 12.5, grossKrw: 47900, feeKrw: 23.95 });
  });

  it('sellLimitIoc: 체결 0(state=cancel) → null', async () => {
    const upbit = mockUpbit(
      { uuid: 'u1', state: 'wait', executed_volume: '0' },
      [{ uuid: 'u1', state: 'cancel', executed_volume: '0' }],
    );
    expect(await new UpbitLeg(upbit as any).sellLimitIoc('EGLD', 26.35, 3832)).toBeNull();
  });

  it('sellLimitIoc: 최소주문금액(5000원) 미만이면 발주 없이 null', async () => {
    const upbit = mockUpbit({}, []);
    expect(await new UpbitLeg(upbit as any).sellLimitIoc('EGLD', 1, 3832)).toBeNull();
    expect(upbit.placeLimitOrder).not.toHaveBeenCalled();
  });

  it('sellLimitIoc: 주문이 끝까지 wait이면 체결 불명 → throw (executor가 터미널 처리)', async () => {
    const wait = { uuid: 'u1', state: 'wait', executed_volume: '3' };
    const upbit = mockUpbit(wait, []);
    upbit.getOrder.mockResolvedValue(wait);
    await expect(new UpbitLeg(upbit as any).sellLimitIoc('EGLD', 26.35, 3832)).rejects.toThrow(/체결 상태 미확정/);
  });

  it('buyLimitIoc: bid limit+ioc, 소수 가격은 지수 표기 없이 전달', async () => {
    const upbit = mockUpbit(
      { uuid: 'u2', state: 'wait', executed_volume: '0' },
      [{ uuid: 'u2', state: 'done', executed_volume: '20000000000', executed_funds: '10000', paid_fee: '25' }],
    );
    const r = await new UpbitLeg(upbit as any).buyLimitIoc('XEC', 20000000000, 0.0000005);
    expect(upbit.placeLimitOrder).toHaveBeenCalledWith('KRW-XEC', 'bid', { price: '0.0000005', volume: '20000000000', ioc: true });
    expect(r).toEqual({ filledQty: 20000000000, grossKrw: 10000, feeKrw: 25 });
  });
});

describe('buildKrwProtect', () => {
  // #139: 감지가에 딱 맞추면 한 틱만 밀려도 0체결 → 반대편 가격 + 수수료(10bp) + 최소 순차익(기본 30bp)까지 완화
  it('기본(ON): 지정가를 손익분기+최소 순차익까지 완화하고 업비트 호가 단위에 맞춘다', () => {
    // 매도 하한 3795×1.004=3810.18 → 올림 3811 / 매수 상한 3832÷1.004=3816.73 → 내림 3816
    expect(buildKrwProtect(3795, 3832, undefined, undefined)).toEqual({ buyLimitPrice: 3816, sellLimitPrice: 3811 });
  });

  it('소수 호가 단위(1~10원=0.01원)에도 맞춘다 — TFUEL #1772', () => {
    expect(buildKrwProtect(9.726, 9.83, undefined, undefined)).toEqual({ buyLimitPrice: 9.79, sellLimitPrice: 9.77 });
  });

  it('완화 여지가 없으면 감지가보다 불리해지지 않는다(clamp)', () => {
    expect(buildKrwProtect(3800, 3810, undefined, undefined)).toEqual({ buyLimitPrice: 3800, sellLimitPrice: 3810 });
  });

  it('KRW_ARB_LIMIT_MIN_NET_BPS로 최소 순차익 조정, 잘못된 값은 기본 30bp', () => {
    expect(buildKrwProtect(3795, 3832, undefined, '0')).toEqual({ buyLimitPrice: 3828, sellLimitPrice: 3799 });
    expect(buildKrwProtect(3795, 3832, undefined, 'abc')).toEqual({ buyLimitPrice: 3816, sellLimitPrice: 3811 });
    expect(buildKrwProtect(3795, 3832, undefined, '-5')).toEqual({ buyLimitPrice: 3816, sellLimitPrice: 3811 });
  });

  it("KRW_ARB_UPBIT_LIMIT_IOC='false' → undefined (기존 best IOC 롤백)", () => {
    expect(buildKrwProtect(3795, 3832, 'false')).toBeUndefined();
  });
});
