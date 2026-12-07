/**
 * 거래소 키 교체를 따라가는 클라이언트 캐시.
 *
 * 예전엔 userId별 Map에 클라이언트를 한 번 만들고 다시 읽지 않아, 키를 교체해도 컨테이너를
 * 재시작하기 전까지 만료된 옛 키를 계속 썼다(2026-11-29 업비트 키 만료 → 로밍·되돌림 9일 정지, #135).
 * 이제 recheckMs마다 credential을 다시 읽어 updatedAt이 바뀌었으면 클라이언트를 새로 만든다.
 * 재확인 중 DB 오류는 기존 클라이언트로 버틴다(DB 순간 끊김으로 거래를 멈추지 않음).
 */
interface Entry<T> {
  stamp: number;
  checkedAt: number;
  value: T;
}

export class CredentialBoundCache<T> {
  private entries = new Map<string, Entry<T>>();

  constructor(
    private readonly recheckMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  async get<C extends { updatedAt: Date }>(
    key: string,
    load: () => Promise<C | null>,
    build: (cred: C) => T,
  ): Promise<T> {
    const entry = this.entries.get(key);
    const at = this.now();
    if (entry && at - entry.checkedAt < this.recheckMs) return entry.value;

    let cred: C | null;
    try {
      cred = await load();
    } catch (e) {
      if (entry) return entry.value;
      throw e;
    }
    if (!cred) {
      this.entries.delete(key);
      throw new Error(`credential not found: ${key}`);
    }

    const stamp = cred.updatedAt.getTime();
    const value = entry && entry.stamp === stamp ? entry.value : build(cred);
    this.entries.set(key, { stamp, checkedAt: at, value });
    return value;
  }
}
