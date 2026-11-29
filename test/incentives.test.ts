import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58, bech32, createBase58check } from '@scure/base';
import type { LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCOUNT_CLOSED } from '../src/accounts.js';
import { loadConfig } from '../src/config.js';
import { AGE_MONTH, ageWeight, amountText, amountUnits, incentiveTerms, payoutShares, scoreOf, signupMonth } from '../src/incentives.js';
import { ENGAGEMENT_JOB } from '../src/jobs/engagement.js';
import { scheduledJobs } from '../src/jobs/index.js';
import { createRunner } from '../src/jobs/scheduler.js';
import { setAdmin } from '../src/moderation/policy.js';
import { payoutAddress, transactionId } from '../src/payoutAddress.js';
import { DAY, HOUR } from '../src/time.js';
import { as, BASE_ENV, createTestContext, readAudit, requests, TARGETS, type TestContext, type User } from './helpers.js';

/** EVM addresses with their EIP-55 checksums (the EIP's own examples). */
const EVM = ['0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB', '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb'] as const;

/** A private key nobody holds anything with, in each of the forms a wallet exports one in: made here, for this run. */
const secrets = () => {
  const base58check = createBase58check(sha256);
  const key = randomBytes(32);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const solanaKeypair = base58.encode(Buffer.concat([seed, publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)]));
  return {
    hex: key.toString('hex'),
    hex0x: `0x${key.toString('hex')}`,
    wif: base58check.encode(Buffer.concat([Buffer.from([0x80]), key])),
    wifCompressed: base58check.encode(Buffer.concat([Buffer.from([0x80]), key, Buffer.from([0x01])])),
    solanaKeypair,
    phrase: 'correct horse battery staple orbit lantern velvet copper meadow puzzle harbor salmon',
  };
};

