// 재고형 아비 오케스트레이션 서비스: 봇별 감지→게이트→(자동 실행 or 알림)→기록
// - flatten_failed(터미널) 발생 시 killSwitch ON + 봇 정지 + 긴급 카톡, 재시도 금지
// - record-before-fire: leg 발주 전에 pending(detected) 행을 먼저 생성
// - 봇별 in-flight 락으로 동시 중복 실행 방지
import mainPrisma from '../config/database';
import { decrypt } from '../utils/encryption';
import { UpbitService, toUpbitTick } from './upbit.service';
import { UpbitClient } from './exchange/upbit-client';
import { BithumbClient } from './exchange/bithumb-client';
import { UpbitLeg, BithumbLeg, type ExchangeLeg } from './exchange-leg';
import { detectOpportunity } from './inventory-arb/spread-detector';
import { fetchOrderbookDepth, fetchUpbitDepthBatch } from './inventory-arb/orderbook-depth';
import { evaluateFeasibility } from './inventory-arb/feasibility-gate';
import { stableTradeableAmount, peekStableAmount } from './inventory-arb/inventory-stability';
import { executeArb } from './inventory-arb/executor';
import { tryLockSymbol, unlockSymbol } from './inventory-arb/symbol-lock';
import { fetchGridReserveKrw, tradeableAfterGridReserve } from './inventory-arb/grid-reserve';
import { CredentialBoundCache } from './inventory-arb/credential-cache';
import { buildCandidate, rankCandidates, fetchCommonListings, EXCLUDED_STABLES } from './inventory-arb/candidate-scanner';
import { summarizeCoinWallet } from './inventory-arb/wallet-info';
import { multiArbWalletStatusService } from './multi-arb-wallet-status.service';
import type { BookTop, ExchangeName, ExecutorResult, SpreadOpportunity, InventoryArbCandidate } from './inventory-arb/types';
import { kakaoNotifyService } from './kakao-notify.service';

// ── 순수 결정 헬퍼 (테스트 대상) ──────────────────────────────────────────
export function decideAction(bot: { enabled: boolean; killSwitch: boolean; autoExecute: boolean }):
  { action: 'skip' | 'execute' | 'notify' } {
  if (bot.killSwitch || !bot.enabled) return { action: 'skip' };
  return { action: bot.autoExecute ? 'execute' : 'notify' };
}

/**
 * 로밍 일상 카톡(체결·반자동 감지) 토글. ROAM_KAKAO_NOTIFY='true'일 때만 발송(기본 OFF — 2026-10-18 잦은 알림으로 끔).
 * flatten 실패 긴급 알림·일일 손실한도 자동정지 알림은 이 토글과 무관하게 항상 발송.
 */
export function isRoamKakaoEnabled(value: string | undefined = process.env.ROAM_KAKAO_NOTIFY): boolean {
  return value === 'true';
}

// 업비트+빗썸 왕복 taker 수수료 근사(각 ~5bps).
const KRW_ROUNDTRIP_FEE_BPS = 10;
// 지정가 완화 시 보장할 최소 순차익(bps) 기본값 — KRW_ARB_LIMIT_MIN_NET_BPS로 조정
const DEFAULT_LIMIT_MIN_NET_BPS = 30;

/**
 * executeArb 가격 보호 입력 — 업비트 다리를 지정가 IOC로 발주해 depth 사이징 수량을
 * 여러 호가에 걸쳐 체결한다 (#137: best IOC는 1호가만 체결 → 부분정리 손실). 빗썸은 미구현이라 시장가 유지.
 * 지정가는 감지가에 딱 맞추지 않고 "반대편 가격 + 왕복 수수료 + 최소 순차익"까지 완화한다
 * (#139: 감지가 그대로면 호가가 한 틱만 밀려도 0체결 → 반대편 체결분 전량 정리). 감지가보다 불리해지지는 않게 clamp.
 * KRW_ARB_UPBIT_LIMIT_IOC='false'면 undefined(기존 best IOC, 긴급 롤백용).
 */
export function buildKrwProtect(
  buyPrice: number,
  sellPrice: number,
  value: string | undefined = process.env.KRW_ARB_UPBIT_LIMIT_IOC,
  minNetBpsValue: string | undefined = process.env.KRW_ARB_LIMIT_MIN_NET_BPS,
): { buyLimitPrice: number; sellLimitPrice: number } | undefined {
  if (value === 'false') return undefined;
  const parsed = minNetBpsValue === undefined || minNetBpsValue === '' ? NaN : Number(minNetBpsValue);
  const minNetBps = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_LIMIT_MIN_NET_BPS;
  const factor = 1 + (KRW_ROUNDTRIP_FEE_BPS + minNetBps) / 10000;
  return {
    buyLimitPrice: Math.max(buyPrice, toUpbitTick(sellPrice / factor, 'floor')),
    sellLimitPrice: Math.min(sellPrice, toUpbitTick(buyPrice * factor, 'ceil')),
  };
}

export function buildEmergencyMessage(symbol: string, imbalanceQty: number, note: string): string {
  return `🚨 재고형 아비 flatten 실패 — ${symbol} 방향노출 ${imbalanceQty} 잔존!\n봇 killSwitch ON + 정지됨. 수동 확인 필요.\n(${note})`;
}

// ── 동시성 락: 같은 봇 중복 실행 방지 ────────────────────────────────────
const inFlightBots = new Set<number>();
// 수동·로밍 실행 동시성 락은 symbol-lock(userId:symbol) — 재고 되돌림과 공유 (#123)
// 수동 1회 실행 하드 캡 (fat-finger 방지)
const MANUAL_MAX_KRW = 1_000_000;
const MANUAL_MIN_ORDER_KRW = 5000;
// 수동·로밍 이상치 가드: 스프레드가 이보다 크면 시세 이상으로 보고 건너뜀 (2026-11-24 20%→30%, 11-25 →40%→50%, #131)
const MANUAL_ANOMALY_MAX_BPS = 5000;
// 수동 실행 기록용 sentinel 봇 심볼 (봇 목록에서 숨김)
export const MANUAL_BOT_SYMBOL = '__MANUAL__';
export const ROAM_BOT_SYMBOL = '__ROAM__'; // 로밍 자동실행 기록용 sentinel 봇 (봇 목록에서 숨김)

