import type { ExchangeLeg } from '../exchange-leg';
import { toUpbitTick } from '../upbit.service';

export interface ReclaimExecInput {
  bithumbLeg: ExchangeLeg;
  upbitLeg: ExchangeLeg;
  symbol: string;
  qty: number;
  bithumbBid: number;   // 빗썸 매도 기준가(최우선 매수호가) — 시장가라 min-order 체크용
  upbitAsk: number;     // 업비트 매수 기준가(최우선 매도호가)
  buyFeeBps?: number;   // 업비트 매수 수수료(bps). 예산 캡 계산용. 기본 5
  maxLossBps?: number;  // 허용 손실 상한(bps, 거래규모 대비). 0=순손익≥0(기본). >0이면 그만큼 손실 허용해 전량 되돌림(net 음수 가능)
  retryDelayMs?: number; // 매수 재시도 간격(ms). 기본 700
}

export interface ReclaimExecResult {
  sellFilled: number;
  buyFilled: number;
  sellGrossKrw: number;
  buyGrossKrw: number;
  feeKrw: number;       // 왕복분 수수료(매도 수수료는 매수된 수량 비율만큼)
  netKrw: number;       // 왕복분 순손익 — 팔고 못 산 금액은 이익이 아니므로 제외
  unmatchedKrw: number; // 팔고 못 산 수량의 매도 순대금(현금 보유)
  status: 'filled' | 'partial' | 'failed';
  note: string;
  sellFeeKrw?: number;  // 매도 수수료 전체 — 대기 주문 체결 뒤 손익 재계산용 (#154)
  buyFeeKrw?: number;   // 즉시 체결된 매수 수수료
  pendingBuy?: { orderId: string; price: number; qty: number }; // 못 산 수량을 걸어 둔 업비트 지정가 매수 (#154)
}

type Fill = { filledQty: number; grossKrw: number; feeKrw: number };

/**
 * 매도·매수 체결로 왕복분 손익과 상태를 계산한다. 대기 주문이 나중에 체결됐을 때도 같은 식으로 다시 계산한다 (#154).
 */
export function summarizeReclaim(sell: Fill, buy: Fill): {
  feeKrw: number; netKrw: number; unmatchedKrw: number; status: 'filled' | 'partial';
} {
  // 손익은 실제 왕복분(매수된 수량 비율)만 — 팔고 못 산 금액은 현금으로 남았을 뿐 이익이 아니다
  const matchedRatio = Math.min(1, buy.filledQty / sell.filledQty);
  const feeKrw = sell.feeKrw * matchedRatio + buy.feeKrw;
  const netKrw = sell.grossKrw * matchedRatio - buy.grossKrw - feeKrw;
  const unmatchedKrw = (sell.grossKrw - sell.feeKrw) * (1 - matchedRatio);
  // 거래소 수량 정밀도(코인별 소수자릿수 반올림)와 수수료 코인차감 때문에 매수량이 매도량과
  // 비트 단위로 똑같을 일은 거의 없다. 절대 일치(EPS)로 보면 사실상 전량 되돌린 건도 전부 '부분'이 됨.
  // → 상대 허용오차 0.5% 이내면 '체결'(전량 되돌림)로 간주. 진짜 부분체결(gap 큰 경우)만 '부분'.
  const relGap = sell.filledQty > EPS ? Math.abs(sell.filledQty - buy.filledQty) / sell.filledQty : 1;
  const balanced = relGap < BALANCED_REL_TOL;
  const status = buy.filledQty > EPS && balanced ? 'filled' : 'partial'; // 매도는 됐으므로 failed 아님(현금 보유)
  return { feeKrw, netKrw, unmatchedKrw, status };
}

const EPS = 1e-8;
const BALANCED_REL_TOL = 0.005; // 매도 대비 매수량 상대차 0.5% 이내면 전량 되돌림('체결')으로 간주
const MAX_BUY_ATTEMPTS = 4; // 업비트 매수 시도 횟수(첫 주문 + 재시도 3회)
const MIN_ORDER_KRW = 5000; // 업비트 최소 주문금액 — 남은 예산이 이 미만이면 재시도 불가