describe('payout addresses', () => {
  it('takes a Bitcoin mainnet address, and nothing else', () => {
    const fine = [
      '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
      '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy',
      'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
      'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3',
      'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
    ];
    for (const address of fine) expect(payoutAddress('bitcoin', `  ${address}\n`), address).toBe(address);
    // A segwit address is kept in lower case, in whichever case it was sent, but not in both.
    expect(payoutAddress('bitcoin', 'BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4')).toBe('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4');
    expect(payoutAddress('bitcoin', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7KV8F3T4')).toBeNull();

    const secret = secrets();
    const refused = {
      'a wrong checksum': '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb',
      'a wrong segwit checksum': 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5',
      'a testnet address': 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn',
      'a testnet segwit address': 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
      // Witness version 1 is written in Bech32m: in Bech32 it is not an address.
      'taproot in the wrong encoding': bech32.encode('bc', [1, ...bech32.toWords(randomBytes(32))]),
      'a witness program of the wrong length': bech32.encode('bc', [0, ...bech32.toWords(randomBytes(25))]),
      'a private key (WIF)': secret.wif,
      'a compressed private key (WIF)': secret.wifCompressed,
      'a private key in hex': secret.hex,
      'a seed phrase': secret.phrase,
      'an EVM address': EVM[0],
      nothing: '   ',
      'too much': '1'.repeat(200),
    };
    for (const [what, text] of Object.entries(refused)) expect(payoutAddress('bitcoin', text), what).toBeNull();
  });

  it('takes an EVM address, which it keeps with its checksum, and nothing else', () => {
    for (const address of EVM) {
      expect(payoutAddress('evm', address)).toBe(address);
      // All in one case, it carries no checksum, and is given one.
      expect(payoutAddress('evm', address.toLowerCase())).toBe(address);
      expect(payoutAddress('evm', `0x${address.slice(2).toUpperCase()}`)).toBe(address);
    }
    const secret = secrets();
    const refused = {
      // One letter in the other case: the checksum doesn't hold.
      'a wrong checksum': EVM[0].replace('5aA', '5AA'),
      'no 0x': EVM[0].slice(2),
      'the zero address': `0x${'0'.repeat(40)}`,
      'a private key': secret.hex,
      'a private key with 0x': secret.hex0x,
      'a digit short': EVM[0].slice(0, -1),
      'a seed phrase': secret.phrase,
      'a Bitcoin address': '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
      'a name': 'vitalik.eth',
    };
    for (const [what, text] of Object.entries(refused)) expect(payoutAddress('evm', text), what).toBeNull();
  });

  it('takes a Solana address, and nothing else', () => {
    const address = base58.encode(randomBytes(32));
    expect(payoutAddress('solana', ` ${address} `)).toBe(address);
    expect(payoutAddress('solana', '11111111111111111111111111111111')).toBe('11111111111111111111111111111111');
    const secret = secrets();
    const refused = {
      "a wallet's secret key": secret.solanaKeypair,
      '31 bytes': base58.encode(randomBytes(31)),
      '33 bytes': base58.encode(randomBytes(33)),
      // 0, O, I and l are not Base58.
      'not Base58': `${address.slice(0, -1)}0`,
      'a seed phrase': secret.phrase,
      'an EVM address': EVM[0],
      "a secret key as a wallet's file has it": `[${[...randomBytes(64)].join(',')}]`,
    };
    for (const [what, text] of Object.entries(refused)) expect(payoutAddress('solana', text), what).toBeNull();
  });

  it("takes a transaction's id of the network, and not what else an admin might paste", () => {
    const secret = secrets();
    const hash = randomBytes(32).toString('hex');
    expect(transactionId('bitcoin', ` ${hash.toUpperCase()} `)).toBe(hash);
    for (const text of [`0x${hash}`, hash.slice(1), '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', secret.wif, secret.phrase, '']) expect(transactionId('bitcoin', text), text).toBeNull();

    expect(transactionId('evm', `0x${hash.toUpperCase()}`)).toBe(`0x${hash}`);
    // Without its 0x, which is how a wallet exports a private key.
    for (const text of [hash, secret.hex, EVM[0], `0x${hash}0`, secret.phrase]) expect(transactionId('evm', text), text).toBeNull();

    const signature = base58.encode(randomBytes(64));
    expect(transactionId('solana', signature)).toBe(signature);
    // A wallet's secret key is 64 bytes too: the public key in its second half is what gives it away.
    for (const text of [secret.solanaKeypair, base58.encode(randomBytes(32)), base58.encode(randomBytes(65)), hash, secret.phrase]) expect(transactionId('solana', text), text).toBeNull();
  });
});

describe('the arithmetic of incentives', () => {
  const at = Date.UTC(2026, 10, 15);

  it('weighs a like by the age of its account, up to the full weight', () => {
    expect(ageWeight(at, at, 12)).toBe(1);
    expect(ageWeight(at - AGE_MONTH + 1, at, 12)).toBe(1);
    expect(ageWeight(at - AGE_MONTH, at, 12)).toBe(2);
    expect(ageWeight(at - 5 * AGE_MONTH - DAY, at, 12)).toBe(6);
    expect(ageWeight(at - 11 * AGE_MONTH, at, 12)).toBe(12);
    expect(ageWeight(at - 60 * AGE_MONTH, at, 12)).toBe(12);
    expect(ageWeight(at - 60 * AGE_MONTH, at, 3)).toBe(3);
    expect(ageWeight(at - 60 * AGE_MONTH, at, 1)).toBe(1);
    // An account made after the period ended is in its first month.
    expect(ageWeight(at + DAY, at, 12)).toBe(1);
  });

  it('groups likers by the calendar month they registered in, in UTC', () => {
    expect(signupMonth(Date.UTC(2026, 7, 1))).toBe(signupMonth(Date.UTC(2026, 7, 31, 23, 59, 59)));
    expect(signupMonth(Date.UTC(2026, 8, 1))).toBe(signupMonth(Date.UTC(2026, 7, 31)) + 1);
    expect(signupMonth(Date.UTC(2027, 0, 1))).toBe(signupMonth(Date.UTC(2026, 11, 31)) + 1);
  });

  it('adds up a score from the likers worth the most of each month', () => {
    const rules = { accountsPerMonth: 2, fullWeightMonths: 12, at };
    const aug = (day: number) => Date.UTC(2026, 7, day);
    const likers = [
      { userId: 'a', likes: 3, createdAt: aug(5) },
      { userId: 'b', likes: 10, createdAt: aug(6) },
      { userId: 'c', likes: 1, createdAt: aug(7) },
      { userId: 'd', likes: 5, createdAt: aug(8) },
      // Another month: its own two.
      { userId: 'e', likes: 2, createdAt: Date.UTC(2026, 10, 1) },
      // Worth nothing: not a liker that counts.
      { userId: 'f', likes: 0, createdAt: Date.UTC(2026, 10, 2) },
    ];
    // August's two are b and d, each at weight 4 (three whole months old); e is in its first month.
    expect(scoreOf(likers, rules)).toEqual({ score: 10 * 4 + 5 * 4 + 2, likers: 3 });
    // In any order.
    expect(scoreOf([...likers].reverse(), rules)).toEqual({ score: 62, likers: 3 });
    expect(scoreOf(likers, { ...rules, accountsPerMonth: 1 })).toEqual({ score: 10 * 4 + 2, likers: 2 });
    expect(scoreOf(likers, { ...rules, accountsPerMonth: 10 })).toEqual({ score: 19 * 4 + 2, likers: 5 });
    expect(scoreOf(likers, { ...rules, accountsPerMonth: 10, fullWeightMonths: 1 })).toEqual({ score: 21, likers: 5 });
    expect(scoreOf([], rules)).toEqual({ score: 0, likers: 0 });
    // Of two worth the same, the older account is the one counted.
    const tied = [
      { userId: 'z', likes: 4, createdAt: aug(2) },
      { userId: 'y', likes: 4, createdAt: aug(1) },
    ];
    expect(scoreOf(tied, { ...rules, accountsPerMonth: 1 })).toEqual({ score: 16, likers: 1 });
  });

  it('shares a pool evenly, or by halves, and never gives out more than there is', () => {
    expect(payoutShares('100', 4, 'even')).toEqual(['25', '25', '25', '25']);
    expect(payoutShares('1', 3, 'even')).toEqual(['0.33333333', '0.33333333', '0.33333333']);
    expect(payoutShares('100', 4, 'laddered')).toEqual(['50', '25', '12.5', '6.25']);
    expect(payoutShares('0.5', 1, 'laddered')).toEqual(['0.25']);
    expect(payoutShares('0.5', 1, 'even')).toEqual(['0.5']);
    // Cut, not rounded up, down to nothing.
    expect(payoutShares('0.00000003', 3, 'laddered')).toEqual(['0.00000001', '0', '0']);
    expect(payoutShares('0.00000002', 3, 'even')).toEqual(['0', '0', '0']);
    for (const [pool, places] of [['1000000', 100], ['0.12345678', 7], ['21000000', 33]] as const) {
      for (const type of ['even', 'laddered'] as const) {
        const given = payoutShares(pool, places, type).reduce((sum, share) => sum + amountUnits(share), 0n);
        expect(given <= amountUnits(pool), `${type} ${pool} ${places}`).toBe(true);
      }
    }
    expect(amountText(amountUnits('2500'))).toBe('2500');
    expect(amountText(amountUnits('0.05000000'))).toBe('0.05');
    expect(amountText(amountUnits('123456789012345678.12345678'))).toBe('123456789012345678.12345678');
    for (const text of ['', '1.', '.5', '-1', '1e3', '0.123456789', 'ten']) expect(() => amountUnits(text), text).toThrow();
  });

  it('reads what the server offers from its settings, which are refused where they offer nothing to pay with', () => {
    expect(incentiveTerms(loadConfig({}, BASE_ENV))).toBeNull();
    const env = {
      ...BASE_ENV,
      MONETIZATION_INCENTIVES: 'true',
      MONETIZATION_INCENTIVES_NETWORK: 'bitcoin',
      MONETIZATION_INCENTIVES_CURRENCY: 'BTC',
      MONETIZATION_INCENTIVES_POOL: '0.5',
      MONETIZATION_INCENTIVES_TOP: '5',
      MONETIZATION_INCENTIVES_PAYOUT: 'laddered',
      MONETIZATION_INCENTIVES_INTERVAL_DAYS: '14',
      MONETIZATION_INCENTIVES_ACCOUNTS_PER_MONTH: '3',
      MONETIZATION_INCENTIVES_FULL_WEIGHT_MONTHS: '24',
    };
    const config = loadConfig({}, env);
    expect(incentiveTerms(config)).toEqual({ network: 'bitcoin', currency: 'BTC', pool: '0.5', top: 5, payout: 'laddered', intervalDays: 14 });
    expect(config.monetization.incentives).toMatchObject({ accountsPerMonth: 3, fullWeightMonths: 24 });
    // The rest have defaults.
    const { MONETIZATION_INCENTIVES_TOP: _top, MONETIZATION_INCENTIVES_PAYOUT: _payout, MONETIZATION_INCENTIVES_INTERVAL_DAYS: _days, ...least } = env;
    expect(incentiveTerms(loadConfig({}, least))).toEqual({ network: 'bitcoin', currency: 'BTC', pool: '0.5', top: 10, payout: 'even', intervalDays: 30 });
    // Set, but off: nothing is offered.
    expect(incentiveTerms(loadConfig({}, { ...env, MONETIZATION_INCENTIVES: 'false' }))).toBeNull();

    for (const missing of ['MONETIZATION_INCENTIVES_NETWORK', 'MONETIZATION_INCENTIVES_CURRENCY', 'MONETIZATION_INCENTIVES_POOL']) {
      expect(() => loadConfig({}, { ...env, [missing]: undefined }), missing).toThrow(/incentives/);
    }
    const wrong = {
      MONETIZATION_INCENTIVES_NETWORK: 'dogecoin',
      MONETIZATION_INCENTIVES_CURRENCY: 'US dollars',
      MONETIZATION_INCENTIVES_POOL: '0',
      MONETIZATION_INCENTIVES_TOP: '101',
      MONETIZATION_INCENTIVES_PAYOUT: 'winner_takes_all',
      MONETIZATION_INCENTIVES_INTERVAL_DAYS: '0',
    };
    for (const [name, value] of Object.entries(wrong)) expect(() => loadConfig({}, { ...env, [name]: value }), name).toThrow();
    expect(() => loadConfig({}, { ...env, MONETIZATION_INCENTIVES_POOL: '0.123456789' })).toThrow();
  });
});

for (const target of TARGETS) {
  describe(`creator incentives (${target.name})`, () => {
    let ctx: TestContext;
    afterEach(() => ctx.close());

    const { post, like, unlike } = requests(() => ctx);
    const req = (u: User | null, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: Record<string, unknown>) =>
      ctx.app.inject({ method, url, headers: u ? as(u) : {}, ...(payload && { payload }) });
    const ok = (res: LightMyRequestResponse, status = 200) => {
      expect(res.statusCode, res.body).toBe(status);
      return res.json();
    };
    const refused = async (res: Promise<LightMyRequestResponse>) => {
      const r = await res;
      return [r.statusCode, r.json().error];
    };
    const now = () => new Date(ctx.clock.now).toISOString();
    const iso = (at: number) => new Date(at).toISOString();
    const admin = async (name = 'root') => {
      const u = await ctx.register(name);
      await setAdmin(ctx.db, name, true);
      return u;
    };
    /** Registers users by these names, in their order. */
    const people = async <Name extends string>(...names: Name[]) => {
      const users = {} as Record<Name, User>;
      for (const name of names) users[name] = await ctx.register(name);
      return users;
    };
    /** Has each of `likers` like a post. */
    const liked = async (contentId: string, ...likers: User[]) => {
      for (const liker of likers) ok(await like(liker, contentId), 201);
    };
    /** Sets when an account was registered, as if it had been then. */
    const registeredAt = (u: User, at: number) => ctx.db.updateTable('users').set({ created_at: at }).where('id', '=', u.userId).execute();
    /** Runs the engagement job now, due or not, as a job runner does, and expects it to go through. */
    const runJob = async () => {
      const quiet = { info() {}, warn() {}, error() {} };
      const runner = createRunner({ db: ctx.db, dialect: target.dialect, jobs: scheduledJobs({ db: ctx.db, config: ctx.config }), log: quiet, now: () => ctx.clock.now });
      const outcomes = await runner.runDue(ENGAGEMENT_JOB);
      expect(outcomes.map(({ outcome, error }) => [outcome, error])).toEqual([['done', undefined]]);
      return outcomes[0]!;
    };
    const setAddress = (u: User | null, address: unknown, of: User | null = u) => req(u, 'PUT', `/users/${of?.userId}/payout-address`, { address });
    const address = (by: User | null, of: User) => req(by, 'GET', `/users/${of.userId}/payout-address`);
    const notices = async (u: User) =>
      (ok(await req(u, 'GET', `/users/${u.userId}/inbox`)).inbox as { kind: string; text: string }[]).filter(({ kind }) => kind.startsWith('payout')).reverse();
    const overview = async (by: User) => ok(await req(by, 'GET', '/monetization/incentives'));
    const periods = async (by: User) => ok(await req(by, 'GET', '/monetization/incentives/periods')).periods as { periodId: string; startsAt: string; endsAt: string; closedAt: string | null; terms: object | null }[];
    const scores = async (by: User, periodId: string, query = '') => ok(await req(by, 'GET', `/monetization/incentives/periods/${periodId}/scores${query}`));
    const payouts = async (by: User, periodId: string) =>
      ok(await req(by, 'GET', `/monetization/incentives/periods/${periodId}/payouts`)).payouts as { payoutId: string; place: number; userId: string; username: string | null; score: number; amount: string; status: string; address: string; txId: string | null; note: string | null; settledBy: string | null }[];
    const paid = (by: User | null, payoutId: string, txId: unknown) => req(by, 'POST', `/monetization/incentives/payouts/${payoutId}/paid`, { txId });
    const voided = (by: User | null, payoutId: string, note?: string) => req(by, 'POST', `/monetization/incentives/payouts/${payoutId}/void`, note === undefined ? {} : { note });

    it('keeps a payout address for a creator, which only they set and only they and the admins read', async () => {
      ctx = await createTestContext(target, { audit: true, monetization: { incentives: { enabled: true, network: 'evm', currency: 'ETH', pool: '2' } } });
      const root = await admin();
      const { carol, dave } = await people('carol', 'dave');
      const secret = secrets();

      // What the server offers is for anyone to read; a score never is.
      const offer = { network: 'evm', currency: 'ETH', pool: '2', top: 10, payout: 'even', intervalDays: 30 };
      expect(ok(await req(null, 'GET', '/rules')).incentives).toEqual(offer);

      expect(ok(await address(carol, carol))).toEqual({ userId: carol.userId, payoutAddress: null });
      // Hers to set, with her key.
      expect((await setAddress(null, EVM[0], carol)).statusCode).toBe(401);
      expect(await refused(setAddress(dave, EVM[0], carol))).toEqual([403, 'only you and this server\'s admins can read your payout address, and only you can change it']);
      expect((await refused(setAddress(root, EVM[0], carol)))[0]).toBe(403);

      // Anything but an address of the server's network is refused, and nothing of it comes back or is kept.
      const wrong = [secret.hex, secret.hex0x, secret.wif, secret.solanaKeypair, secret.phrase, '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', EVM[0].replace('5aA', '5AA'), '', 7, null, { address: EVM[0] }, undefined];
      for (const text of wrong) {
        const res = await setAddress(carol, text);
        expect([res.statusCode, res.json().error], String(text)).toEqual([400, 'that is not a evm address this server can pay to. Send your public receiving address, and never a private key or a seed phrase']);
        if (typeof text === 'string' && text) expect(res.body).not.toContain(text);
      }
      expect(await ctx.db.selectFrom('payout_addresses').selectAll().execute()).toEqual([]);
      expect(await notices(carol)).toEqual([]);

      // An address is kept with its checksum, however it was sent, and she is told that it was set: not what it is.
      const setAt = now();
      const kept = { network: 'evm', address: EVM[0], updatedAt: setAt, payable: true };
      expect(ok(await setAddress(carol, ` ${EVM[0].toLowerCase()} `))).toEqual({ userId: carol.userId, payoutAddress: kept });
      expect(ok(await address(carol, carol))).toEqual({ userId: carol.userId, payoutAddress: kept });
      expect(ok(await address(root, carol))).toEqual({ userId: carol.userId, payoutAddress: kept });
      expect((await address(null, carol)).statusCode).toBe(401);
      expect((await refused(address(dave, carol)))[0]).toBe(403);
      const [set, ...none] = await notices(carol);
      expect(none).toEqual([]);
      expect(set).toMatchObject({ kind: 'payout_address_changed', text: expect.stringContaining('was set to a new evm address') });
      expect(set!.text).toContain(`POST /users/${carol.userId}/key`);
      expect(set!.text.toLowerCase()).not.toContain(EVM[0].toLowerCase());
      // Nobody else's profile or inbox has it.
      expect((await req(dave, 'GET', `/users/${carol.userId}/profile`)).body.toLowerCase()).not.toContain(EVM[0].toLowerCase());

      // The same address again changes nothing, and tells her nothing.
      ctx.clock.now += HOUR;
      expect(ok(await setAddress(carol, EVM[0]))).toEqual({ userId: carol.userId, payoutAddress: kept });
      expect(await notices(carol)).toHaveLength(1);
      // Another one takes its place.
      const changed = { network: 'evm', address: EVM[1], updatedAt: now(), payable: true };
      expect(ok(await setAddress(carol, EVM[1]))).toEqual({ userId: carol.userId, payoutAddress: changed });
      expect((await notices(carol)).map(({ kind }) => kind)).toEqual(['payout_address_changed', 'payout_address_changed']);
      expect(await ctx.db.selectFrom('payout_addresses').select(['user_id', 'address', 'created_at', 'updated_at']).execute()).toEqual([
        { user_id: carol.userId, address: EVM[1], created_at: Date.parse(setAt), updated_at: ctx.clock.now },
      ]);

      // Hers to remove, and she is told of that too.
      ctx.clock.now += HOUR;
      expect((await refused(req(root, 'DELETE', `/users/${carol.userId}/payout-address`)))[0]).toBe(403);
      expect(ok(await req(carol, 'DELETE', `/users/${carol.userId}/payout-address`))).toEqual({ userId: carol.userId, payoutAddress: null, wasSet: true });
      expect(ok(await req(carol, 'DELETE', `/users/${carol.userId}/payout-address`))).toEqual({ userId: carol.userId, payoutAddress: null, wasSet: false });
      expect((await notices(carol)).map(({ kind }) => kind)).toEqual(['payout_address_changed', 'payout_address_changed', 'payout_address_removed']);
      expect(await ctx.db.selectFrom('payout_addresses').selectAll().execute()).toEqual([]);

      // The audit log has the requests that went through, and none of what was refused.
      const audit = JSON.stringify(await readAudit(ctx));
      expect(audit).toContain('/payout-address');
      for (const text of [secret.hex, secret.wif, secret.solanaKeypair, secret.phrase]) expect(audit).not.toContain(text);
    });

    it('offers nothing, and takes no address, on a server that has incentives off', async () => {
      ctx = await createTestContext(target);
      const root = await admin();
      const { carol } = await people('carol');
      expect(ok(await req(null, 'GET', '/rules')).incentives).toBeNull();
      expect(await refused(setAddress(carol, EVM[0]))).toEqual([409, 'this server offers no creator incentives']);
      expect(ok(await address(carol, carol))).toEqual({ userId: carol.userId, payoutAddress: null });
      expect(ok(await req(carol, 'DELETE', `/users/${carol.userId}/payout-address`))).toMatchObject({ wasSet: false });
      expect(await overview(root)).toEqual({ terms: null, scoring: { accountsPerMonth: 10, fullWeightMonths: 12 }, period: null, job: null, pendingPayouts: 0 });
      expect(await periods(root)).toEqual([]);
      // Its job is off: a runner has nothing to run, and makes no period.
      const runner = createRunner({ db: ctx.db, dialect: target.dialect, jobs: scheduledJobs({ db: ctx.db, config: ctx.config }), log: { info() {}, warn() {}, error() {} }, now: () => ctx.clock.now });
      expect(await runner.runDue()).toEqual([]);
      expect(await runner.runDue(ENGAGEMENT_JOB)).toEqual([]);
      expect(await ctx.db.selectFrom('incentive_periods').selectAll().execute()).toEqual([]);
    });

    it('scores creators by what their likers are worth, for admins alone, and pays the highest by halves when the period ends', async () => {
      ctx = await createTestContext(target, {
        monetization: { incentives: { enabled: true, network: 'evm', currency: 'USDC', pool: '100', top: 3, payout: 'laddered', intervalDays: 7, accountsPerMonth: 2 } },
      });
      await ctx.comments.indexAuthors();
      const root = await admin();
      const { f1, f2, f3, f4, f5 } = await people('f1', 'f2', 'f3', 'f4', 'f5');
      const { la, lb, lc, ld, le } = await people('la', 'lb', 'lc', 'ld', 'le');
      const { carol, dave, erin, gus, hana, ivan, jo } = await people('carol', 'dave', 'erin', 'gus', 'hana', 'ivan', 'jo');
      // Three accounts of the same month, three whole months old when the period ends: a like of theirs weighs 4.
      await registeredAt(la, Date.UTC(2026, 7, 5));
      await registeredAt(lb, Date.UTC(2026, 7, 6));
      await registeredAt(lc, Date.UTC(2026, 7, 7));

      // 6 November. What each liker is worth: the likes of their own posts, from people who post nothing themselves.
      await liked(await post(la, 'Tide tables #news'), f1, f2, f3);
      await liked(await post(lb, 'Ferry times #news'), f1, f2);
      await liked(await post(lc, 'Bus times #news'), f1);
      // Disclosed as made with AI: its likes are worth nothing.
      await liked(await post(ld, 'A model wrote this #news', { aiGenerated: true }), f1, f2, f3, f4, f5);
      // Withheld, after it was liked: neither are its.
      const les = await post(le, 'Held for a look #news');
      await liked(les, f1, f2, f3, f4);
      await ctx.db.insertInto('moderation_queue').values({ content_id: les, trust_score: 0, created_at: ctx.clock.now }).execute();
      // A like from before the period is no part of it.
      await liked(await post(ivan, 'Last week #news'), la);

      // 8 November: the period starts with the day the job first runs.
      ctx.clock.now += 2 * DAY;
      const starts = Date.UTC(2026, 10, 8);
      const ends = starts + 7 * DAY;
      const carols = await post(carol, 'Harbour at dawn #news');
      // la and lb count: lc is the third of their month, and the least. The others are worth nothing, and she is not her own liker,
      // though her post has her like, as every post has its publisher's from when it is created.
      expect(await ctx.db.selectFrom('likes').select('created_at').where('content_id', '=', carols).where('user_id', '=', carol.userId).execute()).toEqual([{ created_at: ctx.clock.now }]);
      await liked(carols, la, lb, lc, f1, f2, ld, le);
      const daves = await post(dave, 'Harbour at dusk #news');
      // carol's seven likes from others count once: her account is in its first month. Her own, the eighth her post has, adds nothing to them. lb took the like back.
      await liked(daves, la, lc, carol, lb);
      ok(await unlike(lb, daves));
      await liked(await post(erin, 'Harbour by a model #news', { aiGenerated: true }), la, lb);
      const guss = await post(gus, 'Harbour, held #news');
      await liked(guss, la);
      await ctx.db.insertInto('moderation_queue').values({ content_id: guss, trust_score: 0, created_at: ctx.clock.now }).execute();
      await liked(await post(hana, 'Harbour at noon #news'), lb);
      const jos = await post(jo, 'Harbour at night #news');
      await liked(jos, lb);

      ctx.clock.now += HOUR;
      const firstRun = ctx.clock.now;
      expect(await runJob()).toMatchObject({ nextRunAt: firstRun + DAY });
      const [open, ...others] = await periods(root);
      expect(others).toEqual([]);
      expect(open).toEqual({ periodId: expect.any(String), startsAt: iso(starts), endsAt: iso(ends), scoredAt: now(), closedAt: null, terms: null });
      const { periodId } = open!;

      const row = (u: User, username: string, score: number, likers: number, more: object = {}) => ({ userId: u.userId, username, score, likers, banned: false, hasAddress: false, ...more });
      const tied = [row(hana, 'hana', 8, 1), row(jo, 'jo', 8, 1)].sort((a, b) => (a.userId < b.userId ? -1 : 1));
      expect(await scores(root, periodId)).toEqual({ periodId, scores: [row(dave, 'dave', 23, 3), row(carol, 'carol', 20, 2), ...tied], nextCursor: null });
      // A page at a time.
      const first = await scores(root, periodId, '?limit=3');
      expect(first.scores).toEqual([row(dave, 'dave', 23, 3), row(carol, 'carol', 20, 2), tied[0]]);
      expect(await scores(root, periodId, `?limit=3&cursor=${first.nextCursor}`)).toEqual({ periodId, scores: [tied[1]], nextCursor: null });
      expect((await req(root, 'GET', `/monetization/incentives/periods/${periodId}/scores?cursor=nonsense`)).statusCode).toBe(400);

      // Admins alone: not a creator, not even for their own, and not without a key.
      for (const url of ['/monetization/incentives', '/monetization/incentives/periods', `/monetization/incentives/periods/${periodId}/scores`, `/monetization/incentives/periods/${periodId}/payouts`]) {
        expect((await req(carol, 'GET', url)).statusCode, url).toBe(403);
        expect((await req(null, 'GET', url)).statusCode, url).toBe(401);
      }
      for (const url of [`/users/${carol.userId}/profile`, `/content/${carols}`, `/users/${carol.userId}/export`, '/rules']) expect((await req(carol, 'GET', url)).body, url).not.toMatch(/"score"|engagement/i);
      expect(await refused(req(root, 'GET', `/monetization/incentives/periods/${root.userId}/scores`))).toEqual([404, 'payout period not found']);

      // What changes takes from the scores, and adds to them, on the next run, which scores the period from its start:
      // the two posts are accepted, so gus has a liker and le's likes are worth something; jo's one liker takes the like back.
      await ctx.db.deleteFrom('moderation_queue').execute();
      ok(await unlike(lb, jos));
      ok(await setAddress(carol, EVM[0]));
      ok(await setAddress(gus, EVM[1]));
      ok(await setAddress(hana, EVM[2]));
      ctx.clock.now += DAY;
      await runJob();
      const second = [row(carol, 'carol', 24, 3, { hasAddress: true }), row(dave, 'dave', 23, 3), row(gus, 'gus', 12, 1, { hasAddress: true }), row(hana, 'hana', 8, 1, { hasAddress: true })];
      expect(await scores(root, periodId)).toEqual({ periodId, scores: second, nextCursor: null });
      expect(await payouts(root, periodId)).toEqual([]);
      expect(await overview(root)).toEqual({
        terms: { network: 'evm', currency: 'USDC', pool: '100', top: 3, payout: 'laddered', intervalDays: 7 },
        scoring: { accountsPerMonth: 2, fullWeightMonths: 12 },
        period: { periodId, startsAt: iso(starts), endsAt: iso(ends), scoredAt: now(), closedAt: null, terms: null },
        job: { nextRunAt: iso(ctx.clock.now + DAY), running: false, lastStartedAt: now(), lastFinishedAt: now(), lastError: null },
        pendingPayouts: 0,
      });

      // 15 November, half an hour after the period ended: it is scored a last time and closed. dave has the second
      // highest score and no address, so the places go to the three who can be paid: a half, a quarter, an eighth.
      ctx.clock.now = ends + HOUR / 2;
      const closedAt = now();
      expect(await runJob()).toMatchObject({ nextRunAt: ctx.clock.now + DAY });
      const [next, closed, ...rest] = await periods(root);
      expect(rest).toEqual([]);
      expect(closed).toEqual({ periodId, startsAt: iso(starts), endsAt: iso(ends), scoredAt: closedAt, closedAt, terms: { network: 'evm', currency: 'USDC', pool: '100', top: 3, payout: 'laddered' } });
      expect(next).toEqual({ periodId: expect.any(String), startsAt: iso(ends), endsAt: iso(ends + 7 * DAY), scoredAt: closedAt, closedAt: null, terms: null });
      expect(await scores(root, periodId)).toEqual({ periodId, scores: second, nextCursor: null });
      expect(await scores(root, next!.periodId)).toEqual({ periodId: next!.periodId, scores: [], nextCursor: null });

      const owed = (place: number, u: User, username: string, score: number, amount: string, to: string) => ({
        payoutId: expect.any(String),
        periodId,
        place,
        userId: u.userId,
        username,
        score,
        amount,
        currency: 'USDC',
        network: 'evm',
        address: to,
        status: 'pending',
        txId: null,
        settledAt: null,
        settledBy: null,
        note: null,
        createdAt: closedAt,
      });
      const [carolsPayout, gussPayout, hanasPayout, ...more] = await payouts(root, periodId);
      expect(more).toEqual([]);
      expect(carolsPayout).toEqual(owed(1, carol, 'carol', 24, '50', EVM[0]));
      expect(gussPayout).toEqual(owed(2, gus, 'gus', 12, '25', EVM[1]));
      expect(hanasPayout).toEqual(owed(3, hana, 'hana', 8, '12.5', EVM[2]));
      expect((await overview(root)).pendingPayouts).toBe(3);
      // Running it again closes nothing twice.
      await runJob();
      expect(await payouts(root, periodId)).toHaveLength(3);
      expect(await periods(root)).toHaveLength(2);

      // A payout keeps the address it was made with, whatever its creator does with theirs afterwards.
      ctx.clock.now += HOUR;
      ok(await setAddress(carol, EVM[3]));
      expect((await payouts(root, periodId))[0]!.address).toBe(EVM[0]);

      // An admin pays it from a wallet of their own, and records the transaction: its id, and nothing else.
      const secret = secrets();
      const tx = `0x${randomBytes(32).toString('hex')}`;
      expect((await paid(carol, carolsPayout!.payoutId, tx)).statusCode).toBe(403);
      expect((await paid(null, carolsPayout!.payoutId, tx)).statusCode).toBe(401);
      for (const text of [EVM[0], secret.hex, secret.phrase, tx.slice(2), '', 12, undefined]) {
        const res = await paid(root, carolsPayout!.payoutId, text);
        expect([res.statusCode, res.json().error], String(text)).toEqual([400, 'that is not the id of a evm transaction. Send the id of the transaction that paid the payout, as a block explorer shows it, and never a private key']);
        if (typeof text === 'string' && text) expect(res.body).not.toContain(text);
      }
      expect(await refused(paid(root, root.userId, tx))).toEqual([404, 'payout not found']);
      const paidAt = now();
      const settled = { ...owed(1, carol, 'carol', 24, '50', EVM[0]), status: 'paid', txId: tx, settledAt: paidAt, settledBy: root.userId };
      expect(ok(await paid(root, carolsPayout!.payoutId, tx.toUpperCase().replace('0X', '0x')))).toEqual(settled);
      // She is told, once: recording it again corrects the id, and tells nobody.
      const sent = (await notices(carol)).filter(({ kind }) => kind === 'payout_sent');
      expect(sent).toEqual([expect.objectContaining({ text: `This server's admins sent you 50 USDC of its creator incentives, to your evm address: transaction ${tx}.` })]);
      const corrected = `0x${randomBytes(32).toString('hex')}`;
      ctx.clock.now += HOUR;
      expect(ok(await paid(root, carolsPayout!.payoutId, corrected))).toEqual({ ...settled, txId: corrected, settledAt: now() });
      expect((await notices(carol)).filter(({ kind }) => kind === 'payout_sent')).toHaveLength(1);

      // Or voids it, which is not undone.
      expect((await voided(hana, hanasPayout!.payoutId)).statusCode).toBe(403);
      expect(ok(await voided(root, hanasPayout!.payoutId, 'Asked not to be paid'))).toMatchObject({ payoutId: hanasPayout!.payoutId, status: 'void', note: 'Asked not to be paid', settledAt: now(), settledBy: root.userId, txId: null });
      expect(await refused(voided(root, hanasPayout!.payoutId))).toEqual([409, 'the payout is void: only a pending payout can be voided']);
      expect(await refused(voided(root, carolsPayout!.payoutId))).toEqual([409, 'the payout is paid: only a pending payout can be voided']);
      expect(await refused(paid(root, hanasPayout!.payoutId, tx))).toEqual([409, "the payout is void, and can't be paid"]);
      expect(await notices(hana)).toEqual([expect.objectContaining({ kind: 'payout_address_changed' })]);

      // What a creator's export has of it: their address, and what they were owed and paid. No score, and no place.
      const exported = (ok(await req(carol, 'GET', `/users/${carol.userId}/export?limit=1000`)).records as { type: string }[]).filter(({ type }) => type.startsWith('payout'));
      expect(exported).toEqual([
        { type: 'payoutAddress', network: 'evm', address: EVM[3], setAt: iso(firstRun), updatedAt: iso(ends + HOUR / 2 + HOUR) },
        { type: 'payout', payoutId: carolsPayout!.payoutId, periodStartsAt: iso(starts), periodEndsAt: iso(ends), amount: '50', currency: 'USDC', network: 'evm', address: EVM[0], status: 'paid', txId: corrected, settledAt: now(), createdAt: closedAt },
      ]);
      expect((ok(await req(dave, 'GET', `/users/${dave.userId}/export?limit=1000`)).records as { type: string }[]).filter(({ type }) => type.startsWith('payout'))).toEqual([]);

      // A creator who closes their account is owed nothing from then on, and the server keeps nothing of their wallet.
      ctx.clock.now += HOUR;
      expect((await req(gus, 'DELETE', `/users/${gus.userId}`)).statusCode).toBeLessThan(300);
      expect(await ctx.db.selectFrom('payout_addresses').select('user_id').where('user_id', '=', gus.userId).execute()).toEqual([]);
      expect((await payouts(root, periodId))[1]).toEqual({ ...owed(2, gus, 'gus', 12, '25', EVM[1]), username: null, status: 'void', note: ACCOUNT_CLOSED, settledAt: now() });
      expect((await overview(root)).pendingPayouts).toBe(0);
      expect((await scores(root, periodId)).scores.map((s: { username: string }) => s.username)).toEqual(['carol', 'dave', 'hana']);
    });

    it('splits the pool evenly among the places, passes over who cannot be paid, and closes every period a runner was away for', async () => {
      ctx = await createTestContext(target, { monetization: { incentives: { enabled: true, network: 'solana', currency: 'SOL', pool: '1', top: 3, payout: 'even', intervalDays: 1 } } });
      const root = await admin();
      // The job's first run opens the first period, with the day it runs on.
      const starts = Date.UTC(2026, 10, 6);
      expect(await runJob()).toMatchObject({ nextRunAt: starts + DAY });
      const a = await ctx.register('a');
      ctx.clock.now += 1000;
      const b = await ctx.register('b');
      ctx.clock.now += 1000;
      const c = await ctx.register('c');
      const d = await ctx.register('d');
      const posts = { a: await post(a, 'One #news'), b: await post(b, 'Two #news'), c: await post(c, 'Three #news'), d: await post(d, 'Four #news') };
      // Each likes the others' posts: each like is worth the three its giver got.
      await liked(posts.a, b, c, d);
      await liked(posts.b, a, c, d);
      await liked(posts.c, a, b, d);
      await liked(posts.d, a, b, c);
      const wallet = { a: base58.encode(randomBytes(32)), b: base58.encode(randomBytes(32)), c: base58.encode(randomBytes(32)) };
      ok(await setAddress(a, wallet.a));
      ok(await setAddress(b, wallet.b));
      ok(await setAddress(c, wallet.c));
      expect((await refused(setAddress(d, EVM[0])))[0]).toBe(400);

      ctx.clock.now += HOUR;
      await runJob();
      const periodId = (await periods(root))[0]!.periodId;
      expect((await scores(root, periodId)).scores.map((s: { score: number; likers: number }) => [s.score, s.likers])).toEqual([[9, 3], [9, 3], [9, 3], [9, 3]]);

      // A banned user is neither a liker nor paid: b's likes count for nothing now, and b's place goes to nobody.
      await ctx.db.updateTable('users').set({ banned_at: ctx.clock.now, banned_by: root.userId }).where('id', '=', b.userId).execute();
      ctx.clock.now = starts + DAY + 10 * 60_000;
      const closedAt = now();
      await runJob();
      const all = await scores(root, periodId);
      expect(new Map(all.scores.map((s: { username: string; score: number; banned: boolean; hasAddress: boolean }) => [s.username, [s.score, s.banned, s.hasAddress]]))).toEqual(
        new Map([['a', [6, false, true]], ['b', [9, true, true]], ['c', [6, false, true]], ['d', [6, false, false]]]),
      );
      // a and c are tied, and a's account is the older. A third of the pool each, cut to eight places; the third place is nobody's.
      expect((await payouts(root, periodId)).map((p) => [p.place, p.username, p.score, p.amount, p.address, p.status])).toEqual([
        [1, 'a', 6, '0.33333333', wallet.a, 'pending'],
        [2, 'c', 6, '0.33333333', wallet.c, 'pending'],
      ]);
      expect((await periods(root)).map((p) => [p.startsAt, p.closedAt, p.terms])).toEqual([
        [iso(starts + DAY), null, null],
        [iso(starts), closedAt, { network: 'solana', currency: 'SOL', pool: '1', top: 3, payout: 'even' }],
      ]);

      // A transaction on Solana is named by its signature: not by a wallet's secret key, which is as long.
      const [first] = await payouts(root, periodId);
      expect((await refused(paid(root, first!.payoutId, secrets().solanaKeypair)))[0]).toBe(400);
      const signature = base58.encode(randomBytes(64));
      expect(ok(await paid(root, first!.payoutId, signature))).toMatchObject({ status: 'paid', txId: signature });

      // Nobody ran the jobs for three days: each period missed is closed in its turn, with nobody to pay, and today's is open.
      ctx.clock.now = starts + 4 * DAY + HOUR;
      expect(await runJob()).toMatchObject({ nextRunAt: starts + 5 * DAY });
      const listed = await periods(root);
      expect(listed.map((p) => [p.startsAt, p.endsAt, p.closedAt])).toEqual([
        [iso(starts + 4 * DAY), iso(starts + 5 * DAY), null],
        [iso(starts + 3 * DAY), iso(starts + 4 * DAY), now()],
        [iso(starts + 2 * DAY), iso(starts + 3 * DAY), now()],
        [iso(starts + DAY), iso(starts + 2 * DAY), now()],
        [iso(starts), iso(starts + DAY), closedAt],
      ]);
      for (const { periodId: later } of listed.slice(0, 4)) expect(await payouts(root, later)).toEqual([]);
      expect((await overview(root)).pendingPayouts).toBe(1);
    });
  });
}