// 로밍 자동실행 모듈 상태
const ROAM_INTERVAL_MS = 30_000; // 로밍 스캔 주기 (전 종목 depth 조회라 봇 스캔(5s)보다 김)
// 자동실행(로밍·전용봇) 매수측 KRW 안전마진. 가용 KRW가 주문비용의 이 배수 미만이면 스킵 →
// 체크~체결 사이 타봇 KRW 소진으로 한쪽만 체결(flatten_failed)되는 레이스 방어. 수동 UI는 미적용(1).
const AUTO_KRW_SAFETY_FACTOR = 1.15;
const ROAM_NOTIFY_THROTTLE_MS = 30 * 60 * 1000; // 반자동 감지 카톡: 심볼당 30분 1회
let lastRoamAt = 0;
let roamInFlight = false;
const roamCooldownUntil = new Map<string, number>(); // symbol -> 재실행 가능 시각(ms)
const roamNotifyAt = new Map<string, number>(); // symbol -> 마지막 감지 카톡 시각(ms)

// USDT 봇과 파라미터 통일(2026-09-24): 봇 임계값은 순차익(net) % 기준.
// net ≥ thresholdPct% 를 gross 게이트로 환산할 때 KRW_ROUNDTRIP_FEE_BPS를 더함.
// thresholdPct(net %) → detectOpportunity/feasibility에 넘길 gross bps 임계
function netThresholdToGrossBps(thresholdPct: number): number {
  return Math.round(thresholdPct * 100 + KRW_ROUNDTRIP_FEE_BPS);
}

/**
 * 로밍 실행 대상 선택 (순수). 후보 중 순차익% >= 임계 && 실행가능 && 쿨다운 아닌 것을
 * 순차익 큰 순으로 정렬해 반환. 실행은 호출자가 1건/사이클로 제한.
 */
export function pickRoamCandidates(
  candidates: Array<{ symbol: string; executableKrw: number; estimatedNetKrw: number; realizable: boolean; netProfitable: boolean }>,
  cfg: { minNetPct: number },
  cooldownUntil: Map<string, number>,
  now: number,
): Array<{ symbol: string; netPct: number; executableKrw: number; estimatedNetKrw: number }> {
  const out: Array<{ symbol: string; netPct: number; executableKrw: number; estimatedNetKrw: number }> = [];
  for (const c of candidates) {
    if (!c.realizable || !c.netProfitable || c.executableKrw <= 0) continue;
    const netPct = (c.estimatedNetKrw / c.executableKrw) * 100;
    if (netPct < cfg.minNetPct) continue;
    if ((cooldownUntil.get(c.symbol) ?? 0) > now) continue;
    out.push({ symbol: c.symbol, netPct, executableKrw: c.executableKrw, estimatedNetKrw: c.estimatedNetKrw });
  }
  out.sort((a, b) => b.netPct - a.netPct);
  return out;
}

/** 수동 1회 실행 결과 */
export interface ManualExecuteResult {
  executed: boolean;
  reason?: string; // executed=false 사유
  kind?: string; // executeArb 결과 종류
  symbol?: string;
  direction?: string;
  qty?: number;
  notionalKrw?: number;
  spreadBps?: number;
  netKrw?: number;
  note?: string;
}

/**
 * userId별 업비트 클라이언트 묶음.
 * - client(UpbitClient): getOrderbookTop/getBalances 등 ExchangeClient 인터페이스 (public REST, 인증 불필요)
 * - service(UpbitService): ExchangeLeg(UpbitLeg) 생성용 — 실주문/인증 API
 * UpbitClient 내부에도 UpbitService가 있으나 private이라 꺼낼 수 없어, 같은 자격증명으로 둘 다 생성한다.
 * (둘 다 상태 없는 HTTP 클라이언트라 중복 비용 무시 가능)
 */
interface UpbitBundle {
  client: UpbitClient;
  service: UpbitService;
}

class InventoryArbService {
  private upbitClients = new CredentialBoundCache<UpbitBundle>();
  private bithumbClients = new CredentialBoundCache<BithumbClient>();

  /** 에이전트가 사이클마다 호출 */
  async scanOnce(): Promise<void> {
    // 로밍 자동실행 (30초 게이트, 비동기 - 봇 스캔을 막지 않음)
    this.maybeRoam().catch((e: any) => console.error('[InventoryArb] roam 오류:', e.message));

    const bots = await mainPrisma.inventoryArbBot.findMany({ where: { enabled: true, killSwitch: false } });
    for (const bot of bots) {
      if (inFlightBots.has(bot.id)) continue;
      inFlightBots.add(bot.id);
      try {
        await this.processBot(bot);
      } catch (err: any) {
        console.error(`[InventoryArb] bot ${bot.id} 처리 실패:`, err.message);
      } finally {
        inFlightBots.delete(bot.id);
      }
    }
  }