/**
 * 매도-먼저(sell-first) 순차 집행 — 한쪽만 체결되는 재고 누적을 원천 차단.
 *
 * 1) 빗썸 매도를 먼저 실행(불확실한 leg). 미체결이면 업비트 매수를 아예 하지 않는다
 *    → "매수만 되고 매도 안 됨"으로 원치 않는 코인 재고가 쌓이던 문제 제거.
 * 2) 실제 팔린 수량만큼만 업비트 매수. 지출 상한 = (매도 순대금 + 허용손실) ÷ (1+매수수수료).
 *    - maxLossBps=0(기본): 지출 ≤ 매도 순대금 → **순손익 ≥ 0 보장**(불리하게 움직여도 손실 없음, 수수료는 코인 감소로).
 *    - maxLossBps>0(임계 음수 설정): 그만큼 손실을 허용해 **전량 되돌림** → 수수료만큼 net이 음수로 찍힘(손실은 상한으로 bounded).
 *
 * 업비트 매수는 본전가 지정가 IOC — 최유리(best) IOC는 1호가만 체결해 그 줄 물량이 줄면 부분체결이 됐다(#141).
 * 본전가 이내 여러 호가를 체결하고, 본전가가 현재 호가보다 낮으면 호가에 예산 한도 수량만 주문한다.
 * 매수가 모자라면 남은 수량을 남은 예산의 본전가로 짧게 재시도한다 — 호가가 잠깐 밀려 0체결되는 경우 회수(#145).
 * 그래도 남으면 그 수량을 본전가 일반 지정가로 걸어 두고 끝낸다 — 체결 확인은 reclaim.service가 주기적으로 한다(#154).
 */
