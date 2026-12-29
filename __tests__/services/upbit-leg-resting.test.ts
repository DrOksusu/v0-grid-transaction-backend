import { UpbitLeg } from '../../src/services/exchange-leg';

// 되돌림 대기 주문 — 일반 지정가 매수와 상태 조회 (#154)
describe('UpbitLeg 대기 주문', () => {
  it('buyLimitResting: IOC 없이 일반 지정가 매수로 발주하고 주문 번호를 반환', async () => {
    const upbit = { placeLimitOrder: jest.fn().mockResolvedValue({ uuid: 'u1', state: 'wait' }) };
    const id = await new UpbitLeg(upbit as any).buyLimitResting('VVV', 4, 50700);
    expect(upbit.placeLimitOrder).toHaveBeenCalledWith('KRW-VVV', 'bid', { price: '50700', volume: '4' });
    expect(id).toBe('u1');
  });

  it('buyLimitResting: 소수 가격이 지수 표기로 나가지 않는다', async () => {
    const upbit = { placeLimitOrder: jest.fn().mockResolvedValue({ uuid: 'u2' }) };
    await new UpbitLeg(upbit as any).buyLimitResting('X', 20000000000, 0.0000005);
    expect(upbit.placeLimitOrder.mock.calls[0][2].price).toBe('0.0000005');
  });

  it('getOrderState: wait는 열림, done·cancel은 닫힘으로 체결량과 함께 반환', async () => {
    const getOrder = jest.fn()
      .mockResolvedValueOnce({ state: 'wait', executed_volume: '1', executed_funds: '50700', paid_fee: '25.35' })
      .mockResolvedValueOnce({ state: 'done', executed_volume: '4', executed_funds: '202800', paid_fee: '101.4' })
      .mockResolvedValueOnce({ state: 'cancel', executed_volume: '0', paid_fee: '0' });
    const leg = new UpbitLeg({ getOrder } as any);
    expect(await leg.getOrderState('u')).toEqual({ open: true, filledQty: 1, grossKrw: 50700, feeKrw: 25.35 });
    expect(await leg.getOrderState('u')).toEqual({ open: false, filledQty: 4, grossKrw: 202800, feeKrw: 101.4 });
    expect(await leg.getOrderState('u')).toEqual({ open: false, filledQty: 0, grossKrw: 0, feeKrw: 0 });
  });

  it('getOrderState: 응답에 상태가 없으면 추정하지 않고 던진다', async () => {
    const leg = new UpbitLeg({ getOrder: jest.fn().mockResolvedValue(undefined) } as any);
    await expect(leg.getOrderState('u')).rejects.toThrow();
  });
});