  /**
   * 온디맨드 후보 스캔: 공통 상장 ∩ 내가 보유한 코인(스테이블 제외)마다 라이브 호가+내 잔고로
   * "지금 실행 가능한" 재고형 아비 후보를 판정해 스프레드 큰 순으로 반환. (주문 없음, 읽기 전용)
   * @param minSpreadBps 표시 임계 (기본 30)
   */
  async scanCandidates(userId: number, minSpreadBps: number = 30): Promise<InventoryArbCandidate[]> {
    const upbit = await this.getUpbit(userId);
    const bithumbClient = await this.getBithumb(userId);

    // 1. 잔고 맵 + 공통 상장
    const [upbitAccounts, bithumbBalances, common] = await Promise.all([
      upbit.service.getAccounts(),
      bithumbClient.getBalances(),
      fetchCommonListings(),
    ]);
    const upbitBal: Record<string, number> = {};
    for (const a of upbitAccounts as any[]) upbitBal[a.currency] = Number(a.balance ?? 0);
    const bithumbBal: Record<string, number> = {};
    for (const [k, v] of Object.entries(bithumbBalances)) bithumbBal[k] = (v as any).available ?? 0;

    const commonSet = new Set(common);

    // 2. 스캔 대상 = 어느 쪽이든 보유한 코인 ∩ 공통상장 − 스테이블 − KRW
    const held = new Set<string>();
    for (const [cur, amt] of Object.entries(upbitBal)) if (amt > 0) held.add(cur);
    for (const [cur, amt] of Object.entries(bithumbBal)) if (amt > 0) held.add(cur);
    const targets = [...held].filter(
      (c) => c !== 'KRW' && commonSet.has(c) && !EXCLUDED_STABLES.has(c),
    );
    if (targets.length === 0) return [];

    // 3. 호가 조회 — 업비트 배치 1회 + 빗썸 코인별(동시성 제한)
    const upbitBooks = await fetchUpbitDepthBatch(targets);
    const bithumbBooks = new Map<string, BookTop>();
    const CHUNK = 8;
    for (let i = 0; i < targets.length; i += CHUNK) {
      const chunk = targets.slice(i, i + CHUNK);
      const results = await Promise.all(chunk.map((s) => fetchOrderbookDepth('bithumb', s)));
      chunk.forEach((s, idx) => {
        if (results[idx]) bithumbBooks.set(s, results[idx]!);
      });
    }

    // 4. 판정 + 랭킹
    const candidates: InventoryArbCandidate[] = [];
    for (const sym of targets) {
      const ub = upbitBooks.get(sym);
      const bb = bithumbBooks.get(sym);
      if (!ub || !bb) continue;
      const c = buildCandidate(sym, ub, bb, {
        upbitCoin: upbitBal[sym] ?? 0,
        upbitKrw: upbitBal['KRW'] ?? 0,
        bithumbCoin: bithumbBal[sym] ?? 0,
        bithumbKrw: bithumbBal['KRW'] ?? 0,
      }, minSpreadBps);
      if (c) candidates.push(c);
    }

    const ranked = rankCandidates(candidates);

    // 입출금 상태 첨부 + 상위 후보 리밸런싱 출금비용(누적 거래소 출금수수료). 실패해도 후보는 반환.
    try {
      const wallets = await multiArbWalletStatusService.getAll();
      for (const c of ranked) {
        c.buyWallet = summarizeCoinWallet(wallets[c.buyExchange]?.get(c.symbol));
        c.sellWallet = summarizeCoinWallet(wallets[c.sellExchange]?.get(c.symbol));
      }

      // 리밸런싱 = 코인이 누적되는 매수(buy) 거래소에서 출금 → 소진되는 매도 거래소로 전송.
      // 그 거래소의 출금수수료를 조회(authed·코인별). 상위 N개만(호출 제한). graceful.
      const TOP = 12;
      await Promise.allSettled(
        ranked.slice(0, TOP).map(async (c) => {
          const netType =
            wallets[c.buyExchange]?.get(c.symbol)?.find((n) => n.withdrawEnabled)?.network ?? c.symbol;
          // 고정형(코인 정액) 또는 정률형(출금액의 %) 중 하나. 실패 시 둘 다 null.
          let feeCoin: number | null = null;
          let rate: number | null = null;
          try {
            if (c.buyExchange === 'bithumb') {
              const info = await bithumbClient.getWithdrawFeeInfo(c.symbol, netType);
              feeCoin = info?.feeCoin ?? null;
              rate = info?.rate ?? null;
            } else if (c.buyExchange === 'upbit') {
              // 업비트는 고정형(withdraw_fee)만 존재. 관리자 키 권한 없으면 401 → 미제공.
              const d: any = await upbit.service.getWithdrawChance(c.symbol, netType);
              const f = parseFloat(d?.currency?.withdraw_fee ?? '');
              feeCoin = Number.isFinite(f) ? f : null;
            }
          } catch {
            feeCoin = null; // 권한 없음(업비트 401 등)·미지원 — 미제공 처리
            rate = null;
          }
          // 리밸런싱 비용 = 누적 코인을 매수 거래소에서 출금할 때의 수수료.
          //  - 고정형: feeCoin × buyPrice (수량 무관)
          //  - 정률형: rate × 출금액 = rate × executableKrw (수량 비례 → notional 규모만큼 커짐)
          let rebalanceCostKrw: number | null = null;
          if (feeCoin != null && feeCoin >= 0) {
            c.rebalanceWithdrawFeeCoin = feeCoin;
            rebalanceCostKrw = feeCoin * c.buyPrice;
          } else if (rate != null && rate > 0) {
            c.rebalanceWithdrawRate = rate;
            rebalanceCostKrw = rate * c.executableKrw;
          }
          if (rebalanceCostKrw != null) {
            c.rebalanceCostKrw = Math.round(rebalanceCostKrw);
            c.sustainableNetKrw = Math.round(c.estimatedNetKrw - rebalanceCostKrw);
          }
        }),
      );
    } catch (err: any) {
      console.error('[InventoryArb] 후보 지갑상태/출금수수료 조회 실패:', err.message);
    }
    return ranked;
  }

  /**
   * 수동 1회 실거래 실행 (후보 화면 "즉시 실행" 버튼).
   * 클릭 시점 실시간 호가+잔고로 재검증 → 여전히 임계 이상일 때만 executeArb 1회.
   * @param maxKrw 이번 주문 상한 (서버 하드캡 MANUAL_MAX_KRW로 재차 제한)
   */
  async executeManual(userId: number, symbol: string, maxKrw: number, minSpreadBps: number = 30, sentinelSymbol: string = MANUAL_BOT_SYMBOL): Promise<ManualExecuteResult> {
    // 같은 코인을 다른 작업(재고 되돌림 등)이 주문 중이면 건너뜀 — 잔고 확인~주문 사이 재고 선점 방지
    if (!tryLockSymbol(userId, symbol)) return { executed: false, reason: '이미 실행 중입니다 (같은 코인 주문 진행 중)' };
    try {
      const cappedMaxKrw = Math.min(Number(maxKrw) || 0, MANUAL_MAX_KRW);
      if (cappedMaxKrw < MANUAL_MIN_ORDER_KRW) {
        return { executed: false, reason: `주문 규모가 최소주문(${MANUAL_MIN_ORDER_KRW}원) 미만` };
      }

      const upbit = await this.getUpbit(userId);
      const bithumbClient = await this.getBithumb(userId);
      // 재검증: 클릭 시점 실시간 호가 (스캔 스냅샷 아님)
      const [upbitBook, bithumbBook] = await Promise.all([
        fetchOrderbookDepth('upbit', symbol),
        fetchOrderbookDepth('bithumb', symbol),
      ]);
      if (!upbitBook || !bithumbBook) return { executed: false, reason: '호가 조회 실패' };

      const opp = detectOpportunity(upbitBook, bithumbBook, minSpreadBps);
      if (!opp || opp.spreadBps < minSpreadBps) {
        return { executed: false, reason: `현재 스프레드가 임계(${minSpreadBps}bp) 미만 — 기회 사라짐` };
      }

      const { sellCoinBalance: rawSellCoin, buyKrwBalance } = await this.fetchBalances({ symbol }, opp, upbit.service, bithumbClient);
      // 같은 거래소 그리드 봇이 방금 산 코인을 팔지 않도록 그리드 1회 주문분은 남긴다 (#149)
      const gridReserveKrw = await fetchGridReserveKrw(userId, opp.sellExchange, symbol, opp.sellPrice);
      const sellCoinBalance = tradeableAfterGridReserve(rawSellCoin, gridReserveKrw, opp.sellPrice);
      const feas = evaluateFeasibility({
        opp, minSpreadBps, anomalyMaxBps: MANUAL_ANOMALY_MAX_BPS, maxOrderKrw: cappedMaxKrw,
        dailyMaxKrw: null, dailyMaxCount: null, todayNotionalKrw: 0, todayCount: 0,
        sellCoinBalance, buyKrwBalance, buyFeeBps: 5,
        // 로밍(자동)은 KRW 안전마진 적용, 수동 UI는 전액 사용 허용(1)
        krwSafetyFactor: sentinelSymbol === ROAM_BOT_SYMBOL ? AUTO_KRW_SAFETY_FACTOR : 1,
      });
      if (!feas.ok) return { executed: false, reason: feas.reason };

      // record-before-fire (수동 sentinel 봇에 기록)
      const manualBot = await this.getOrCreateManualBot(userId, sentinelSymbol);
      const trade = await mainPrisma.inventoryArbTrade.create({
        data: {
          botId: manualBot.id, symbol, direction: opp.direction, qty: feas.qty,
          buyExchange: opp.buyExchange, buyPrice: opp.buyPrice, sellExchange: opp.sellExchange, sellPrice: opp.sellPrice,
          notionalKrw: feas.notionalKrw, status: 'detected', note: `수동실행 pre-fire spread=${opp.spreadBps}bp`,
        },
      });

      const { buyLeg, sellLeg } = this.buildLegs(opp, upbit.service, bithumbClient);
      const sellExchangeBestAsk = opp.sellExchange === 'upbit' ? upbitBook.ask : bithumbBook.ask;
      const result = await executeArb({
        buyLeg, sellLeg, symbol, qty: feas.qty,
        buyPrice: opp.buyPrice, sellPrice: opp.sellPrice, fallbackMode: 'market_flatten',
        flattenBuyRefPrice: sellExchangeBestAsk,
        protect: buildKrwProtect(opp.buyPrice, opp.sellPrice),
      });
      // persistResult에 실제 코인 심볼을 덮어쓴 봇 객체 전달 — flatten_failed 긴급 카톡/알림이
      // sentinel('__MANUAL__') 대신 실제 코인을 명시하도록. bot.id는 그대로라 FK/업데이트는 sentinel에 귀속.
      // 로밍 경로는 토글 OFF면 체결 카톡 생략 (긴급 카톡은 persistResult에서 항상 발송)
      const silentResult = sentinelSymbol === ROAM_BOT_SYMBOL && !isRoamKakaoEnabled();
      await this.persistResult({ ...manualBot, symbol }, trade.id, opp, feas, result, silentResult);

      const netKrw = result.kind === 'filled' || result.kind === 'partial_flattened' ? result.netKrw : undefined;
      const note = 'note' in result ? result.note : 'reason' in result ? result.reason : undefined;
      return {
        executed: true, kind: result.kind, symbol, direction: opp.direction,
        qty: feas.qty, notionalKrw: feas.notionalKrw, spreadBps: opp.spreadBps, netKrw, note,
      };
    } catch (err: any) {
      console.error(`[InventoryArb] 수동실행 ${symbol} 실패:`, err.message);
      return { executed: false, reason: err.message ?? '실행 오류' };
    } finally {
      unlockSymbol(userId, symbol);
    }
  }

