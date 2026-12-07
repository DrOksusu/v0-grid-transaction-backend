import { CredentialBoundCache } from '../../../src/services/inventory-arb/credential-cache';

type Cred = { updatedAt: Date; key: string };

describe('CredentialBoundCache (교체된 거래소 키 따라가기)', () => {
  let now = 0;
  const cache = () => new CredentialBoundCache<string>(60_000, () => now);
  const loader = (rows: Array<Cred | null | Error>) => {
    const fn = jest.fn(async () => {
      const r = rows.length > 1 ? rows.shift()! : rows[0];
      if (r instanceof Error) throw r;
      return r;
    });
    return fn;
  };
  const build = (c: Cred) => `client:${c.key}`;

  beforeEach(() => { now = 1_000_000; });

  it('처음엔 DB에서 키를 읽어 클라이언트를 만든다', async () => {
    const load = loader([{ updatedAt: new Date(1), key: 'old' }]);
    await expect(cache().get('upbit:2', load, build)).resolves.toBe('client:old');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('재확인 주기 안에서는 DB를 다시 읽지 않는다', async () => {
    const c = cache();
    const load = loader([{ updatedAt: new Date(1), key: 'old' }]);
    await c.get('upbit:2', load, build);
    now += 59_000;
    await expect(c.get('upbit:2', load, build)).resolves.toBe('client:old');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('주기가 지나 키가 교체됐으면 새 키로 클라이언트를 다시 만든다 (11-29 만료 사고)', async () => {
    const c = cache();
    const load = loader([{ updatedAt: new Date(1), key: 'old' }, { updatedAt: new Date(2), key: 'new' }]);
    await c.get('upbit:2', load, build);
    now += 60_000;
    await expect(c.get('upbit:2', load, build)).resolves.toBe('client:new');
  });

  it('키가 그대로면 기존 클라이언트를 재사용한다 (불필요한 재생성 없음)', async () => {
    const c = cache();
    const built = jest.fn(build);
    const load = loader([{ updatedAt: new Date(1), key: 'old' }]);
    await c.get('upbit:2', load, built);
    now += 61_000;
    await c.get('upbit:2', load, built);
    expect(load).toHaveBeenCalledTimes(2);
    expect(built).toHaveBeenCalledTimes(1);
  });

  it('재확인 중 DB 오류면 기존 클라이언트를 계속 쓴다 (DB 순간 끊김에 거래 중단 금지)', async () => {
    const c = cache();
    const load = loader([{ updatedAt: new Date(1), key: 'old' }, new Error('P1001')]);
    await c.get('upbit:2', load, build);
    now += 61_000;
    await expect(c.get('upbit:2', load, build)).resolves.toBe('client:old');
  });

  it('처음 읽을 때 DB 오류면 그대로 던진다', async () => {
    const load = loader([new Error('P1001')]);
    await expect(cache().get('upbit:2', load, build)).rejects.toThrow('P1001');
  });

  it('키가 없으면 오류를 던지고, 삭제된 키는 더 이상 쓰지 않는다', async () => {
    const c = cache();
    await expect(c.get('upbit:2', loader([null]), build)).rejects.toThrow('upbit:2');
    await c.get('upbit:2', loader([{ updatedAt: new Date(1), key: 'old' }]), build);
    now += 61_000;
    await expect(c.get('upbit:2', loader([null]), build)).rejects.toThrow('upbit:2');
  });

  it('캐시 키가 다르면 서로 독립', async () => {
    const c = cache();
    await c.get('upbit:2', loader([{ updatedAt: new Date(1), key: 'u' }]), build);
    await expect(c.get('bithumb:2', loader([{ updatedAt: new Date(1), key: 'b' }]), build)).resolves.toBe('client:b');
  });
});
