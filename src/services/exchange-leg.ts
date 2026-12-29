/**
 * 거래소 중립 주문 추상 인터페이스 (ExchangeLeg)
 *
 * maker-taker-live-executor 가 거래소 구현에 의존하지 않도록 하는 어댑터 레이어.
 * UpbitLeg / BithumbLeg 가 각 거래소의 응답 형식을 공통 구조로 변환.
 */

import { toUpbitTick, type UpbitService } from './upbit.service';
import type { BithumbClient } from './exchange/bithumb-client';
import type { CoinoneClient } from './exchange/coinone-client';

/** 거래소별 주문 수행 어댑터 */
export interface ExchangeLeg {
  /**
   * IOC 매도. 즉시 처리. null = 체결 없음.
   * @param priceHint 지정가 매도 지원 거래소(코인원)에서 사용할 ASK 가격(KRW). 미지정 시 마켓 매도.
   */
  sellIoc(
    symbol: string,
    quantity: number,
    priceHint?: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null>;

  /**
   * IOC 시장가 매수. 즉시 처리. null = 체결 없음.
   * @param priceHint 예상 단가(KRW) — 예산 계산 기준
   * @param maxKrwBudget 지불 KRW 상한. 지정하면 priceHint 기반 추정액과 min 취함.
   *   매도 순수익(grossKrw - feeKrw)을 fee-adjusted 값으로 전달하면 gross P&L ≥ 0 보장.
   */
  buyIoc(
    symbol: string,
    quantity: number,
    priceHint: number,
    maxKrwBudget?: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null>;

  /**
   * 지정가 IOC 매수 (가격 보호). limitPrice보다 비싸게 체결되지 않고,
   * 즉시 체결 가능한 만큼만 채운 뒤 잔량은 자동 취소된다. null = 체결 없음.
   * USDT권 leg(Gate/MEXC/Binance)와 업비트가 구현 — 미구현 거래소(빗썸 등)는 executor가 시장가로 폴백.
   */
  buyLimitIoc?(
    symbol: string,
    quantity: number,
    limitPrice: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null>;

  /**
   * 지정가 IOC 매도 (가격 보호). limitPrice보다 싸게 체결되지 않음. null = 체결 없음.
   */
  sellLimitIoc?(
    symbol: string,
    quantity: number,
    limitPrice: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null>;

  /**
   * 정리(flatten) 전용 매수 — priceCap 이하 호가를 여러 단계 한 번에 체결 (#143).
   * 시장가(buyIoc)가 1호가만 체결하는 거래소(업비트 best IOC)만 구현. 미구현이면 executor가 buyIoc 사용.
   */
  flattenBuy?(
    symbol: string,
    quantity: number,
    priceCap: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null>;

  /** 정리(flatten) 전용 매도 — priceFloor 이상 호가를 여러 단계 한 번에 체결 (#143) */
  flattenSell?(
    symbol: string,
    quantity: number,
    priceFloor: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null>;

  /**
   * 일반 지정가 매수 — 체결될 때까지 호가에 남는다. 주문 ID 반환 (#154 되돌림 대기 주문).
   * buyGtc와 달리 가격을 정수로 내리지 않는다(1원 미만 호가 코인).
   */
  buyLimitResting?(symbol: string, quantity: number, price: number): Promise<string | null>;

  /** 주문 상태 조회 — open=false면 체결 완료 또는 취소로 닫힌 주문. 확정할 수 없으면 던진다 (#154) */
  getOrderState?(orderId: string): Promise<{ open: boolean; filledQty: number; grossKrw: number; feeKrw: number }>;

  /**
   * GTC 지정가 매수. 미체결 시 주문 유지. 주문 ID 반환. null = 주문 실패.
   * @param price 단가(KRW)
   */
  buyGtc(symbol: string, quantity: number, price: number): Promise<string | null>;

  /** 지정가 maker BID 주문. null = 주문 실패 */
  placeMakerBid(symbol: string, price: number, quantity: number): Promise<string | null>;

  /** 주문 현황 조회 (polling용). symbol: 코인원은 재시작 후 Map 복구용 */
  pollOrder(orderId: string, symbol?: string): Promise<{
    filled: boolean;
    filledQty: number;
    grossKrw: number;
    feeKrw: number;
  }>;

  /** 지정가 ASK(매도) 주문. TAKER_PENDING 단계에서 사용. null = 주문 실패 */
  placeMakerAsk(symbol: string, price: number, quantity: number): Promise<string | null>;

  /** 주문 취소. symbol: 코인원은 재시작 후 Map 복구용 */
  cancelOrder(orderId: string, symbol?: string): Promise<void>;
}

/** Upbit 응답에서 KRW 금액 추출 (executed_funds 우선, trades fallback) */
function extractKrw(resp: any): number {
  if (resp?.executed_funds) return parseFloat(resp.executed_funds);
  if (Array.isArray(resp?.trades)) {
    return resp.trades.reduce((s: number, t: any) => s + parseFloat(t.funds || '0'), 0);
  }
  return 0;
}

/** 업비트 구현체 */
export class UpbitLeg implements ExchangeLeg {
  constructor(private readonly upbit: UpbitService) {}

  async sellIoc(
    symbol: string,
    quantity: number,
    _priceHint?: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null> {
    // 업비트 최소 주문금액 5000 KRW 체크 — 미달 시 즉시 skip (호가 얇을 때 에러 방지)
    const UPBIT_MIN_ORDER_KRW = 5000;
    if (_priceHint && quantity * _priceHint < UPBIT_MIN_ORDER_KRW) {
      return null;
    }
    const resp = await this.upbit.placeBestIoc(`KRW-${symbol}`, 'ask', {
      volume: String(quantity),
    });
    let filledQty = parseFloat(resp.executed_volume || '0');
    let effectiveResp: any = resp;

    // Leg-2 IOC false positive 방어 (PR D 사례)
    if (filledQty === 0 && resp.uuid) {
      await new Promise((r) => setTimeout(r, 1500));
      const recheck = await this.upbit.getOrder(resp.uuid);
      const recheckQty = parseFloat(recheck?.executed_volume || '0');
      if (recheckQty > 0) {
        filledQty = recheckQty;
        effectiveResp = recheck;
      }
    }

    if (filledQty === 0) return null;
    return {
      filledQty,
      grossKrw: extractKrw(effectiveResp),
      feeKrw: parseFloat(effectiveResp?.paid_fee || '0'),
    };
  }

  async buyIoc(
    symbol: string,
    quantity: number,
    priceHint: number,
    maxKrwBudget?: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null> {
    // Upbit 시장가 매수는 KRW 금액 기준 (price 파라미터)
    // 팔린 수량만큼 그대로 매수 — 버퍼 없이 quantity × priceHint KRW 전달
    const estimatedKrw = Math.ceil(quantity * priceHint);
    const krwAmount = maxKrwBudget != null ? Math.min(estimatedKrw, maxKrwBudget) : estimatedKrw;
    if (krwAmount < 5000) {
      console.log(`[UpbitLeg.buyIoc] ${symbol} krw=${krwAmount} < 5000 최소주문금액 — skip`);
      return null;
    }
    const resp = await this.upbit.placeBestIoc(`KRW-${symbol}`, 'bid', {
      price: String(krwAmount),
    });
    let filledQty = parseFloat(resp.executed_volume || '0');
    let effectiveResp: any = resp;

    // IOC false positive 방어
    if (filledQty === 0 && resp.uuid) {
      await new Promise((r) => setTimeout(r, 1500));
      const recheck = await this.upbit.getOrder(resp.uuid);
      const recheckQty = parseFloat(recheck?.executed_volume || '0');
      if (recheckQty > 0) {
        filledQty = recheckQty;
        effectiveResp = recheck;
      }
    }

    if (filledQty === 0) return null;
    return {
      filledQty,
      grossKrw: extractKrw(effectiveResp),
      feeKrw: parseFloat(effectiveResp?.paid_fee || '0'),
    };
  }

  /**
   * 지정가 IOC 매수 — limitPrice 이하 호가를 여러 단계 한 번에 체결 (#137).
   * best IOC(buyIoc)는 최우선 1호가만 체결해 depth 사이징 수량에 미달한다.
   */
  async buyLimitIoc(
    symbol: string,
    quantity: number,
    limitPrice: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null> {
    return this.limitIoc('bid', symbol, quantity, limitPrice);
  }

  /** 지정가 IOC 매도 — limitPrice 이상 호가를 여러 단계 한 번에 체결 (#137) */
  async sellLimitIoc(
    symbol: string,
    quantity: number,
    limitPrice: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null> {
    return this.limitIoc('ask', symbol, quantity, limitPrice);
  }

  /** 정리 매수 — best IOC는 1호가만 체결해 정리 수량에 미달하므로 상한가 지정가 IOC로 발주 (#143) */
  async flattenBuy(
    symbol: string,
    quantity: number,
    priceCap: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null> {
    return this.limitIoc('bid', symbol, quantity, toUpbitTick(priceCap, 'ceil'));
  }

  /** 정리 매도 — 하한가 지정가 IOC (#143) */
  async flattenSell(
    symbol: string,
    quantity: number,
    priceFloor: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null> {
    return this.limitIoc('ask', symbol, quantity, toUpbitTick(priceFloor, 'floor'));
  }

  private async limitIoc(
    side: 'bid' | 'ask',
    symbol: string,
    quantity: number,
    limitPrice: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null> {
    if (quantity * limitPrice < 5000) return null; // 업비트 최소 주문금액
    const resp = await this.upbit.placeLimitOrder(`KRW-${symbol}`, side, {
      // 소수 가격(예: 0.0000005)이 지수 표기로 나가지 않게 고정 소수 → 뒤 0 제거
      price: limitPrice.toFixed(8).replace(/\.?0+$/, ''),
      volume: String(quantity),
      ioc: true,
    });

    // 발주 응답은 체결 반영 전(state=wait)일 수 있어 최종 상태(done/cancel)를 조회로 확정한다.
    let order: any = null;
    for (let i = 0; i < 5; i++) {
      order = await this.upbit.getOrder(resp.uuid);
      if (order?.state === 'done' || order?.state === 'cancel') break;
      await new Promise((r) => setTimeout(r, 300));
    }
    if (order?.state !== 'done' && order?.state !== 'cancel') {
      // 체결량을 확정할 수 없으면 추정하지 않고 던진다 — executor가 터미널(수동 확인)로 처리
      throw new Error(`업비트 지정가 IOC 체결 상태 미확정 (state=${order?.state ?? 'unknown'})`);
    }

    const filledQty = parseFloat(order.executed_volume || '0');
    if (filledQty === 0) return null;
    return {
      filledQty,
      grossKrw: extractKrw(order),
      feeKrw: parseFloat(order.paid_fee || '0'),
    };
  }

  /** 일반 지정가 매수 — 체결될 때까지 호가에 남는다 (#154) */
  async buyLimitResting(symbol: string, quantity: number, price: number): Promise<string | null> {
    const resp = await this.upbit.placeLimitOrder(`KRW-${symbol}`, 'bid', {
      price: price.toFixed(8).replace(/\.?0+$/, ''),
      volume: String(quantity),
    });
    return resp?.uuid ?? null;
  }

  /** 주문 상태 조회 — done·cancel이면 닫힌 주문 (#154) */
  async getOrderState(orderId: string): Promise<{ open: boolean; filledQty: number; grossKrw: number; feeKrw: number }> {
    const order: any = await this.upbit.getOrder(orderId);
    if (!order?.state) throw new Error('업비트 주문 상태 조회 실패');
    return {
      open: order.state !== 'done' && order.state !== 'cancel',
      filledQty: parseFloat(order.executed_volume || '0'),
      grossKrw: extractKrw(order),
      feeKrw: parseFloat(order.paid_fee || '0'),
    };
  }

  async buyGtc(symbol: string, quantity: number, price: number): Promise<string | null> {
    const resp = await this.upbit.placeLimitOrder(`KRW-${symbol}`, 'bid', {
      price: String(Math.floor(price)),
      volume: String(quantity),
      postOnly: false,
    });
    return resp?.uuid ?? null;
  }

  async placeMakerBid(symbol: string, price: number, quantity: number): Promise<string | null> {
    const resp = await this.upbit.placeLimitOrder(`KRW-${symbol}`, 'bid', {
      price: String(price),
      volume: String(quantity),
      postOnly: true,
    });
    return resp.uuid || null;
  }

  async pollOrder(
    orderId: string,
    _symbol?: string,
  ): Promise<{ filled: boolean; filledQty: number; grossKrw: number; feeKrw: number }> {
    try {
      const status: any = await this.upbit.getOrder(orderId);
      const filledQty = parseFloat(status?.executed_volume || '0');
      const grossKrw = extractKrw(status);
      const feeKrw = parseFloat(status?.paid_fee || '0');
      // state === 'done' 일 때만 완전 체결로 판단 (state==='wait'은 부분체결 포함 미완료)
      const fullyFilled = status?.state === 'done' && filledQty > 0 && grossKrw > 0;
      return { filled: fullyFilled, filledQty, grossKrw, feeKrw };
    } catch (err: any) {
      // API 오류(404, 네트워크 등) → 미체결 처리. elapsed 체크가 만료를 담당.
      console.warn(`[UpbitLeg] pollOrder ${orderId} 실패 — 미체결로 처리:`, err.message);
      return { filled: false, filledQty: 0, grossKrw: 0, feeKrw: 0 };
    }
  }

  async placeMakerAsk(symbol: string, price: number, quantity: number): Promise<string | null> {
    const resp = await this.upbit.placeLimitOrder(`KRW-${symbol}`, 'ask', {
      price: String(price),
      volume: String(quantity),
      postOnly: false,
    });
    return resp.uuid || null;
  }

  async cancelOrder(orderId: string, _symbol?: string): Promise<void> {
    await this.upbit.cancelOrder(orderId);
  }
}

/** 빗썸 구현체 */
export class BithumbLeg implements ExchangeLeg {
  constructor(
    private readonly client: BithumbClient,
    private readonly pollIntervalMs = 500,
  ) {}

  /**
   * 시장가 주문의 최종 체결을 조회로 확정한다 (#143).
   * - 조회 반영이 늦을 수 있어 최대 20회(기본 약 10초) 기다린다. 3초 만에 포기하면 체결된 주문을 미체결로 오판한다.
   * - 취소 상태여도 체결량이 있으면 그만큼 반환한다.
   * - 끝까지 확정하지 못하면 추정하지 않고 던진다 — executor가 터미널(수동 확인)로 처리.
   */
  private async awaitFill(
    orderId: string,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null> {
    const MAX_POLLS = 20;
    let lastStatus = 'unknown';
    for (let i = 0; i < MAX_POLLS; i++) {
      const order = await this.client.getOrder(orderId);
      lastStatus = order.status;
      const done = order.status === 'filled' || order.status === 'cancelled' || order.status === 'failed';
      if (done && order.filledQty > 0) {
        return {
          filledQty: order.filledQty,
          grossKrw: order.avgFillPrice * order.filledQty,
          feeKrw: order.totalFeeKrw,
        };
      }
      if (order.status === 'cancelled' || order.status === 'failed') return null;
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
    }
    throw new Error(`빗썸 주문 체결 상태 미확정 (state=${lastStatus})`);
  }

  async sellIoc(
    symbol: string,
    quantity: number,
    _priceHint?: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null> {
    // 빗썸 최소 주문금액 5000 KRW 체크 — 미달 시 즉시 skip (400 under_min_total_ask 방지)
    // quantity는 effectiveQty = min(bot.quantity, bidQty, takerAskQty)이므로 부분 수량도 허용됨
    const BITHUMB_MIN_ORDER_KRW = 5000;
    if (_priceHint && quantity * _priceHint < BITHUMB_MIN_ORDER_KRW) {
      return null;
    }
    const placed = await this.client.placeMarketOrder('sell', symbol, quantity);
    if (!placed.orderId) return null;

    // 빗썸 시장가 매도는 거의 즉시 체결되나 polling 필요
    return this.awaitFill(placed.orderId);
  }

  async buyIoc(
    symbol: string,
    quantity: number,
    priceHint: number,
    maxKrwBudget?: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null> {
    // Bithumb 시장가 매수 = KRW 금액 기준 (Upbit와 동일 구조)
    // quantity × priceHint = 팔린 수량만큼 그대로 사기 위한 KRW 추정액
    // maxKrwBudget이 있으면 fee-aware 예산 상한으로 cap — 초과 지출 방지
    const estimatedKrw = Math.ceil(quantity * priceHint);
    const krwAmount = maxKrwBudget != null ? Math.min(estimatedKrw, maxKrwBudget) : estimatedKrw;
    if (krwAmount <= 0) return null;
    // 빗썸 최소 주문금액 5000 KRW 체크
    if (krwAmount < 5000) {
      console.log(`[BithumbLeg.buyIoc] ${symbol} krw=${krwAmount} < 5000 최소주문금액 — 호가 잔량 부족 skip`);
      return null;
    }
    const placed = await this.client.placeMarketBuyKrw(symbol, krwAmount);
    if (!placed.orderId) return null;

    return this.awaitFill(placed.orderId);
  }

  async buyGtc(symbol: string, quantity: number, price: number): Promise<string | null> {
    const resp = await this.client.buyLimit(`KRW-${symbol}`, price, quantity);
    return resp?.uuid ?? null;
  }

  async placeMakerBid(symbol: string, price: number, quantity: number): Promise<string | null> {
    const resp = await this.client.buyLimit(`KRW-${symbol}`, price, quantity);
    return resp?.uuid ?? null;
  }

  async pollOrder(
    orderId: string,
    _symbol?: string,
  ): Promise<{ filled: boolean; filledQty: number; grossKrw: number; feeKrw: number }> {
    try {
      const order = await this.client.getOrder(orderId);
      const filled = order.status === 'filled' && order.filledQty > 0;
      return {
        filled,
        filledQty: order.filledQty,
        grossKrw: order.avgFillPrice * order.filledQty,
        feeKrw: order.totalFeeKrw,
      };
    } catch (err: any) {
      // API 오류 → 미체결 처리. elapsed 체크가 만료를 담당.
      console.warn(`[BithumbLeg] pollOrder ${orderId} 실패 — 미체결로 처리:`, err.message);
      return { filled: false, filledQty: 0, grossKrw: 0, feeKrw: 0 };
    }
  }

  async placeMakerAsk(symbol: string, price: number, quantity: number): Promise<string | null> {
    const resp = await this.client.sellLimit(`KRW-${symbol}`, price, quantity);
    return resp?.uuid ?? null;
  }

  async cancelOrder(orderId: string, _symbol?: string): Promise<void> {
    await this.client.cancelOrder(orderId);
  }
}

/** 코인원 구현체 — cancel/poll 시 symbol 필요해서 내부 Map으로 추적 */
export class CoinoneLeg implements ExchangeLeg {
  private readonly orderSymbolMap = new Map<string, string>();

  constructor(private readonly client: CoinoneClient) {}

  async sellIoc(
    symbol: string,
    quantity: number,
    priceHint?: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null> {
    // 코인원은 시장가 매도(MARKET ASK) error 107 → 지정가 ASK (bid 가격)로 즉시 체결 처리
    if (!priceHint || priceHint <= 0) {
      console.error(`[CoinoneLeg] sellIoc: priceHint 없음 — ${symbol} 주문 불가`);
      return null;
    }
    const res = await this.client.sellLimit(symbol, priceHint, quantity);
    const orderId: string = res?.order_id ?? '';
    if (!orderId) return null;
    this.orderSymbolMap.set(orderId, symbol);

    for (let i = 0; i < 6; i++) {
      const order = await this.client.getOrder(orderId, symbol);
      if (order.status === 'filled' && order.filledQty > 0) {
        return {
          filledQty: order.filledQty,
          grossKrw: order.avgFillPrice * order.filledQty,
          feeKrw: order.totalFeeKrw,
        };
      }
      if (order.status === 'cancelled' || order.status === 'failed') return null;
      await new Promise((r) => setTimeout(r, 500));
    }
    // 3초 미체결 → 취소
    try {
      await this.client.cancelOrder(orderId, symbol);
    } catch (err: any) {
      console.warn(`[CoinoneLeg] sellIoc 취소 실패 ${symbol}:`, err.message);
    }
    return null;
  }

  async buyIoc(
    symbol: string,
    quantity: number,
    priceHint: number,
    maxKrwBudget?: number,
  ): Promise<{ filledQty: number; grossKrw: number; feeKrw: number } | null> {
    const estimatedKrw = Math.ceil(quantity * priceHint);
    const krwAmount = maxKrwBudget != null ? Math.min(estimatedKrw, maxKrwBudget) : estimatedKrw;
    if (krwAmount <= 0) return null;

    const placed = await this.client.placeMarketBuyKrw(symbol, krwAmount);
    if (!placed.orderId) return null;
    this.orderSymbolMap.set(placed.orderId, symbol);

    for (let i = 0; i < 6; i++) {
      const order = await this.client.getOrder(placed.orderId, symbol);
      if (order.status === 'filled' && order.filledQty > 0) {
        return {
          filledQty: order.filledQty,
          grossKrw: order.avgFillPrice * order.filledQty,
          feeKrw: order.totalFeeKrw,
        };
      }
      if (order.status === 'cancelled' || order.status === 'failed') return null;
      await new Promise((r) => setTimeout(r, 500));
    }
    // 3초 미체결 → 취소 (sellIoc와 동일 처리)
    try {
      await this.client.cancelOrder(placed.orderId, symbol);
    } catch (err: any) {
      console.warn(`[CoinoneLeg] buyIoc 취소 실패 ${symbol}:`, err.message);
    }
    return null;
  }

  async buyGtc(symbol: string, quantity: number, price: number): Promise<string | null> {
    const resp = await this.client.buyLimit(symbol, price, quantity);
    const orderId: string = resp?.order_id ?? null;
    if (orderId) this.orderSymbolMap.set(orderId, symbol);
    return orderId;
  }

  async placeMakerBid(symbol: string, price: number, quantity: number): Promise<string | null> {
    const resp = await this.client.buyLimit(symbol, price, quantity);
    const orderId: string = resp?.order_id ?? null;
    if (orderId) this.orderSymbolMap.set(orderId, symbol);
    return orderId;
  }

  async pollOrder(
    orderId: string,
    symbol?: string,
  ): Promise<{ filled: boolean; filledQty: number; grossKrw: number; feeKrw: number }> {
    try {
      const sym = this.orderSymbolMap.get(orderId) ?? symbol;
      const order = await this.client.getOrder(orderId, sym);
      const filled = order.status === 'filled' && order.filledQty > 0;
      return {
        filled,
        filledQty: order.filledQty,
        grossKrw: order.avgFillPrice * order.filledQty,
        feeKrw: order.totalFeeKrw,
      };
    } catch (err: any) {
      console.warn(`[CoinoneLeg] pollOrder ${orderId} 실패 — 미체결로 처리:`, err.message);
      return { filled: false, filledQty: 0, grossKrw: 0, feeKrw: 0 };
    }
  }

  async placeMakerAsk(symbol: string, price: number, quantity: number): Promise<string | null> {
    const resp = await this.client.sellLimit(symbol, price, quantity);
    const orderId: string = resp?.order_id ?? null;
    if (orderId) this.orderSymbolMap.set(orderId, symbol);
    return orderId;
  }

  async cancelOrder(orderId: string, symbol?: string): Promise<void> {
    const sym = this.orderSymbolMap.get(orderId) ?? symbol;
    await this.client.cancelOrder(orderId, sym);
    this.orderSymbolMap.delete(orderId);
  }
}