  /** 수동 실행 기록용 sentinel 봇 (userId당 1개, enabled=false, 봇 목록에서 숨김) */
  private async getOrCreateManualBot(userId: number, sentinelSymbol: string = MANUAL_BOT_SYMBOL): Promise<{ id: number }> {
    const existing = await mainPrisma.inventoryArbBot.findFirst({ where: { userId, symbol: sentinelSymbol } });
    if (existing) return existing;
    return mainPrisma.inventoryArbBot.create({
      data: { userId, symbol: sentinelSymbol, maxOrderKrw: MANUAL_MAX_KRW, enabled: false, autoExecute: false },
    });
  }

  // ── 로밍 자동실행 (전 종목 후보 스캔 -> 자동 실행, 카톡 알림->실행 지연 제거) ──
  /** 30초 게이트 + 동시실행 가드. inventory-arb 에이전트의 scanOnce에서 호출됨. */
  async maybeRoam(): Promise<void> {
    const now = Date.now();
    if (roamInFlight || now - lastRoamAt < ROAM_INTERVAL_MS) return;
    roamInFlight = true;
    lastRoamAt = now;
    try {
      await this.roamOnce();
    } finally {
      roamInFlight = false;
    }
  }

  private async roamOnce(): Promise<void> {
    const cfg = await mainPrisma.arbRoamConfig.findFirst({ where: { enabled: true, killSwitch: false } });
    if (!cfg) return;

    // 일일 한도 (KST) - __ROAM__ sentinel 봇 거래 기준
    const roamBot = await this.getOrCreateManualBot(cfg.userId, ROAM_BOT_SYMBOL);
    const { todayCount, todayNetKrw } = await this.fetchTodayUsage(roamBot.id);
    if (cfg.dailyMaxCount != null && todayCount >= cfg.dailyMaxCount) return;
    if (cfg.dailyMaxLossKrw != null && todayNetKrw <= -cfg.dailyMaxLossKrw) {
      // 손실 한도 도달 - 로밍 자동 정지 + 카톡
      await mainPrisma.arbRoamConfig.update({ where: { id: cfg.id }, data: { enabled: false } });
      try {
        await kakaoNotifyService.sendToMe('⏸️ 로밍 아비 자동정지\n일일 손실 한도(₩' + cfg.dailyMaxLossKrw.toLocaleString() + ') 도달 (오늘 ' + Math.round(todayNetKrw).toLocaleString() + '원)');
      } catch { /* 무시 */ }
      return;
    }

    // 전 종목 후보 스캔 (보유 코인 기반) - 임계는 net% -> gross bps 환산
    const grossBps = netThresholdToGrossBps(cfg.minNetPct);
    const candidates = await this.scanCandidates(cfg.userId, grossBps);
    const picks = pickRoamCandidates(candidates, cfg, roamCooldownUntil, Date.now());
    if (picks.length === 0) return;

    const top = picks[0];
    if (!cfg.autoExecute) {
      // 반자동: 감지 카톡만 (심볼당 30분 스로틀). 토글 OFF면 무음
      if (!isRoamKakaoEnabled()) return;
      const last = roamNotifyAt.get(top.symbol) ?? 0;
      if (Date.now() - last > ROAM_NOTIFY_THROTTLE_MS) {
        roamNotifyAt.set(top.symbol, Date.now());
        try {
          await kakaoNotifyService.sendToMe(
            '🔎 로밍 아비 감지 (반자동) · ' + top.symbol + '\n순차익 ' + top.netPct.toFixed(2) + '% · 체결가능 ₩' + Math.round(top.executableKrw).toLocaleString() + '\n재고형 아비 페이지에서 즉시 실행 가능',
          );
        } catch { /* 무시 */ }
      }
      return;
    }

    // 완전자동: 1사이클 1건, 쿨다운 설정 후 실행 (record-before-fire는 executeManual 내부)
    roamCooldownUntil.set(top.symbol, Date.now() + cfg.cooldownSec * 1000);
    const result = await this.executeManual(cfg.userId, top.symbol, cfg.orderKrw, grossBps, ROAM_BOT_SYMBOL);
    try {
      if (result.executed && (result.kind === 'filled' || result.kind === 'partial_flattened')) {
        if (!isRoamKakaoEnabled()) return;
        const sign = (result.netKrw ?? 0) >= 0 ? '+' : '';
        await kakaoNotifyService.sendToMe(
          '⚡ 로밍 아비 체결 · ' + top.symbol + '\n순손익 ' + sign + '₩' + Math.round(result.netKrw ?? 0).toLocaleString() + ' (규모 ₩' + Math.round(result.notionalKrw ?? 0).toLocaleString() + ')\n오늘 ' + (todayCount + 1) + '건째',
        );
      } else if (result.executed && result.kind === 'flatten_failed') {
        // flatten_failed 긴급 알림은 persistResult 경로에서 발송됨 - 로밍은 안전하게 자동 정지
        await mainPrisma.arbRoamConfig.update({ where: { id: cfg.id }, data: { enabled: false, killSwitch: true } });
      } else if (!result.executed) {
        console.log('[InventoryArb] roam ' + top.symbol + ' 미실행: ' + result.reason);
      }
    } catch { /* 알림 실패 무시 */ }
  }

