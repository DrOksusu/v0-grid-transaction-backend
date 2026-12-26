import mainPrisma from '../../config/database';
import { config } from '../../config/env';
import { decrypt } from '../../utils/encryption';
import { UpbitService } from '../upbit.service';
import { BithumbClient } from '../exchange/bithumb-client';
import { UpbitLeg, BithumbLeg, type ExchangeLeg } from '../exchange-leg';
import { fetchOrderbookDepth, fetchUpbitDepthBatch } from '../inventory-arb/orderbook-depth';
import { inventoryArbService } from '../inventory-arb.service';
import { tryLockSymbol, unlockSymbol } from '../inventory-arb/symbol-lock';
import { fetchGridReserveKrw, tradeableAfterGridReserve } from '../inventory-arb/grid-reserve';
import { CredentialBoundCache } from '../inventory-arb/credential-cache';
import { selectReclaimTargets } from './target-selector';
import { shouldReclaim, RECLAIM_FEE_BPS } from './net';
import { computeReclaimQty } from './sizing';
import { checkReclaimGate } from './gate';
import { executeReclaim } from './executor';

const UPBIT_BUY_FEE_BPS = 5;
const MIN_ORDER_KRW = 5000;
const KST = 9 * 3600 * 1000;

function kstDayStart(): Date {
  const n = new Date(Date.now() + KST);
  n.setUTCHours(0, 0, 0, 0);
  return new Date(n.getTime() - KST);
}

class ReclaimService {
  private upbitLegs = new CredentialBoundCache<ExchangeLeg>();
  private bithumbLegs = new CredentialBoundCache<ExchangeLeg>();
  private upbitMarketsCache: { at: number; set: Set<string> } | null = null;

  private async adminUserId(): Promise<number | null> {
    if (!config.adminEmail) return null;
    const u = await mainPrisma.user.findFirst({ where: { email: config.adminEmail }, select: { id: true } });
    return u?.id ?? null;
  }

  private async getLegs(userId: number): Promise<{ upbit: ExchangeLeg; bithumb: ExchangeLeg }> {
    const upbit = await this.upbitLegs.get(
      `upbit:${userId}`,
      () => mainPrisma.credential.findFirst({ where: { userId, exchange: 'upbit' } }),
      (c) => new UpbitLeg(new UpbitService({ accessKey: decrypt(c.apiKey), secretKey: decrypt(c.secretKey) })),
    );
    const bithumb = await this.bithumbLegs.get(
      `bithumb:${userId}`,
      () => mainPrisma.credential.findFirst({ where: { userId, exchange: 'bithumb' } }),
      (c) => new BithumbLeg(new BithumbClient({ accessKey: decrypt(c.apiKey), secretKey: decrypt(c.secretKey) })),
    );
    return { upbit, bithumb };
  }

  private async upbitMarkets(): Promise<Set<string>> {
    if (this.upbitMarketsCache && Date.now() - this.upbitMarketsCache.at < 3600_000) return this.upbitMarketsCache.set;
    const r = await fetch('https://api.upbit.com/v1/market/all');
    const arr = await r.json();
    const set = new Set<string>((arr as any[]).filter((m) => String(m.market).startsWith('KRW-')).map((m) => String(m.market).slice(4)));
    this.upbitMarketsCache = { at: Date.now(), set };
    return set;
  }

  async getConfig(userId: number) {
    return mainPrisma.arbReclaimConfig.upsert({ where: { userId }, update: {}, create: { userId } });
  }

  async putConfig(userId: number, data: Record<string, any>) {
    return mainPrisma.arbReclaimConfig.upsert({ where: { userId }, update: data, create: { userId, ...data } });
  }

  private async todayUsage(userId: number) {
    const rows = await mainPrisma.arbReclaimTrade.findMany({
      where: { userId, createdAt: { gte: kstDayStart() }, status: { in: ['filled', 'partial'] } },
      select: { qty: true, upbitBuyPrice: true, sellFilled: true, buyFilled: true },
    });
    const count = rows.length;
    const notionalKrw = rows.reduce((s, r) => s + r.qty * r.upbitBuyPrice, 0);
    const imbalanceKrw = rows.reduce((s, r) => s + Math.abs(r.sellFilled - r.buyFilled) * r.upbitBuyPrice, 0);
    return { count, notionalKrw, imbalanceKrw };
  }

  /**
   * 되돌림 대상 자격: 재고형 아비(로밍/수동/봇)로 '빗썸 매수 + 업비트 매도'(buy_bithumb_sell_upbit)가
   * 체결된 적 있는 코인 심볼만. 이 방향이 빗썸에 코인을 쌓으므로, 그렇게 쌓인 재고만 업비트로 되돌린다.
   * (다른 이유로 빗썸에 보유한 코인은 되돌림 대상에서 제외)
   */
  private async arbAcquiredSymbols(userId: number): Promise<Set<string>> {
    const bots = await mainPrisma.inventoryArbBot.findMany({ where: { userId }, select: { id: true } });
    const botIds = bots.map((b) => b.id);
    if (botIds.length === 0) return new Set();
    const rows = await mainPrisma.inventoryArbTrade.findMany({
      where: {
        botId: { in: botIds },
        direction: 'buy_bithumb_sell_upbit',
        status: { in: ['filled', 'partial_flattened', 'partial_hold'] },
      },
      select: { symbol: true },
      distinct: ['symbol'],
    });
    return new Set(rows.map((r) => r.symbol));
  }