export async function executeReclaim(i: ReclaimExecInput): Promise<ReclaimExecResult> {
  // 1) 빗썸 매도 먼저
  const sellRes = await i.bithumbLeg.sellIoc(i.symbol, i.qty, i.bithumbBid);
  const sell = sellRes ?? { filledQty: 0, grossKrw: 0, feeKrw: 0 };

  // 매도 미체결 → 업비트 매수 스킵 (한쪽 재고/손실 원천 차단)
  if (!(sell.filledQty > EPS)) {
    return {
      sellFilled: 0, buyFilled: 0, sellGrossKrw: 0, buyGrossKrw: 0,
      feeKrw: sell.feeKrw, netKrw: 0, unmatchedKrw: 0, status: 'failed',
      note: '빗썸 매도 미체결 — 업비트 매수 스킵',
    };
  }

  // 2) 팔린 수량만큼만 업비트 매수. 지출 상한 = (매도 순대금 + 허용손실) ÷ (1+매수수수료).
  //    maxLossBps=0이면 매도 순대금 이내(net≥0). >0이면 그만큼 손실 허용해 전량 매수(net 음수 가능, 손실 bounded).
  const buyFeeBps = i.buyFeeBps ?? 5;
  const maxLossBps = Math.max(0, i.maxLossBps ?? 0);
  const spendableKrw = (sell.grossKrw - sell.feeKrw) + (sell.grossKrw * maxLossBps) / 10000;
  const budget = Math.floor(spendableKrw / (1 + buyFeeBps / 10000));
  // 매도는 이미 체결됨 → 매수 예외(거래소 점검 403·timeout 등)를 그대로 던지면 호출자가 기록을 못 남겨
  // 불균형 한도가 이 노출을 모르고 같은 매도를 반복한다(11-09 NEAR 4회). 미체결로 보고 partial 결과로 반환.
  let buyRes: Awaited<ReturnType<ExchangeLeg['buyIoc']>> = null;
  let buyErr = '';
  let pendingBuy: ReclaimExecResult['pendingBuy'];
  let restErr = '';
  try {
    if (i.upbitLeg.buyLimitIoc) {
      const spendBeforeFee = spendableKrw / (1 + buyFeeBps / 10000);
      let acc = { filledQty: 0, grossKrw: 0, feeKrw: 0 };
      for (let attempt = 0; attempt < MAX_BUY_ATTEMPTS; attempt++) {
        const remQty = sell.filledQty - acc.filledQty;
        const remSpend = spendBeforeFee - acc.grossKrw;
        if (attempt > 0) {
          if (remQty / sell.filledQty < BALANCED_REL_TOL || remSpend < MIN_ORDER_KRW) break;
          await new Promise((r) => setTimeout(r, i.retryDelayMs ?? 700));
        }
        // 재시도는 본전가로만 — 감지 호가(upbitAsk)는 이미 낡았다
        const breakeven = toUpbitTick(remSpend / remQty, 'floor');
        const limitPrice = attempt === 0 ? Math.max(breakeven, i.upbitAsk) : breakeven;
        const buyQty = Math.min(remQty, Math.floor((remSpend / limitPrice) * 1e8) / 1e8);
        const res = await i.upbitLeg.buyLimitIoc(i.symbol, buyQty, limitPrice);
        if (res) {
          acc = {
            filledQty: acc.filledQty + res.filledQty,
            grossKrw: acc.grossKrw + res.grossKrw,
            feeKrw: acc.feeKrw + res.feeKrw,
          };
          buyRes = acc; // 재시도 중 예외가 나도 앞서 체결된 수량은 남는다
        }
      }
      // 즉시 체결로 못 산 수량은 본전가 지정가로 걸어 둔다 (#154). IOC가 예외로 끝난 경우는 여기 오지 않는다(체결 상태 불명).
      const remQty = Math.floor((sell.filledQty - acc.filledQty) * 1e8) / 1e8;
      const remSpend = spendBeforeFee - acc.grossKrw;
      if (i.upbitLeg.buyLimitResting && remQty / sell.filledQty >= BALANCED_REL_TOL && remSpend >= MIN_ORDER_KRW) {
        const price = toUpbitTick(remSpend / remQty, 'floor');
        try {
          const orderId = await i.upbitLeg.buyLimitResting(i.symbol, remQty, price);
          if (orderId) pendingBuy = { orderId, price, qty: remQty };
        } catch (e: any) {
          restErr = String(e?.message ?? e).slice(0, 200);
          console.error(`[Reclaim] ${i.symbol} 업비트 대기 주문 실패:`, restErr);
        }
      }
    } else {
      buyRes = await i.upbitLeg.buyIoc(i.symbol, sell.filledQty, i.upbitAsk, budget);
    }
  } catch (e: any) {
    buyErr = String(e?.message ?? e).slice(0, 200);
    console.error(`[Reclaim] ${i.symbol} 업비트 매수 예외(매도 ${sell.filledQty} 체결됨):`, buyErr);
  }
  const buy = buyRes ?? { filledQty: 0, grossKrw: 0, feeKrw: 0 };

  const { feeKrw, netKrw, unmatchedKrw, status } = summarizeReclaim(sell, buy);
  const tail = pendingBuy
    ? ` | 업비트 대기 주문 ${pendingBuy.price}원`
    : status === 'partial' ? ` | 미매수 현금 ${Math.round(unmatchedKrw)}원` : '';

  return {
    sellFilled: sell.filledQty, buyFilled: buy.filledQty,
    sellGrossKrw: sell.grossKrw, buyGrossKrw: buy.grossKrw,
    feeKrw, netKrw, unmatchedKrw, status,
    sellFeeKrw: sell.feeKrw, buyFeeKrw: buy.feeKrw, pendingBuy,
    note: `sell ${sell.filledQty}/buy ${buy.filledQty}${tail}${buyErr ? ` | buyErr=${buyErr}` : ''}${restErr ? ` | 대기 주문 실패=${restErr}` : ''}`,
  };
}