  // KRW 보유 잔고 캐시 (알림 사이클마다 재조회 방지, 60초)
  private krwHoldingsCache: { at: number; data: { upbit: Record<string, number>; bithumb: Record<string, number> } } | null = null;

  /**
   * 업비트/빗썸 available 잔고 맵 (60초 캐시). 알림 보유표시·기회통계에 사용.
   * fresh=true면 캐시를 건너뛰고 새로 조회 — 주문 수량 계산용 (재고 되돌림, #123)
   */
  async getKrwHoldings(userId: number, opts: { fresh?: boolean } = {}): Promise<{ upbit: Record<string, number>; bithumb: Record<string, number> }> {
    if (!opts.fresh && this.krwHoldingsCache && Date.now() - this.krwHoldingsCache.at < 60_000) return this.krwHoldingsCache.data;
    const upbit = await this.getUpbit(userId);
    const bithumbClient = await this.getBithumb(userId);
    const [upbitAccounts, bithumbBalances] = await Promise.all([
      upbit.service.getAccounts(),
      bithumbClient.getBalances(),
    ]);
    const u: Record<string, number> = {};
    for (const a of upbitAccounts as any[]) u[a.currency] = Number(a.balance ?? 0);
    const b: Record<string, number> = {};
    for (const [k, v] of Object.entries(bithumbBalances)) b[k] = (v as any).available ?? 0;
    const data = { upbit: u, bithumb: b };
    this.krwHoldingsCache = { at: Date.now(), data };
    return data;
  }