  /** 에이전트가 주기 호출. 게이트 통과 시 대상 스캔 → 순차익≥임계 → 사이징 → 집행 → 기록. */
  async scanOnce(): Promise<void> {
    const userId = await this.adminUserId();
    if (userId == null) return;
    const cfg = await this.getConfig(userId);
    const usage = await this.todayUsage(userId);
    const gate = checkReclaimGate({
      enabled: cfg.enabled, killSwitch: cfg.killSwitch,
      todayCount: usage.count, dailyMaxCount: cfg.dailyMaxCount,
      todayNotionalKrw: usage.notionalKrw, dailyMaxKrw: cfg.dailyMaxKrw,
      imbalanceKrw: usage.imbalanceKrw, imbalanceCapKrw: cfg.imbalanceCapKrw,
    });
    if (!gate.ok) {
      if (gate.reason === 'imbalanceCap') console.warn('[Reclaim] 불균형 한도 — 스캔 정지');
      return;
    }

    const holdings = await inventoryArbService.getKrwHoldings(userId);
    const markets = await this.upbitMarkets();
    const eligibleSymbols = await this.arbAcquiredSymbols(userId); // 재고형 아비로 빗썸 매수된 코인만
    // 대상 선별 (출금수수료율은 별도 캐시 로직 — 초기엔 빈 객체로 두어 미확인=포함, 후속 캐시 채움)
    const targets = selectReclaimTargets({
      holdings: holdings.bithumb, upbitMarkets: markets, withdrawFeePct: {},
      thresholdPct: cfg.withdrawFeePctThreshold, excludeMajors: cfg.excludeMajors,
      eligibleSymbols,
    });
    if (targets.length === 0) return;

    const legs = await this.getLegs(userId);
    const upbitDepth = await fetchUpbitDepthBatch(targets);
    for (const sym of targets) {
      // 로밍·수동 실행이 같은 코인을 주문 중이면 이번 사이클은 건너뜀 (#123 — 같은 빗썸 재고 동시 매도)
      if (!tryLockSymbol(userId, sym)) continue;
      try {
        const upBatch = upbitDepth.get(sym);
        const bt = await fetchOrderbookDepth('bithumb', sym);
        if (!upBatch || !bt) continue;
        if (!shouldReclaim(bt.bid, upBatch.ask, cfg.minNetPct, RECLAIM_FEE_BPS)) continue;
        // 수량은 잠금 후 최신 잔고로 — 60초 캐시는 방금 다른 작업이 바꾼 재고를 모른다
        const fresh = await inventoryArbService.getKrwHoldings(userId, { fresh: true });
        // 묶음 조회 호가는 앞 종목 처리·잔고 조회 동안 낡는다 → 발주 직전 재조회 값으로 판단·주문 (#145)
        const up = await fetchOrderbookDepth('upbit', sym);
        if (!up || !shouldReclaim(bt.bid, up.ask, cfg.minNetPct, RECLAIM_FEE_BPS)) continue;
        // 빗썸 그리드 봇이 방금 산 코인을 팔지 않도록 그리드 1회 주문분은 남긴다 (#149)
        const gridReserveKrw = await fetchGridReserveKrw(userId, 'bithumb', sym, bt.bid);
        const qty = computeReclaimQty({
          bithumbBidQty: bt.bidQty, upbitAskQty: up.askQty,
          bithumbHolding: tradeableAfterGridReserve(fresh.bithumb[sym] ?? 0, gridReserveKrw, bt.bid), upbitKrw: fresh.upbit['KRW'] ?? 0,
          upbitAsk: up.ask, maxOrderKrw: cfg.maxOrderKrw, feeBps: UPBIT_BUY_FEE_BPS,
        });
        if (qty * up.ask < MIN_ORDER_KRW) continue;
        // minNetPct<0이면 그 절댓값만큼(bps) 손실을 허용해 전량 되돌림(net 음수 가능). ≥0이면 0=net≥0.
        const maxLossBps = Math.max(0, -cfg.minNetPct * 100);
        const r = await executeReclaim({ bithumbLeg: legs.bithumb, upbitLeg: legs.upbit, symbol: sym, qty, bithumbBid: bt.bid, upbitAsk: up.ask, buyFeeBps: UPBIT_BUY_FEE_BPS, maxLossBps });
        await mainPrisma.arbReclaimTrade.create({
          data: {
            userId, symbol: sym, qty, bithumbSellPrice: bt.bid, upbitBuyPrice: up.ask,
            sellFilled: r.sellFilled, buyFilled: r.buyFilled,
            grossKrw: Math.round(r.netKrw + r.feeKrw), feeKrw: Math.round(r.feeKrw), netKrw: Math.round(r.netKrw),
            status: r.status, note: r.note,
          },
        });
        console.log(`[Reclaim] ${sym} ${r.status} net ${Math.round(r.netKrw)} (${r.note})`);
      } catch (e: any) {
        console.error(`[Reclaim] ${sym} 실패:`, e?.message);
      } finally {
        unlockSymbol(userId, sym);
      }
    }
  }

  async getStatus(userId: number) {
    const cfg = await this.getConfig(userId);
    const usage = await this.todayUsage(userId);
    const recent = await mainPrisma.arbReclaimTrade.findMany({ where: { userId }, orderBy: { id: 'desc' }, take: 10 });
    return { config: cfg, today: usage, recentTrades: recent };
  }
}

export const reclaimService = new ReclaimService();