  /** 기회 빈도 통계 (기본 30일, KRW feasible) — 심볼별 건수/평균/최대 갭/주방향 + 보유 여부 */
  async getOpportunityStats(userId: number, days: number = 30): Promise<Array<{
    symbol: string; count: number; avgSpreadPct: number; maxSpreadPct: number;
    mainDirection: string; lastDetectedAt: Date;
    upbitBalance: number; bithumbBalance: number; roamable: boolean;
  }>> {
    const since = new Date(Date.now() - days * 24 * 3600 * 1000);
    const rows = await mainPrisma.multiArbOpportunity.findMany({
      where: { currencyZone: 'KRW', feasibility: 'feasible', detectedAt: { gte: since } },
      select: { symbol: true, spreadPct: true, buyExchange: true, sellExchange: true, detectedAt: true },
    });
    const holdings = await this.getKrwHoldings(userId).catch(() => ({ upbit: {}, bithumb: {} } as { upbit: Record<string, number>; bithumb: Record<string, number> }));
    const by = new Map<string, { count: number; sum: number; max: number; dirs: Map<string, number>; last: Date }>();
    for (const r of rows) {
      let e = by.get(r.symbol);
      if (!e) { e = { count: 0, sum: 0, max: 0, dirs: new Map(), last: r.detectedAt }; by.set(r.symbol, e); }
      e.count++; e.sum += r.spreadPct; e.max = Math.max(e.max, r.spreadPct);
      if (r.detectedAt > e.last) e.last = r.detectedAt;
      const d = `${r.buyExchange}→${r.sellExchange}`;
      e.dirs.set(d, (e.dirs.get(d) ?? 0) + 1);
    }
    const out = [...by.entries()].map(([symbol, e]) => {
      const mainDirection = [...e.dirs.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const upbitBalance = holdings.upbit[symbol] ?? 0;
      const bithumbBalance = holdings.bithumb[symbol] ?? 0;
      // 주방향 매도측에 재고가 있으면 로밍이 잡을 수 있음
      const sellEx = mainDirection.split('→')[1];
      const sellBal = sellEx === 'upbit' ? upbitBalance : bithumbBalance;
      return {
        symbol, count: e.count,
        avgSpreadPct: e.sum / e.count, maxSpreadPct: e.max,
        mainDirection, lastDetectedAt: e.last,
        upbitBalance, bithumbBalance, roamable: sellBal > 0,
      };
    });
    out.sort((a, b) => b.count - a.count);
    return out.slice(0, 30);
  }

  /** 로밍 상태 조회 (관리자 UI) - 설정 + 오늘 실적 + 최근 체결 */
  async getRoamStatus(userId: number): Promise<{
    config: any | null;
    todayCount: number;
    todayNetKrw: number;
    recentTrades: any[];
  }> {
    const cfg = await mainPrisma.arbRoamConfig.findUnique({ where: { userId } });
    const roamBot = await mainPrisma.inventoryArbBot.findFirst({ where: { userId, symbol: ROAM_BOT_SYMBOL } });
    if (!roamBot) return { config: cfg, todayCount: 0, todayNetKrw: 0, recentTrades: [] };
    const { todayCount, todayNetKrw } = await this.fetchTodayUsage(roamBot.id);
    const recentTrades = await mainPrisma.inventoryArbTrade.findMany({
      where: { botId: roamBot.id },
      orderBy: { id: 'desc' },
      take: 10,
    });
    return { config: cfg, todayCount, todayNetKrw, recentTrades };
  }

  /** 로밍(__ROAM__) 전체 체결 이력 페이지네이션 (최근순). page 1-base, limit 1~100. */
  async getRoamTradesPage(userId: number, page: number, limit: number): Promise<{
    trades: any[]; total: number; page: number; limit: number;
  }> {
    const roamBot = await mainPrisma.inventoryArbBot.findFirst({ where: { userId, symbol: ROAM_BOT_SYMBOL } });
    if (!roamBot) return { trades: [], total: 0, page, limit };
    const [trades, total] = await Promise.all([
      mainPrisma.inventoryArbTrade.findMany({
        where: { botId: roamBot.id },
        orderBy: { id: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      mainPrisma.inventoryArbTrade.count({ where: { botId: roamBot.id } }),
    ]);
    return { trades, total, page, limit };
  }

  private async processBot(bot: any): Promise<void> {
    // 1. 인증 클라이언트(주문·잔고용) 확보 + 다단계 호가(공개 REST, depth-aware 사이징용) 조회
    const upbit = await this.getUpbit(bot.userId);
    const bithumbClient = await this.getBithumb(bot.userId);
    const [upbitBook, bithumbBook] = await Promise.all([
      fetchOrderbookDepth('upbit', bot.symbol),
      fetchOrderbookDepth('bithumb', bot.symbol),
    ]);
    if (!upbitBook || !bithumbBook) return;

    // (통일) 임계값은 순차익(net) % — gross bps로 환산해 detector/gate에 전달
    const grossThresholdBps = netThresholdToGrossBps(bot.thresholdPct);

    // 2. 감지 (net 임계 = gross 임계로 환산 — 수수료 뺀 순차익이 thresholdPct% 이상일 때만)
    const opp = detectOpportunity(upbitBook, bithumbBook, grossThresholdBps);
    if (!opp) return;

    // 3. 잔고 조회 (게이트 사이징용 — 매도측 코인, 매수측 KRW)
    const { sellCoinBalance, buyKrwBalance } =
      await this.fetchBalances(bot, opp, upbit.service, bithumbClient);
    // 3.5 재고 안정화: 매도측 코인의 최근 inventoryStableSec 창 **최소 잔고**만 거래 상한으로 사용
    //     (그리드가 방금 채운 신선분 제외 → 경합 방지). 매도 거래소별로 추적(방향 전환 시 리셋 방지).
    const stableSellCoin = stableTradeableAmount(`krw:${bot.id}:${opp.sellExchange}`, sellCoinBalance, bot.inventoryStableSec);

    // 4. 오늘 집행량 (건수 + 순손익) — (통일) 일일 손실 한도는 USDT 봇과 동일하게 사전 체크
    const { todayCount, todayNetKrw } = await this.fetchTodayUsage(bot.id);
    if (bot.dailyMaxCount != null && todayCount >= bot.dailyMaxCount) {
      console.log(`[InventoryArb] bot ${bot.id} 일일 건수 한도(${todayCount}/${bot.dailyMaxCount}) — skip`);
      return;
    }
    if (bot.dailyMaxLossKrw != null && todayNetKrw <= -bot.dailyMaxLossKrw) {
      console.log(`[InventoryArb] bot ${bot.id} 일일 손실 한도(${todayNetKrw}/${-bot.dailyMaxLossKrw}) — skip`);
      return;
    }

    // 5. 게이트 (규모=orderKrw 고정, 매도측 재고엔 안정 재고량을 전달 → 거래량 캡)
    const feas = evaluateFeasibility({
      opp, minSpreadBps: grossThresholdBps, anomalyMaxBps: bot.anomalyMaxBps,
      maxOrderKrw: bot.orderKrw, dailyMaxKrw: null, dailyMaxCount: bot.dailyMaxCount,
      todayNotionalKrw: 0, todayCount, sellCoinBalance: stableSellCoin, buyKrwBalance, buyFeeBps: bot.buyFeeBps,
      krwSafetyFactor: AUTO_KRW_SAFETY_FACTOR, // 매수측 KRW 안전마진 — 한쪽체결 방지
    });
    if (!feas.ok) {
      console.log(`[InventoryArb] bot ${bot.id} gate: ${feas.reason}`);
      return;
    }

    // 6. 실행 여부 결정
    const decision = decideAction(bot);
    if (decision.action === 'notify') {
      await this.notifyOpportunity(bot, opp, feas);
      await this.recordDetected(bot, opp, feas);
      return;
    }

    // 7. record-before-fire
    const trade = await mainPrisma.inventoryArbTrade.create({
      data: {
        botId: bot.id, symbol: bot.symbol, direction: opp.direction, qty: feas.qty,
        buyExchange: opp.buyExchange, buyPrice: opp.buyPrice,
        sellExchange: opp.sellExchange, sellPrice: opp.sellPrice,
        notionalKrw: feas.notionalKrw, status: 'detected', note: `pre-fire spread=${opp.spreadBps}bp`,
      },
    });

    // 8. ExchangeLeg 매핑
    const { buyLeg, sellLeg } = this.buildLegs(opp, upbit.service, bithumbClient);

    // 9. 실행 (flatten 가능 여부는 executor가 실제 주문 결과로 판정 — 사전 잔고 전달 불필요)
    //    flattenBuyRefPrice = 매도 거래소 최우선 ask (net-short flatten 되사기 예산 기준, depth 무관하게 안정)
    const sellExchangeBestAsk = opp.sellExchange === 'upbit' ? upbitBook.ask : bithumbBook.ask;
    const result = await executeArb({
      buyLeg, sellLeg, symbol: bot.symbol, qty: feas.qty,
      buyPrice: opp.buyPrice, sellPrice: opp.sellPrice, fallbackMode: bot.fallbackMode,
      flattenBuyRefPrice: sellExchangeBestAsk,
      protect: buildKrwProtect(opp.buyPrice, opp.sellPrice),
    });

    // 10. 결과 기록 + 후처리
    await this.persistResult(bot, trade.id, opp, feas, result);
  }

  /**
   * 실시간 상태 조회 (read-only, 주문 없음) — 관리자 UI 대시보드용. USDT 봇 getLiveStatus와 동일 개념.
   * processBot과 동일하게 호가·잔고·순차익·판정을 계산하되 executeArb는 호출하지 않는다.
   */
  async getLiveStatus(bot: any): Promise<any> {
    const base = {
      symbol: bot.symbol, thresholdPct: bot.thresholdPct,
      autoExecute: bot.autoExecute, enabled: bot.enabled, killSwitch: bot.killSwitch,
      fetchedAt: new Date().toISOString(),
    };
    const zeros = {
      upbitBid: 0, upbitAsk: 0, bithumbBid: 0, bithumbAsk: 0, bestGrossBps: 0,
      netSpreadPct: 0, depthOk: false, qty: null, notionalKrw: null, direction: null,
      buyExchange: null, sellExchange: null, buyPrice: 0, sellPrice: 0,
      upbitCoin: 0, upbitKrw: 0, bithumbCoin: 0, bithumbKrw: 0,
    };
    try {
      const upbit = await this.getUpbit(bot.userId);
      const bithumbClient = await this.getBithumb(bot.userId);
      const [upbitBook, bithumbBook] = await Promise.all([
        fetchOrderbookDepth('upbit', bot.symbol),
        fetchOrderbookDepth('bithumb', bot.symbol),
      ]);
      if (!upbitBook || !bithumbBook) {
        return { ...base, ...zeros, decision: 'depth_unavailable', error: '호가 조회 실패' };
      }
      // 잔고(4종) — 표시용
      const upbitAccounts = await upbit.service.getAccounts().catch(() => [] as any[]);
      const upbitBal = (cur: string) => Number(upbitAccounts.find((a: any) => a.currency === cur)?.balance ?? 0);
      const bithumbBalances = await bithumbClient.getBalances().catch(() => ({} as Record<string, { available: number }>));
      const bithumbBal = (cur: string) => bithumbBalances[cur]?.available ?? 0;

      // raw 최우선호가 크로스 스프레드(양방향, gross bps)
      const bpsBuyUpbit = upbitBook.ask > 0 ? ((bithumbBook.bid - upbitBook.ask) / upbitBook.ask) * 10000 : -Infinity;
      const bpsBuyBithumb = bithumbBook.ask > 0 ? ((upbitBook.bid - bithumbBook.ask) / bithumbBook.ask) * 10000 : -Infinity;
      const bestGrossBps = Math.max(bpsBuyUpbit, bpsBuyBithumb);
      const netBps = bestGrossBps - KRW_ROUNDTRIP_FEE_BPS; // 순차익 bps
      const bestDir = bpsBuyUpbit >= bpsBuyBithumb ? 'buy_upbit_sell_bithumb' : 'buy_bithumb_sell_upbit';

      // 실제 게이트 (processBot과 동일: net 임계 → gross 환산)
      const grossThresholdBps = netThresholdToGrossBps(bot.thresholdPct);
      const opp = detectOpportunity(upbitBook, bithumbBook, grossThresholdBps);

      let decision = 'net_spread_below_threshold';
      let qty: number | null = null;
      let notionalKrw: number | null = null;
      let direction: string | null = null;
      let buyExchange: string | null = null;
      let sellExchange: string | null = null;
      let buyPrice = 0, sellPrice = 0;

      if (bot.killSwitch) {
        decision = 'kill_switch';
      } else if (opp) {
        direction = opp.direction; buyExchange = opp.buyExchange; sellExchange = opp.sellExchange;
        buyPrice = opp.buyPrice; sellPrice = opp.sellPrice;
        const { sellCoinBalance, buyKrwBalance } = await this.fetchBalances(bot, opp, upbit.service, bithumbClient);
        const { todayCount, todayNetKrw } = await this.fetchTodayUsage(bot.id);
        if (bot.dailyMaxCount != null && todayCount >= bot.dailyMaxCount) decision = 'daily_count_limit';
        else if (bot.dailyMaxLossKrw != null && todayNetKrw <= -bot.dailyMaxLossKrw) decision = 'daily_loss_limit';
        else {
          // 실행 판정과 동일하게 매도측 안정 재고량으로 캡(read-only peek)
          const stableSellCoin = bot.enabled
            ? peekStableAmount(`krw:${bot.id}:${opp.sellExchange}`, bot.inventoryStableSec, sellCoinBalance)
            : sellCoinBalance;
          const feas = evaluateFeasibility({
            opp, minSpreadBps: grossThresholdBps, anomalyMaxBps: bot.anomalyMaxBps,
            maxOrderKrw: bot.orderKrw, dailyMaxKrw: null, dailyMaxCount: bot.dailyMaxCount,
            todayNotionalKrw: 0, todayCount, sellCoinBalance: stableSellCoin, buyKrwBalance, buyFeeBps: bot.buyFeeBps,
            krwSafetyFactor: AUTO_KRW_SAFETY_FACTOR, // 매수측 KRW 안전마진 — 한쪽체결 방지
          });
          if (!feas.ok) decision = feas.reason ?? 'gate_blocked';
          else {
            qty = feas.qty; notionalKrw = feas.notionalKrw;
            decision = bot.autoExecute ? 'ready' : 'detected_semi';
          }
        }
      }

      return {
        ...base,
        upbitBid: upbitBook.bid, upbitAsk: upbitBook.ask, bithumbBid: bithumbBook.bid, bithumbAsk: bithumbBook.ask,
        bestGrossBps: Number.isFinite(bestGrossBps) ? bestGrossBps : 0,
        netSpreadPct: Number.isFinite(netBps) ? netBps / 100 : 0, // 순차익 % (USDT 봇과 동일 필드)
        bestDirection: bestDir,
        depthOk: opp != null,
        qty, notionalKrw, direction, buyExchange, sellExchange, buyPrice, sellPrice,
        upbitCoin: upbitBal(bot.symbol), upbitKrw: upbitBal('KRW'),
        bithumbCoin: bithumbBal(bot.symbol), bithumbKrw: bithumbBal('KRW'),
        decision,
      };
    } catch (err: any) {
      return { ...base, ...zeros, decision: 'error', error: err?.message ?? String(err) };
    }
  }

  private async persistResult(bot: any, tradeId: number, opp: SpreadOpportunity, feas: any, result: ExecutorResult, silentResult = false): Promise<void> {
    const now = new Date();
    const base = { status: result.kind, executedAt: now };
    if (result.kind === 'filled' || result.kind === 'partial_flattened') {
      // grossKrw는 flatten leg까지 반영해 net과 일관되게(gross - fee = net) 기록
      const gross = result.netKrw + result.feeKrw;
      await mainPrisma.inventoryArbTrade.update({
        where: { id: tradeId },
        data: { ...base, grossKrw: +gross.toFixed(4), feeKrw: +result.feeKrw.toFixed(4), netKrw: +result.netKrw.toFixed(4), note: result.note },
      });
      if (!silentResult) await this.notifyResult(bot, opp, result);
    } else if (result.kind === 'flatten_failed') {
      // 터미널: killSwitch ON + 봇 정지 + 긴급 카톡. 재시도 금지.
      // 각 부수효과를 독립 try/catch로 실행 — DB 오류가 정지/알림을 서로 삼키지 않도록(안전망 보장).
      // 순서: 정지(killSwitch) → 알림(카톡) → 기록(trade). 앞 단계 실패가 뒤 단계를 막지 않음.
      try {
        await mainPrisma.inventoryArbBot.update({ where: { id: bot.id }, data: { killSwitch: true, enabled: false } });
      } catch (e: any) {
        console.error(`[InventoryArb] bot ${bot.id} killSwitch 설정 실패:`, e.message);
      }
      try {
        await kakaoNotifyService.sendToMe(buildEmergencyMessage(bot.symbol, result.imbalanceQty, result.note));
      } catch (e: any) {
        console.error(`[InventoryArb] bot ${bot.id} 긴급 카톡 발송 실패:`, e.message);
      }
      try {
        await mainPrisma.inventoryArbTrade.update({ where: { id: tradeId }, data: { ...base, note: result.note } });
      } catch (e: any) {
        console.error(`[InventoryArb] bot ${bot.id} trade#${tradeId} 기록 실패:`, e.message);
      }
    } else {
      // partial_hold | failed
      await mainPrisma.inventoryArbTrade.update({ where: { id: tradeId }, data: { ...base, note: result.kind === 'partial_hold' ? result.note : result.reason } });
    }
  }

  // ── 아래 헬퍼는 maker-taker-simulator-agent.ts 패턴을 그대로 따른다 ──
  private async getUpbit(userId: number): Promise<UpbitBundle> {
    return this.upbitClients.get(
      `upbit:${userId}`,
      () => mainPrisma.credential.findFirst({ where: { userId, exchange: 'upbit' } }),
      (cred) => {
        const creds = { accessKey: decrypt(cred.apiKey), secretKey: decrypt(cred.secretKey) };
        // UpbitClient(오더북/잔고 조회용)와 UpbitService(ExchangeLeg 실주문용)를 같은 자격증명으로 각각 생성.
        // UpbitClient 내부에 UpbitService가 있으나 private이라 재사용 불가 — 둘 다 상태 없는 HTTP 클라이언트라 무해.
        return { client: new UpbitClient(creds), service: new UpbitService(creds) };
      },
    );
  }

  private async getBithumb(userId: number): Promise<BithumbClient> {
    return this.bithumbClients.get(
      `bithumb:${userId}`,
      () => mainPrisma.credential.findFirst({ where: { userId, exchange: 'bithumb' } }),
      (cred) => new BithumbClient({ accessKey: decrypt(cred.apiKey), secretKey: decrypt(cred.secretKey) }),
    );
  }

  private buildLegs(opp: SpreadOpportunity, upbit: UpbitService, bithumb: BithumbClient): { buyLeg: ExchangeLeg; sellLeg: ExchangeLeg } {
    const upbitLeg = new UpbitLeg(upbit);
    const bithumbLeg = new BithumbLeg(bithumb);
    return opp.buyExchange === 'upbit'
      ? { buyLeg: upbitLeg, sellLeg: bithumbLeg }
      : { buyLeg: bithumbLeg, sellLeg: upbitLeg };
  }

  private async fetchBalances(bot: any, opp: SpreadOpportunity, upbit: UpbitService, bithumb: BithumbClient):
    Promise<{ sellCoinBalance: number; buyKrwBalance: number }> {
    // 게이트 사이징용 잔고만 조회. flatten 잔고는 executor가 실제 주문 결과로 판정하므로 불필요.
    // 업비트: getAccounts() → {currency, balance}; 빗썸: getBalances() → {available}
    const upbitAccounts = await upbit.getAccounts(); // any[]
    const upbitBal = (cur: string) => Number(upbitAccounts.find((a: any) => a.currency === cur)?.balance ?? 0);
    const bithumbBalances = await bithumb.getBalances(); // Record<string,{available}>
    const bithumbBal = (cur: string) => bithumbBalances[cur]?.available ?? 0;

    const coinOf = (ex: ExchangeName, type: 'coin' | 'krw') =>
      ex === 'upbit'
        ? (type === 'coin' ? upbitBal(bot.symbol) : upbitBal('KRW'))
        : (type === 'coin' ? bithumbBal(bot.symbol) : bithumbBal('KRW'));

    return {
      sellCoinBalance: coinOf(opp.sellExchange, 'coin'), // 매도측 코인 재고 (매도 사이징)
      buyKrwBalance: coinOf(opp.buyExchange, 'krw'), // 매수측 KRW (매수 사이징)
    };
  }

  private async fetchTodayUsage(botId: number): Promise<{ todayNotionalKrw: number; todayCount: number; todayNetKrw: number }> {
    // 일일 한도 창은 KST 자정 기준으로 명시 계산 — 컨테이너 TZ가 UTC여도 안전(서버시계 의존 금지).
    const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
    const kstNow = new Date(Date.now() + KST_OFFSET_MS);
    kstNow.setUTCHours(0, 0, 0, 0); // KST 시프트 시계에서 자정
    const start = new Date(kstNow.getTime() - KST_OFFSET_MS); // 실제 UTC instant로 환산
    const rows = await mainPrisma.inventoryArbTrade.findMany({
      where: { botId, executedAt: { gte: start }, status: { in: ['filled', 'partial_flattened'] } },
      select: { notionalKrw: true, netKrw: true },
    });
    return {
      todayNotionalKrw: rows.reduce((s, r) => s + r.notionalKrw, 0),
      todayCount: rows.length,
      todayNetKrw: rows.reduce((s, r) => s + r.netKrw, 0),
    };
  }

  private async recordDetected(bot: any, opp: SpreadOpportunity, feas: any): Promise<void> {
    await mainPrisma.inventoryArbTrade.create({
      data: {
        botId: bot.id, symbol: bot.symbol, direction: opp.direction, qty: feas.qty,
        buyExchange: opp.buyExchange, buyPrice: opp.buyPrice, sellExchange: opp.sellExchange, sellPrice: opp.sellPrice,
        notionalKrw: feas.notionalKrw, status: 'detected', note: `반자동 감지 spread=${opp.spreadBps}bp (미실행)`,
      },
    });
  }

  private async notifyOpportunity(bot: any, opp: SpreadOpportunity, feas: any): Promise<void> {
    const msg = `🔔 재고형 아비 기회 · ${bot.symbol}\n방향: ${opp.direction}\n스프레드: ${opp.spreadBps}bp\n예상 물량: ${feas.qty} (≈${Math.round(feas.notionalKrw)} KRW)\n※ 반자동 모드 — 실행 안 함`;
    try { await kakaoNotifyService.sendToMe(msg); } catch (e: any) { console.error('[InventoryArb] 카톡 실패:', e.message); }
  }

  private async notifyResult(bot: any, opp: SpreadOpportunity, result: ExecutorResult): Promise<void> {
    if (result.kind !== 'filled' && result.kind !== 'partial_flattened') return;
    const tag = result.kind === 'partial_flattened' ? '⚠️부분체결→flatten' : '✅체결';
    const msg = `${tag} 재고형 아비 · ${bot.symbol}\n${opp.direction} netKrw=${result.netKrw}\n${result.note}`;
    try { await kakaoNotifyService.sendToMe(msg); } catch (e: any) { console.error('[InventoryArb] 카톡 실패:', e.message); }
  }
}

export const inventoryArbService = new InventoryArbService();
