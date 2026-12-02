import type { LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { setAdmin } from '../src/moderation/policy.js';
import { MAX_REASON_CHARS } from '../src/moderation/tagDecisions.js';
import { MAX_MODERATION_TAGS } from '../src/routes/moderation.js';
import { MAX_RULE_CHARS, MAX_RULES } from '../src/routes/rules.js';
import { as, BASE_ENV, createTestContext, readAudit, requests, TARGETS, type TestContext, type User } from './helpers.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NO_RULE = '00000000-0000-4000-8000-000000000000';

type Rule = { tag: string; ruleId: string; position: number; text: string; createdAt: string; updatedAt: string };
type Action = { action: string; tag: string; by: string; moderator?: { userId: string; username: string } | null; reason?: string; at: string; text: string };
type Entry = Action & { contentId: string; publisher: { userId: string; username: string } };

for (const target of TARGETS) {
  describe(`tag moderation (${target.name})`, () => {
    let ctx: TestContext;
    afterEach(() => ctx.close());

    const { post, storeText } = requests(() => ctx);
    const req = (u: User | null, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) =>
      ctx.app.inject({ method, url, headers: u ? as(u) : {}, ...(payload && { payload }) });
    const ok = (res: LightMyRequestResponse, status = 200) => {
      expect(res.statusCode, res.body).toBe(status);
      return res.json();
    };
    /** What a refused request was told. */
    const refused = async (res: Promise<LightMyRequestResponse>) => {
      const r = await res;
      return [r.statusCode, r.json().error];
    };
    const iso = (ms: number) => new Date(ms).toISOString();
    const now = () => iso(ctx.clock.now);
    /** A server with an admin, a server moderator, and three users who hold no role. */
    const setup = async (opts: Parameters<typeof createTestContext>[1] = {}) => {
      ctx = await createTestContext(target, opts);
      const root = await ctx.register('root');
      await setAdmin(ctx.db, 'root', true);
      const mod = await ctx.register('mod');
      ok(await req(root, 'PUT', `/moderators/${mod.userId}`), 201);
      return { root, mod, alice: await ctx.register('alice'), bob: await ctx.register('bob'), carol: await ctx.register('carol') };
    };
    const claim = (u: User | null, tag: string) => req(u, 'POST', `/tags/${tag}/claim`);
    const moderatorsOf = async (tag: string) => ok(await req(null, 'GET', `/tags/${tag}/moderators`)) as { tag: string; moderators: { userId: string; username: string; since: string }[] };
    /** A user's notices of one hashtag's claims, oldest first: the kind of each, what it says, and the facts it holds. */
    const notices = async (u: User, tag: string) =>
      (ok(await req(u, 'GET', `/users/${u.userId}/inbox`)).inbox as { kind: string; tag?: string; text: string; details?: Record<string, string> }[])
        .filter((m) => m.kind.startsWith('tag_claim') && m.tag === tag)
        .map((m) => [m.kind, m.text, ...(m.details ? [m.details] : [])])
        .reverse();
    /** Whether `u` can do what a moderator of `tag` does: read who is muted on it. */
    const moderates = async (u: User, tag: string) => (await req(u, 'GET', `/tags/${tag}/muted`)).statusCode === 200;

    describe('claims', () => {
      const HAS_MODERATOR = "#cars has a moderator already, so it can't be claimed: its moderators, or an admin, appoint the others";
      const removeModerator = (by: User | null, tag: string, u: User) => req(by, 'DELETE', `/tags/${tag}/moderators/${u.userId}`);
      /** A user's notices of what was done about their moderating and claiming hashtags, oldest first: the kind of each, and what it says. */
      const told = async (u: User) =>
        (ok(await req(u, 'GET', `/users/${u.userId}/inbox`)).inbox as { kind: string; text: string }[])
          .filter((m) => m.kind.startsWith('tag_moderator_') || m.kind.startsWith('claims_'))
          .map((m) => [m.kind, m.text])
          .reverse();

      it('makes a user who claims a hashtag nobody moderates its moderator at once, and tells the admins and server moderators', async () => {
        const { root, mod, alice, bob } = await setup();
        const since = now();
        const made = { tag: 'cars', userId: alice.userId, username: 'alice', since };

        // The hashtag as it is written, or as the server keeps it. Nobody has posted under it yet.
        expect(ok(await claim(alice, 'Cars'), 201)).toEqual({ ...made, alreadyModerator: false });
        expect(await moderatorsOf('cars')).toEqual({ tag: 'cars', moderators: [{ userId: alice.userId, username: 'alice', since }] });
        // There is nothing to wait for: no time to refuse it in, and no run of the compactor.
        expect(await moderates(alice, 'cars')).toBe(true);
        expect(await moderates(alice, 'trucks')).toBe(false);

        // Every admin and server moderator is told, and nobody else is: not the user, who did it themselves.
        const claimed = [
          'tag_claimed',
          `alice claimed #cars, and moderates it now. An admin or a server moderator can end that at any time (DELETE /tags/cars/moderators/${alice.userId}), and can bar them from claiming hashtags (PUT /claim-barred/${alice.userId}).`,
          { userId: alice.userId, username: 'alice' },
        ];
        expect(await notices(root, 'cars')).toEqual([claimed]);
        expect(await notices(mod, 'cars')).toEqual([claimed]);
        expect(await notices(bob, 'cars')).toEqual([]);
        expect(ok(await req(alice, 'GET', `/users/${alice.userId}/inbox`)).inbox).toEqual([]);

        // Claiming it again changes nothing and tells nobody.
        ctx.clock.now += HOUR;
        expect(ok(await claim(alice, 'cars'))).toEqual({ ...made, alreadyModerator: true });
        expect(await notices(root, 'cars')).toHaveLength(1);
        // A hashtag that has a moderator can't be claimed: its other moderators are appointed.
        expect(await refused(claim(bob, 'cars'))).toEqual([409, HAS_MODERATOR]);

        // The compactor has no part in it.
        await ctx.compact();
        ctx.clock.now += 25 * HOUR;
        await ctx.compact();
        expect(await moderatorsOf('cars')).toEqual({ tag: 'cars', moderators: [{ userId: alice.userId, username: 'alice', since }] });
        expect(await notices(root, 'cars')).toHaveLength(1);
        expect(ok(await req(alice, 'GET', `/users/${alice.userId}/inbox`)).inbox).toEqual([]);

        // A hashtag's claimant appoints its other moderators, as any moderator of it does.
        ok(await req(alice, 'PUT', `/tags/cars/moderators/${bob.userId}`), 201);
        expect(await moderates(bob, 'cars')).toBe(true);
      });

      it('gives a hashtag that two users claim at the same moment to one of them', async () => {
        const { alice, bob, carol } = await setup();
        const answers = await Promise.all([claim(alice, 'cars'), claim(bob, 'cars')]);
        expect(answers.map((r) => r.statusCode).sort()).toEqual([201, 409]);
        expect(answers.find((r) => r.statusCode === 409)!.json().error).toBe(HAS_MODERATOR);
        const { moderators } = await moderatorsOf('cars');
        expect(moderators).toHaveLength(1);
        expect(moderators[0]!.userId).toBe(answers.find((r) => r.statusCode === 201)!.json().userId);

        // It is the database that keeps a hashtag to one claimant, whatever the requests saw of each other.
        const second = { tag: 'cars', user_id: carol.userId, created_at: ctx.clock.now, acted_at: ctx.clock.now, claimed: 1 };
        await expect(ctx.db.insertInto('tag_moderators').values(second).execute()).rejects.toThrow();
        // Those who are appointed to it are as many as its moderators like.
        await ctx.db.insertInto('tag_moderators').values({ ...second, claimed: null }).execute();
        expect((await moderatorsOf('cars')).moderators).toHaveLength(2);
      });

      it('has an admin or a server moderator end what a claim gave at any time, which its user is told, and leaves the hashtag to be claimed again', async () => {
        const { root, mod, alice, bob, carol } = await setup();
        const removed = ['tag_moderator_removed', 'You are no longer a moderator of #cars.'];

        // The moment it was made, by a server moderator.
        ok(await claim(alice, 'cars'), 201);
        expect(ok(await removeModerator(mod, 'cars', alice))).toEqual({ tag: 'cars', userId: alice.userId, wasModerator: true });
        expect(await moderatorsOf('cars')).toEqual({ tag: 'cars', moderators: [] });
        expect(await moderates(alice, 'cars')).toBe(false);
        expect(await told(alice)).toEqual([removed]);
        // There is nothing left to end.
        expect(ok(await removeModerator(root, 'cars', alice))).toEqual({ tag: 'cars', userId: alice.userId, wasModerator: false });
        expect(await told(alice)).toEqual([removed]);

        // The hashtag is there to claim again. Long after, by an admin.
        ok(await claim(bob, 'cars'), 201);
        ctx.clock.now += 90 * DAY;
        expect(ok(await removeModerator(root, 'cars', bob))).toEqual({ tag: 'cars', userId: bob.userId, wasModerator: true });
        expect(await told(bob)).toEqual([removed]);

        // By nobody else: a user with no role ends no one's time, and nobody does without a key.
        ok(await claim(alice, 'cars'), 201);
        expect(await refused(removeModerator(carol, 'cars', alice))).toEqual([403, 'only an admin, a server moderator or a moderator of #cars can do this']);
        expect((await removeModerator(null, 'cars', alice)).statusCode).toBe(401);
        expect(await moderates(alice, 'cars')).toBe(true);
      });

      it('takes no claim from those who moderate every hashtag, from a banned user, or without a key', async () => {
        const { root, mod, alice } = await setup();
        const staff = 'you moderate every hashtag already, as an admin or a server moderator';
        expect(await refused(claim(root, 'cars'))).toEqual([409, staff]);
        expect(await refused(claim(mod, 'cars'))).toEqual([409, staff]);
        expect((await claim(null, 'cars')).statusCode).toBe(401);
        expect((await claim(alice, 'not-a-tag')).statusCode).toBe(400);

        ok(await req(root, 'PUT', `/banned/${alice.userId}`), 201);
        expect((await claim(alice, 'cars')).statusCode).toBe(403);
        expect(await moderatorsOf('cars')).toEqual({ tag: 'cars', moderators: [] });
      });

      it('takes no claim where the server chooses the hashtags', async () => {
        const { alice } = await setup({ tagging: { mode: 'server', serverTags: ['news', 'cars'] } });
        expect(await refused(claim(alice, 'cars'))).toEqual([400, "this server chooses its hashtags itself, so they can't be claimed: an admin appoints their moderators"]);
        expect(await moderatorsOf('cars')).toEqual({ tag: 'cars', moderators: [] });
      });

      it('lets a user make only so many claims a day', async () => {
        const { alice, bob } = await setup({ tagging: { claimsPerDay: 2 } });
        ok(await claim(alice, 'cars'), 201);
        ok(await claim(alice, 'bikes'), 201);
        // A claim that was made already costs nothing, and neither does one that is refused for another reason.
        ok(await claim(alice, 'cars'));
        ok(await claim(bob, 'boats'), 201);
        expect((await claim(alice, 'boats')).statusCode).toBe(409);

        const over = await claim(alice, 'trains');
        expect(over.statusCode).toBe(429);
        expect(over.json().error).toMatch(/^too many claims; try again in \d+ hours?$/);
        expect(over.json().retryAfterSeconds).toBeGreaterThan(0);
        expect(over.headers['retry-after']).toBe(String(over.json().retryAfterSeconds));
        expect(await moderatorsOf('trains')).toEqual({ tag: 'trains', moderators: [] });
        // The limit is each user's own.
        ok(await claim(bob, 'trains'), 201);
      });

      it('leaves the hashtag of an account that is closed to be claimed again', async () => {
        const { alice, bob } = await setup();
        ok(await claim(alice, 'cars'), 201);
        ok(await req(alice, 'DELETE', `/users/${alice.userId}`));
        expect(await moderatorsOf('cars')).toEqual({ tag: 'cars', moderators: [] });
        ok(await claim(bob, 'cars'), 201);
      });

      it('writes down who claimed which hashtag, and who ended it', async () => {
        const { mod, alice } = await setup({ audit: true });
        ok(await claim(alice, 'cars'), 201);
        ok(await removeModerator(mod, 'cars', alice));
        ok(await req(mod, 'PUT', `/claim-barred/${alice.userId}`), 201);
        const records = (await readAudit(ctx)).filter((r) => r.route?.startsWith('/tags/:tag/') || r.route?.startsWith('/claim-barred'));
        expect(records.map((r) => [r.method, r.route, r.status, r.userId, r.params]).sort()).toEqual([
          ['DELETE', '/tags/:tag/moderators/:userId', 200, mod.userId, { tag: 'cars', userId: alice.userId }],
          ['POST', '/tags/:tag/claim', 201, alice.userId, { tag: 'cars' }],
          ['PUT', '/claim-barred/:userId', 201, mod.userId, { userId: alice.userId }],
        ]);
      });

      describe('a user who is barred from claiming', () => {
        const BARRED = ['claims_barred', 'A moderator barred you from claiming hashtags on this server. Nothing else changes: the hashtags you moderate are still yours to moderate.'];
        const UNBARRED = ['claims_unbarred', 'You can claim hashtags on this server again.'];
        const bar = (by: User | null, u: User, payload?: Record<string, unknown>) => req(by, 'PUT', `/claim-barred/${u.userId}`, payload);
        const unbar = (by: User | null, u: User) => req(by, 'DELETE', `/claim-barred/${u.userId}`);
        const whoami = async (u: User) => ok(await req(u, 'GET', '/whoami')) as { claimsBarred: boolean; banned: boolean; moderates: string[] };

        it('claims no hashtag until an admin or a server moderator lets them again, and is told of both', async () => {
          const { root, mod, alice, bob } = await setup();
          ok(await claim(alice, 'cars'), 201);
          expect((await whoami(alice)).claimsBarred).toBe(false);

          const barredAt = now();
          const barred = { userId: alice.userId, username: 'alice', barredAt, reason: 'Sits on hashtags.' };
          expect(ok(await bar(mod, alice, { reason: 'Sits on hashtags.' }), 201)).toEqual({ ...barred, alreadyBarred: false });
          // Once: the first bar stands, with its time and its reason, and the user isn't told again.
          ctx.clock.now += HOUR;
          expect(ok(await bar(root, alice, { reason: 'Again.' }))).toEqual({ ...barred, alreadyBarred: true });
          expect(await told(alice)).toEqual([BARRED]);

          expect(await refused(claim(alice, 'bikes'))).toEqual([403, 'a moderator barred you from claiming hashtags on this server']);
          expect(await moderatorsOf('bikes')).toEqual({ tag: 'bikes', moderators: [] });
          // A claim that is refused costs none of the day's claims, and tells the staff nothing.
          expect(await notices(root, 'bikes')).toEqual([]);

          // Their key says so, and nobody else's does.
          expect(await whoami(alice)).toMatchObject({ claimsBarred: true, banned: false, moderates: ['cars'] });
          expect((await whoami(bob)).claimsBarred).toBe(false);

          // Nothing else changes. The hashtag they claimed before is theirs still, to moderate and to appoint to,
          // until someone ends that too; they post; and they can be appointed to another.
          expect(await moderates(alice, 'cars')).toBe(true);
          ok(await req(alice, 'PUT', `/tags/cars/moderators/${bob.userId}`), 201);
          await post(alice, 'A car #cars');
          ok(await req(root, 'PUT', `/tags/boats/moderators/${alice.userId}`), 201);
          expect(await moderates(alice, 'boats')).toBe(true);
          expect(ok(await removeModerator(mod, 'cars', alice))).toMatchObject({ wasModerator: true });
          expect(await moderates(alice, 'cars')).toBe(false);

          // Let again, by either: once, and the user is told.
          expect(ok(await unbar(root, alice))).toEqual({ userId: alice.userId, wasBarred: true });
          expect(ok(await unbar(mod, alice))).toEqual({ userId: alice.userId, wasBarred: false });
          expect((await whoami(alice)).claimsBarred).toBe(false);
          expect(ok(await claim(alice, 'bikes'), 201)).toMatchObject({ tag: 'bikes', alreadyModerator: false });
          expect((await told(alice)).filter(([kind]) => kind!.startsWith('claims_'))).toEqual([BARRED, UNBARRED]);
        });

        it('is listed for the admins and the server moderators, most recently barred first, a page at a time', async () => {
          const { root, mod, alice, bob, carol } = await setup();
          expect(ok(await req(mod, 'GET', '/claim-barred'))).toEqual({ barred: [], nextCursor: null });

          const first = now();
          ok(await bar(mod, alice, { reason: 'Sits on hashtags.' }), 201);
          ctx.clock.now += 1000;
          const second = now();
          ok(await bar(root, bob), 201);
          ctx.clock.now += 1000;
          ok(await bar(root, carol), 201);

          const alices = { userId: alice.userId, username: 'alice', barredAt: first, reason: 'Sits on hashtags.', barredBy: { userId: mod.userId, username: 'mod' } };
          const bobs = { userId: bob.userId, username: 'bob', barredAt: second, reason: null, barredBy: { userId: root.userId, username: 'root' } };
          const page = ok(await req(root, 'GET', '/claim-barred?limit=2'));
          expect(page.barred.map((b: { username: string }) => b.username)).toEqual(['carol', 'bob']);
          expect(page.barred[1]).toEqual(bobs);
          expect(page.nextCursor).toEqual(expect.any(String));
          expect(ok(await req(mod, 'GET', `/claim-barred?limit=2&cursor=${page.nextCursor}`))).toEqual({ barred: [alices], nextCursor: null });

          // One who is let again is listed no more, and neither is an account that is closed.
          ok(await unbar(mod, carol));
          ok(await req(bob, 'DELETE', `/users/${bob.userId}`));
          expect(ok(await req(mod, 'GET', '/claim-barred'))).toEqual({ barred: [alices], nextCursor: null });

          expect((await req(alice, 'GET', '/claim-barred')).statusCode).toBe(403);
          expect((await req(null, 'GET', '/claim-barred')).statusCode).toBe(401);
        });

        it('is barred, and let again, only by an admin or a server moderator', async () => {
          const { root, mod, alice, bob } = await setup();
          const only = 'only an admin or a server moderator can do this';
          ok(await req(root, 'PUT', `/tags/cars/moderators/${bob.userId}`), 201);
          // Not a user with no role, not a hashtag's moderator, and nobody without a key.
          expect(await refused(bar(alice, bob))).toEqual([403, only]);
          expect(await refused(bar(bob, alice))).toEqual([403, only]);
          expect((await bar(null, alice)).statusCode).toBe(401);
          ok(await bar(mod, alice), 201);
          expect(await refused(unbar(bob, alice))).toEqual([403, only]);
          expect(await refused(unbar(alice, alice))).toEqual([403, only]);
          expect((await unbar(null, alice)).statusCode).toBe(401);
          expect((await whoami(alice)).claimsBarred).toBe(true);

          // Only users there are, and with a reason of the length a ban's may have.
          expect((await bar(mod, { ...alice, userId: NO_RULE })).statusCode).toBe(404);
          expect(ok(await unbar(mod, { ...alice, userId: NO_RULE }))).toEqual({ userId: NO_RULE, wasBarred: false });
          expect((await bar(mod, bob, { reason: 'x'.repeat(501) })).statusCode).toBe(400);
          expect((await whoami(bob)).claimsBarred).toBe(false);
        });
      });
    });

    describe("a hashtag's moderators", () => {
      const NOT_THEIRS = 'only an admin or a moderator of #cars can do this';
      const CAN_REMOVE = 'only an admin, a server moderator or a moderator of #cars can do this';
      const JOINED_BEFORE = 'you can remove only the moderators of #cars who became one after you, and yourself';
      const appoint = (by: User | null, tag: string, u: User) => req(by, 'PUT', `/tags/${tag}/moderators/${u.userId}`);
      const remove = (by: User | null, tag: string, u: User) => req(by, 'DELETE', `/tags/${tag}/moderators/${u.userId}`);
      const names = async (tag: string) => (await moderatorsOf(tag)).moderators.map((m) => m.username);

      it("has a hashtag's moderators appoint others to it, as an admin does, and nobody else", async () => {
        const { root, mod, alice, bob, carol } = await setup();
        ok(await appoint(root, 'cars', alice), 201);
        ctx.clock.now += 1000;

        // Not a user with no role, not a server moderator, and not a moderator of another hashtag.
        ok(await appoint(root, 'trucks', carol), 201);
        expect(await refused(appoint(bob, 'cars', bob))).toEqual([403, NOT_THEIRS]);
        expect(await refused(appoint(mod, 'cars', bob))).toEqual([403, NOT_THEIRS]);
        expect(await refused(appoint(carol, 'cars', bob))).toEqual([403, NOT_THEIRS]);
        expect((await appoint(null, 'cars', bob)).statusCode).toBe(401);

        // One of its own: whoever they appoint moderates it as they do, and appoints in turn.
        const since = now();
        expect(ok(await appoint(alice, 'Cars', bob), 201)).toEqual({ tag: 'cars', userId: bob.userId, since, alreadyModerator: false });
        ctx.clock.now += 1000;
        expect(ok(await appoint(alice, 'cars', bob))).toEqual({ tag: 'cars', userId: bob.userId, since, alreadyModerator: true });
        expect(await moderates(bob, 'cars')).toBe(true);
        expect(await moderates(bob, 'trucks')).toBe(false);
        ok(await appoint(bob, 'cars', carol), 201);
        expect(await names('cars')).toEqual(['alice', 'bob', 'carol']);
        // Only to the hashtag they moderate, and only users there are.
        expect((await appoint(alice, 'trucks', bob)).statusCode).toBe(403);
        expect((await appoint(alice, 'cars', { ...bob, userId: NO_RULE })).statusCode).toBe(404);
      });

      it("has a hashtag's moderator remove those who became one after them, and themselves, and an admin or a server moderator anyone", async () => {
        const { root, mod, alice, bob, carol } = await setup();
        ok(await appoint(root, 'cars', alice), 201);
        ctx.clock.now += 1000;
        ok(await appoint(alice, 'cars', bob), 201);
        ctx.clock.now += 1000;
        ok(await appoint(bob, 'cars', carol), 201);

        // Nobody who was there before them: whoever a moderator brought in can't turn them out.
        expect(await refused(remove(bob, 'cars', alice))).toEqual([403, JOINED_BEFORE]);
        expect(await refused(remove(carol, 'cars', bob))).toEqual([403, JOINED_BEFORE]);
        expect(await names('cars')).toEqual(['alice', 'bob', 'carol']);

        // Those who came after them, whoever appointed them.
        expect(ok(await remove(alice, 'cars', carol))).toEqual({ tag: 'cars', userId: carol.userId, wasModerator: true });
        expect(ok(await remove(alice, 'cars', carol))).toEqual({ tag: 'cars', userId: carol.userId, wasModerator: false });
        expect(await moderates(carol, 'cars')).toBe(false);
        // Who is one no more removes nobody, and neither does a moderator of another hashtag.
        expect(await refused(remove(carol, 'cars', bob))).toEqual([403, CAN_REMOVE]);
        ok(await appoint(root, 'trucks', carol), 201);
        expect(await refused(remove(carol, 'cars', bob))).toEqual([403, CAN_REMOVE]);
        expect((await remove(null, 'cars', bob)).statusCode).toBe(401);

        // One who is appointed again is there since then: after those who stayed.
        ctx.clock.now += 1000;
        ok(await appoint(bob, 'cars', carol), 201);
        expect(ok(await remove(bob, 'cars', carol))).toMatchObject({ wasModerator: true });

        // Themselves. An admin and a server moderator remove anyone, whenever they became one: neither has to
        // moderate the hashtag, or to have been there first. A hashtag left with no moderator can be claimed again.
        expect(ok(await remove(bob, 'cars', bob))).toMatchObject({ wasModerator: true });
        expect(await names('cars')).toEqual(['alice']);
        ctx.clock.now += 1000;
        ok(await appoint(alice, 'cars', bob), 201);
        expect(ok(await remove(mod, 'cars', alice))).toEqual({ tag: 'cars', userId: alice.userId, wasModerator: true });
        expect(await names('cars')).toEqual(['bob']);
        expect(ok(await remove(root, 'cars', bob))).toMatchObject({ wasModerator: true });
        expect(await names('cars')).toEqual([]);
        ok(await claim(bob, 'cars'), 201);
        // What a server moderator can't do is appoint: that is still the hashtag's moderators' and an admin's.
        expect(await refused(appoint(mod, 'cars', alice))).toEqual([403, NOT_THEIRS]);
      });

      it('tells a user that they were made a moderator of a hashtag, and that they are one no more, unless they did it themselves', async () => {
        const { root, alice, bob } = await setup();
        /** A user's notices of moderating a hashtag, oldest first: the kind of each, its hashtag, and what it says. */
        const told = async (u: User) =>
          (ok(await req(u, 'GET', `/users/${u.userId}/inbox`)).inbox as { kind: string; tag?: string; text: string }[])
            .filter((m) => m.kind.startsWith('tag_moderator_'))
            .map((m) => [m.kind, m.tag, m.text])
            .reverse();
        const added = ['tag_moderator_added', 'cars', 'You were made a moderator of #cars.'];
        const removed = ['tag_moderator_removed', 'cars', 'You are no longer a moderator of #cars.'];

        // Appointed by an admin, or by one of the hashtag's moderators: once, and whoever appointed them is told nothing.
        ok(await appoint(root, 'cars', alice), 201);
        ok(await appoint(root, 'cars', alice));
        expect(await told(alice)).toEqual([added]);
        ctx.clock.now += 1000;
        ok(await appoint(alice, 'cars', bob), 201);
        expect(await told(bob)).toEqual([added]);
        expect(await told(alice)).toEqual([added]);
        expect(await told(root)).toEqual([]);

        // Removed: once.
        ctx.clock.now += 1000;
        ok(await remove(alice, 'cars', bob));
        ok(await remove(alice, 'cars', bob));
        expect(await told(bob)).toEqual([added, removed]);

        // Nobody is told of what they did themselves: one who leaves, and an admin who appoints themselves.
        ok(await remove(alice, 'cars', alice));
        expect(await told(alice)).toEqual([added]);
        ok(await appoint(root, 'cars', root), 201);
        expect(await told(root)).toEqual([]);
        // An admin's removal is told as a moderator's is.
        ctx.clock.now += 1000;
        ok(await appoint(root, 'cars', alice), 201);
        ctx.clock.now += 1000;
        ok(await remove(root, 'cars', alice));
        expect(await told(alice)).toEqual([added, added, removed]);
      });

      it('tells a user who claimed a hashtag nothing of it, and nothing when an admin appoints them to it after', async () => {
        const { root, alice } = await setup();
        const since = now();
        ok(await claim(alice, 'cars'), 201);
        ctx.clock.now += 1000;
        expect(ok(await appoint(root, 'cars', alice))).toEqual({ tag: 'cars', userId: alice.userId, since, alreadyModerator: true });
        expect(ok(await req(alice, 'GET', `/users/${alice.userId}/inbox`)).inbox).toEqual([]);
      });

      it('lets neither of two moderators appointed at the same moment remove the other', async () => {
        const { root, alice, bob } = await setup();
        ok(await appoint(root, 'cars', alice), 201);
        ok(await appoint(root, 'cars', bob), 201);
        expect(await refused(remove(alice, 'cars', bob))).toEqual([403, JOINED_BEFORE]);
        expect(await refused(remove(bob, 'cars', alice))).toEqual([403, JOINED_BEFORE]);
      });
    });

    describe('a moderator who leaves their hashtag unmoderated', () => {
      const LAPSED = (tag: string) => ['tag_moderator_lapsed', tag, `You are no longer a moderator of #${tag}: you went too long without moderating it.`];
      const appoint = (by: User, tag: string, u: User) => req(by, 'PUT', `/tags/${tag}/moderators/${u.userId}`);
      const names = async (tag: string) => (await moderatorsOf(tag)).moderators.map((m) => m.username);
      /** A user's notices of no longer moderating a hashtag, oldest first: the kind of each, its hashtag, and what it says. */
      const told = async (u: User) =>
        (ok(await req(u, 'GET', `/users/${u.userId}/inbox`)).inbox as { kind: string; tag?: string; text: string }[])
          .filter((m) => m.kind === 'tag_moderator_lapsed' || m.kind === 'tag_moderator_removed')
          .map((m) => [m.kind, m.tag, m.text])
          .reverse();
      /** When `u` last did something as a moderator of `tag`, as their row has it: undefined for one who has none. */
      const actedAt = async (tag: string, u: User) =>
        (await ctx.db.selectFrom('tag_moderators').select('acted_at').where('tag', '=', tag).where('user_id', '=', u.userId).executeTakeFirst())?.acted_at;

      it('ends the time of a moderator who did nothing as one for a year, tells them, and leaves the hashtag to be claimed again', async () => {
        const { root, alice, bob } = await setup();
        ok(await appoint(root, 'cars', alice), 201);
        expect(await actedAt('cars', alice)).toBe(ctx.clock.now);

        // A day short of the year, they are its moderator still.
        ctx.clock.now += 364 * DAY;
        await ctx.compact();
        expect(await names('cars')).toEqual(['alice']);
        expect(await told(alice)).toEqual([]);

        ctx.clock.now += DAY;
        await ctx.compact();
        expect(await names('cars')).toEqual([]);
        expect(await moderates(alice, 'cars')).toBe(false);
        expect(await told(alice)).toEqual([LAPSED('cars')]);
        // Once: the runs after it find nothing to end.
        await ctx.compact();
        expect(await told(alice)).toEqual([LAPSED('cars')]);

        // The hashtag has no moderator, so it is anyone's to claim, and whoever a claim makes its moderator is counted from then.
        ok(await claim(bob, 'cars'), 201);
        expect(await names('cars')).toEqual(['bob']);
        expect(await actedAt('cars', bob)).toBe(ctx.clock.now);
        ctx.clock.now += 364 * DAY;
        await ctx.compact();
        expect(await names('cars')).toEqual(['bob']);
        ctx.clock.now += DAY;
        await ctx.compact();
        expect(await names('cars')).toEqual([]);
        expect(await told(bob)).toEqual([LAPSED('cars')]);
      });

      it('counts the year from the last thing a moderator did as one, whatever it was, and neither reading nor a request that is refused is one', async () => {
        const { root, alice, bob, carol } = await setup();
        ok(await appoint(root, 'cars', alice), 201);
        ok(await appoint(root, 'cars', bob), 201);
        const since = ctx.clock.now;
        const contentId = await post(carol, 'A car #cars');
        let ruleId = '';
        const words = { words: ['spam'] };

        const actions: [string, () => Promise<LightMyRequestResponse>][] = [
          ['approves a post under it', () => req(alice, 'PUT', `/content/${contentId}/tags/cars`)],
          ['approves it again, which changes nothing', () => req(alice, 'PUT', `/content/${contentId}/tags/cars`)],
          ['removes the hashtag from a post', () => req(alice, 'DELETE', `/content/${contentId}/tags/cars`, { reason: 'No car.' })],
          ['mutes a user on it', () => req(alice, 'PUT', `/tags/cars/muted/${carol.userId}`)],
          ['ends a mute', () => req(alice, 'DELETE', `/tags/cars/muted/${carol.userId}`)],
          ['adds to its blocked words', () => req(alice, 'POST', '/tags/cars/blocked-words', words)],
          ['takes from its blocked words', () => req(alice, 'DELETE', '/tags/cars/blocked-words', words)],
          ['adds a rule', async () => {
            const res = await req(alice, 'POST', '/tags/cars/rules', { text: 'Cars only.' });
            ruleId = res.json().ruleId;
            return res;
          }],
          ['changes a rule', () => req(alice, 'PATCH', `/tags/cars/rules/${ruleId}`, { text: 'Cars, and only cars.' })],
          ['removes a rule', () => req(alice, 'DELETE', `/tags/cars/rules/${ruleId}`)],
          ['appoints a moderator', () => appoint(alice, 'cars', carol)],
          ['removes a moderator', () => req(alice, 'DELETE', `/tags/cars/moderators/${carol.userId}`)],
        ];
        for (const [what, act] of actions) {
          ctx.clock.now += DAY;
          const res = await act();
          expect(res.statusCode, `${what}: ${res.body}`).toBeLessThan(300);
          expect(await actedAt('cars', alice), what).toBe(ctx.clock.now);
        }
        const last = ctx.clock.now;

        // Reading what a moderator reads is not moderating.
        ctx.clock.now += DAY;
        for (const url of ['/tags/cars/muted', '/tags/cars/blocked-words', '/tags/cars/rules', '/tags/cars/moderators', '/tags/cars/log']) ok(await req(alice, 'GET', url));
        // Nor is asking for what is refused: a moderator who became one at the same moment isn't theirs to remove, and another hashtag isn't theirs at all.
        expect((await req(alice, 'DELETE', `/tags/cars/moderators/${bob.userId}`)).statusCode).toBe(403);
        expect((await req(alice, 'POST', '/tags/trucks/blocked-words', words)).statusCode).toBe(403);
        expect((await req(alice, 'POST', '/tags/cars/rules', { text: '' })).statusCode).toBe(400);
        expect(await actedAt('cars', alice)).toBe(last);
        // What one moderator does says nothing of another, and an admin, who has no row, leaves none.
        expect(await actedAt('cars', bob)).toBe(since);
        expect(await actedAt('cars', root)).toBeUndefined();

        // A year after they became its moderators: the one who did nothing since is one no more, and the other is.
        ctx.clock.now = since + 365 * DAY;
        await ctx.compact();
        expect(await names('cars')).toEqual(['alice']);
        expect(await told(bob)).toEqual([LAPSED('cars')]);
        expect(await told(alice)).toEqual([]);
        // And a year after the last thing they did, so is the other.
        ctx.clock.now = last + 364 * DAY;
        await ctx.compact();
        expect(await names('cars')).toEqual(['alice']);
        ctx.clock.now = last + 365 * DAY;
        await ctx.compact();
        expect(await names('cars')).toEqual([]);
        expect(await told(alice)).toEqual([LAPSED('cars')]);
      });

      it('counts each hashtag by itself: one a moderator leaves is lost, and one they moderate is kept', async () => {
        const { root, mod, alice } = await setup();
        ok(await appoint(root, 'cars', alice), 201);
        ok(await appoint(root, 'trucks', alice), 201);
        // A server moderator who is appointed to a hashtag has a row for it, which they lose as anyone does.
        ok(await appoint(root, 'trucks', mod), 201);

        ctx.clock.now += 200 * DAY;
        ok(await req(alice, 'POST', '/tags/cars/blocked-words', { words: ['spam'] }));
        ctx.clock.now += 200 * DAY;
        await ctx.compact();

        expect(await names('cars')).toEqual(['alice']);
        expect(await names('trucks')).toEqual([]);
        expect(await told(alice)).toEqual([LAPSED('trucks')]);
        expect(await told(mod)).toEqual([LAPSED('trucks')]);
        // Their role is what it was: they moderate every hashtag still.
        expect(await moderates(mod, 'trucks')).toBe(true);
        expect(await moderates(alice, 'trucks')).toBe(false);
      });

      it('takes the number of days from TAG_MODERATOR_INACTIVE_DAYS', async () => {
        const { root, alice } = await setup({ tagging: { moderatorInactiveDays: 30 } });
        ok(await appoint(root, 'cars', alice), 201);
        ctx.clock.now += 29 * DAY;
        await ctx.compact();
        expect(await names('cars')).toEqual(['alice']);
        ctx.clock.now += DAY;
        await ctx.compact();
        expect(await names('cars')).toEqual([]);
        expect(await told(alice)).toEqual([LAPSED('cars')]);
      });

      it("ends no moderator's time where the setting is 0", async () => {
        const { root, alice } = await setup({ tagging: { moderatorInactiveDays: 0 } });
        ok(await appoint(root, 'cars', alice), 201);
        ctx.clock.now += 10 * 365 * DAY;
        await ctx.compact();
        expect(await names('cars')).toEqual(['alice']);
        expect(await told(alice)).toEqual([]);

        // It counts all the same, so a server that sets a number of days later finds every moderator counted.
        await ctx.db.updateTable('tag_moderators').set({ acted_at: null }).execute();
        await ctx.compact();
        expect(await actedAt('cars', alice)).toBe(ctx.clock.now);
      });

      it('counts a moderator there was before the server counted from its next run, however long they were one', async () => {
        const { root, alice } = await setup();
        ok(await appoint(root, 'cars', alice), 201);
        // As the migration leaves the rows it finds: a moderator of ten years, of whom nothing is known.
        await ctx.db.updateTable('tag_moderators').set({ created_at: ctx.clock.now - 10 * 365 * DAY, acted_at: null }).execute();

        await ctx.compact();
        const counted = ctx.clock.now;
        expect(await actedAt('cars', alice)).toBe(counted);
        expect(await names('cars')).toEqual(['alice']);
        expect(await told(alice)).toEqual([]);

        ctx.clock.now = counted + 364 * DAY;
        await ctx.compact();
        expect(await names('cars')).toEqual(['alice']);
        ctx.clock.now = counted + 365 * DAY;
        await ctx.compact();
        expect(await names('cars')).toEqual([]);
        expect(await told(alice)).toEqual([LAPSED('cars')]);
      });
    });

    describe("a hashtag's rules", () => {
      const rulesOf = async (tag: string, u: User | null = null) => ok(await req(u, 'GET', `/tags/${tag}/rules`)) as { tag: string; rules: Omit<Rule, 'tag'>[] };
      const texts = async (tag: string) => (await rulesOf(tag)).rules.map((r) => r.text);
      const add = async (by: User, tag: string, text: string, position?: number) =>
        ok(await req(by, 'POST', `/tags/${tag}/rules`, { text, ...(position !== undefined && { position }) }), 201) as Rule;
      /** A server where alice moderates #news. */
      const moderated = async () => {
        const users = await setup();
        ok(await req(users.root, 'PUT', `/tags/news/moderators/${users.alice.userId}`), 201);
        return users;
      };

      it("has a hashtag's moderators set its rules, which anyone reads", async () => {
        const { root, mod, alice, bob } = await moderated();
        expect(await rulesOf('news')).toEqual({ tag: 'news', rules: [] });

        const at = now();
        const first = await add(alice, 'News', '  Link to your source.  ');
        expect(first).toEqual({ tag: 'news', ruleId: expect.stringMatching(/^[0-9a-f-]{36}$/), position: 1, text: 'Link to your source.', createdAt: at, updatedAt: at });
        // Server moderators and admins moderate every hashtag, and so keep its rules too.
        const second = await add(mod, 'news', 'No rumours.');
        const third = await add(root, 'news', 'English only.');
        expect([second.position, third.position]).toEqual([2, 3]);

        const expected = { tag: 'news', rules: [first, second, third].map(({ tag: _tag, ...rule }) => rule) };
        // To anyone, with a key or without, and however the hashtag is written.
        expect(await rulesOf('news')).toEqual(expected);
        expect(await rulesOf('%23News', bob)).toEqual(expected);

        // They are the hashtag's own: not another hashtag's, and not the server's.
        expect(await rulesOf('sports')).toEqual({ tag: 'sports', rules: [] });
        expect(ok(await req(null, 'GET', '/rules')).rules).toEqual([]);
        ok(await req(root, 'POST', '/rules', { text: 'Be kind.' }), 201);
        expect(await texts('news')).toEqual(['Link to your source.', 'No rumours.', 'English only.']);
      });

      it("has only a hashtag's moderators, server moderators and admins change its rules", async () => {
        const { alice, bob } = await moderated();
        const rule = await add(alice, 'news', 'Link to your source.');
        const only = 'only an admin, a server moderator or a moderator of #news can do this';

        expect(await refused(req(bob, 'POST', '/tags/news/rules', { text: 'Anything goes.' }))).toEqual([403, only]);
        expect(await refused(req(bob, 'PATCH', `/tags/news/rules/${rule.ruleId}`, { text: 'Anything goes.' }))).toEqual([403, only]);
        expect(await refused(req(bob, 'DELETE', `/tags/news/rules/${rule.ruleId}`))).toEqual([403, only]);
        expect((await req(null, 'POST', '/tags/news/rules', { text: 'Anything goes.' })).statusCode).toBe(401);
        expect((await req(null, 'PATCH', `/tags/news/rules/${rule.ruleId}`, { text: 'Anything goes.' })).statusCode).toBe(401);
        expect((await req(null, 'DELETE', `/tags/news/rules/${rule.ruleId}`)).statusCode).toBe(401);
        // A moderator of one hashtag has no say over another's rules.
        expect(await refused(req(alice, 'POST', '/tags/sports/rules', { text: 'Anything goes.' }))).toEqual([403, 'only an admin, a server moderator or a moderator of #sports can do this']);
        expect(await texts('news')).toEqual(['Link to your source.']);
        expect(await texts('sports')).toEqual([]);
      });

      it('has a user who claimed a hashtag set its rules', async () => {
        const { alice } = await setup();
        expect((await req(alice, 'POST', '/tags/cars/rules', { text: 'Cars only.' })).statusCode).toBe(403);
        ok(await req(alice, 'POST', '/tags/cars/claim'), 201);
        expect(await add(alice, 'cars', 'Cars only.')).toMatchObject({ tag: 'cars', position: 1, text: 'Cars only.' });
        expect(await texts('cars')).toEqual(['Cars only.']);
      });

      it("adds a rule at the end or at a place, changes its text or its place, and removes it, as the server's rules are kept", async () => {
        const { root, alice } = await moderated();
        ok(await req(root, 'PUT', `/tags/sports/moderators/${alice.userId}`), 201);
        const created = now();
        const b = await add(alice, 'news', 'B');
        const d = await add(alice, 'news', 'D');
        const a = await add(alice, 'news', 'A', 1);
        expect(await add(alice, 'news', 'C', 3)).toMatchObject({ position: 3 });
        expect(await add(alice, 'news', 'E', 99)).toMatchObject({ position: 5 });
        expect(await texts('news')).toEqual(['A', 'B', 'C', 'D', 'E']);
        for (const payload of [{}, { text: '' }, { text: '   ' }, { text: 'x'.repeat(MAX_RULE_CHARS + 1) }, { text: 'F', position: 0 }, { text: 'F', position: 'first' }]) {
          expect((await req(alice, 'POST', '/tags/news/rules', payload)).statusCode, JSON.stringify(payload).slice(0, 60)).toBe(400);
        }

        const patch = (rule: Rule, payload: Record<string, unknown>, tag = 'news') => req(alice, 'PATCH', `/tags/${tag}/rules/${rule.ruleId}`, payload);
        ctx.clock.now += 60_000;
        expect(ok(await patch(b, { text: ' B, reworded ' }))).toEqual({ ...b, position: 2, text: 'B, reworded', updatedAt: now() });
        expect(ok(await patch(a, { position: 4 }))).toEqual({ ...a, position: 4, updatedAt: now() });
        expect(await texts('news')).toEqual(['B, reworded', 'C', 'D', 'A', 'E']);
        expect(ok(await patch(d, { position: 50, text: 'D, last' }))).toMatchObject({ position: 5, text: 'D, last' });
        expect(await texts('news')).toEqual(['B, reworded', 'C', 'A', 'E', 'D, last']);
        // A rule that only moved because another did hasn't changed, and neither has one told to be what it is.
        const c = (await rulesOf('news')).rules[1]!;
        expect(c).toMatchObject({ text: 'C', position: 2, updatedAt: created });
        expect(ok(await req(alice, 'PATCH', `/tags/news/rules/${c.ruleId}`, { text: 'C', position: 2 }))).toMatchObject({ updatedAt: created });
        expect(await refused(patch(b, {}))).toEqual([400, 'nothing to update: provide text or position']);
        expect(await refused(req(alice, 'PATCH', `/tags/news/rules/${NO_RULE}`, { text: 'Nothing.' }))).toEqual([404, 'rule not found']);

        // A rule is its hashtag's: under another hashtag's address it isn't there, to its moderator either.
        const other = await add(alice, 'sports', 'Scores in the title.');
        expect(await refused(patch(b, { text: 'Moved in' }, 'sports'))).toEqual([404, 'rule not found']);
        expect(ok(await req(alice, 'DELETE', `/tags/sports/rules/${b.ruleId}`))).toEqual({ tag: 'sports', ruleId: b.ruleId, wasThere: false });
        expect(await texts('sports')).toEqual(['Scores in the title.']);
        expect(await texts('news')).toHaveLength(5);

        expect(ok(await req(alice, 'DELETE', `/tags/news/rules/${b.ruleId}`))).toEqual({ tag: 'news', ruleId: b.ruleId, wasThere: true });
        expect(ok(await req(alice, 'DELETE', `/tags/news/rules/${b.ruleId}`))).toEqual({ tag: 'news', ruleId: b.ruleId, wasThere: false });
        expect((await rulesOf('news')).rules.map((r) => [r.position, r.text])).toEqual([[1, 'C'], [2, 'A'], [3, 'E'], [4, 'D, last']]);
        // The other hashtag's rules were left as they were all along.
        expect((await rulesOf('sports')).rules).toMatchObject([{ ruleId: other.ruleId, position: 1 }]);
      });

      it(`has at most ${MAX_RULES} rules for a hashtag, whatever the others have`, async () => {
        const { root, alice } = await moderated();
        for (let n = 1; n <= MAX_RULES; n++) await add(alice, 'news', `Rule ${n}`);
        expect(await refused(req(alice, 'POST', '/tags/news/rules', { text: 'One too many.' }))).toEqual([409, `a hashtag can have at most ${MAX_RULES} rules: remove one first`]);
        expect(await add(root, 'sports', 'Room here.')).toMatchObject({ position: 1 });
        const { rules } = await rulesOf('news');
        ok(await req(alice, 'DELETE', `/tags/news/rules/${rules[0]!.ruleId}`));
        expect(await add(alice, 'news', 'Room for one.')).toMatchObject({ position: MAX_RULES });
      });
    });

    describe("a post's record of what moderators did to it", () => {
      const read = async (contentId: string, u: User | null = null) => ok(await req(u, 'GET', `/content/${contentId}`)) as { tags: string[]; moderation?: Action[] };
      const rows = (contentId: string) =>
        ctx.db.selectFrom('tag_moderation_log').select(['tag', 'decision', 'moderator_id', 'moderator_role', 'reason']).where('content_id', '=', contentId).orderBy('created_at').execute();

      it('says on the post which hashtag a moderator approved it under or removed from it, as what, when and why', async () => {
        const { root, mod, alice, bob, carol } = await setup();
        ok(await req(root, 'PUT', `/tags/cars/moderators/${bob.userId}`), 201);
        const contentId = await post(alice, 'A boat, mostly #cars #news #boats');
        expect(await read(contentId)).not.toHaveProperty('moderation');

        ctx.clock.now += 1000;
        const approvedAt = now();
        ok(await req(bob, 'PUT', `/content/${contentId}/tags/cars`), 201);
        const approved: Action = { action: 'tag_approved', tag: 'cars', by: 'tag_moderator', at: approvedAt, text: 'This post was approved under #cars by a moderator of the hashtag.' };
        expect((await read(contentId)).moderation).toEqual([approved]);
        // An approval that was there already isn't one more thing that happened.
        ctx.clock.now += 1000;
        expect(ok(await req(bob, 'PUT', `/content/${contentId}/tags/cars`))).toMatchObject({ alreadyApproved: true });
        expect((await read(contentId)).moderation).toEqual([approved]);

        // The same moderator thinks again, and says why. The response is what it always was.
        ctx.clock.now += 1000;
        const removedAt = now();
        expect(ok(await req(bob, 'DELETE', `/content/${contentId}/tags/cars`, { reason: '  it has no cars in it  ' }))).toEqual({ contentId, tag: 'cars', tags: ['news', 'boats'], muted: false });
        const removed: Action = {
          action: 'tag_removed',
          tag: 'cars',
          by: 'tag_moderator',
          reason: 'it has no cars in it',
          at: removedAt,
          text: '#cars was removed from this post by a moderator of the hashtag: it has no cars in it',
        };
        expect((await read(contentId)).moderation).toEqual([approved, removed]);

        // A server moderator and an admin are named as what they are, and a removal needs no reason.
        ctx.clock.now += 1000;
        const byMod: Action = { action: 'tag_removed', tag: 'news', by: 'server_moderator', at: now(), text: '#news was removed from this post by a server moderator.' };
        ok(await req(mod, 'DELETE', `/content/${contentId}/tags/news`));
        ctx.clock.now += 1000;
        const byAdmin: Action = { action: 'tag_removed', tag: 'boats', by: 'admin', reason: 'Not a boat either.', at: now(), text: '#boats was removed from this post by an admin: Not a boat either.' };
        ok(await req(root, 'DELETE', `/content/${contentId}/tags/boats`, { reason: 'Not a boat either.', mute: true }));
        const all = [approved, removed, byMod, byAdmin];

        // To anyone who reads the post: its publisher, another user, and someone with no key. None of them is told who.
        expect((await read(contentId)).moderation).toEqual(all);
        expect((await read(contentId, alice)).moderation).toEqual(all);
        expect((await read(contentId, carol)).moderation).toEqual(all);
        expect(JSON.stringify((await read(contentId)).moderation)).not.toContain(bob.userId);
        // The row says who, which is for those who moderate the hashtag to be told.
        expect(await rows(contentId)).toEqual([
          { tag: 'cars', decision: 'approved', moderator_id: bob.userId, moderator_role: 'tag_moderator', reason: null },
          { tag: 'cars', decision: 'removed', moderator_id: bob.userId, moderator_role: 'tag_moderator', reason: 'it has no cars in it' },
          { tag: 'news', decision: 'removed', moderator_id: mod.userId, moderator_role: 'server_moderator', reason: null },
          { tag: 'boats', decision: 'removed', moderator_id: root.userId, moderator_role: 'admin', reason: 'Not a boat either.' },
        ]);

        // It stays as it is once the compactor has taken the hashtags off the post.
        await ctx.compact();
        const after = await read(contentId);
        expect(after.tags).toEqual([]);
        expect(after.moderation).toEqual(all);
      });

      it('says who decided to those who moderate the hashtag it was decided under, and to nobody else', async () => {
        const { root, mod, alice, bob, carol } = await setup();
        ok(await req(root, 'PUT', `/tags/cars/moderators/${bob.userId}`), 201);
        ok(await req(root, 'PUT', `/tags/cars/moderators/${carol.userId}`), 201);
        const contentId = await post(alice, 'A boat, mostly #cars #news');
        ctx.clock.now += 1000;
        ok(await req(bob, 'PUT', `/content/${contentId}/tags/cars`), 201);
        ctx.clock.now += 1000;
        ok(await req(mod, 'DELETE', `/content/${contentId}/tags/news`, { reason: 'Not news.' }));
        /** Each decision's hashtag, as what it was made, and who made it, as far as `u` is told. */
        const who = async (u: User | null) => (await read(contentId, u)).moderation!.map((a) => [a.tag, a.by, a.moderator]);
        const bobs = { userId: bob.userId, username: 'bob' };
        const mods = { userId: mod.userId, username: 'mod' };

        // The hashtag's other moderator, and the one who decided: of what was decided under their hashtag, and not under another.
        const underCars = [['cars', 'tag_moderator', bobs], ['news', 'server_moderator', undefined]];
        expect(await who(carol)).toEqual(underCars);
        expect(await who(bob)).toEqual(underCars);
        // Server moderators and admins moderate every hashtag.
        const all = [['cars', 'tag_moderator', bobs], ['news', 'server_moderator', mods]];
        expect(await who(mod)).toEqual(all);
        expect(await who(root)).toEqual(all);

        // Not the post's publisher, not a reader with no key, and not one whose key is wrong, who reads the post as anyone does.
        for (const u of [alice, null, { ...carol, apiKey: alice.apiKey }]) {
          const { moderation } = await read(contentId, u);
          expect(moderation).toHaveLength(2);
          for (const action of moderation!) expect(action).not.toHaveProperty('moderator');
        }
        // The words say as what, to everyone.
        expect((await read(contentId, root)).moderation!.map((a) => a.text)).toEqual((await read(contentId)).moderation!.map((a) => a.text));

        // One who moderates the hashtag no more is told no more.
        ok(await req(root, 'DELETE', `/tags/cars/moderators/${carol.userId}`));
        expect(await who(carol)).toEqual([['cars', 'tag_moderator', undefined], ['news', 'server_moderator', undefined]]);
      });

      it('takes a reason of a few words, and none that is empty or too long', async () => {
        const { root, alice } = await setup();
        const contentId = await post(alice, 'Something #news');
        for (const reason of ['', '   ', 'x'.repeat(MAX_REASON_CHARS + 1), 7]) {
          expect((await req(root, 'DELETE', `/content/${contentId}/tags/news`, { reason })).statusCode, String(reason).slice(0, 20)).toBe(400);
        }
        expect(await read(contentId)).not.toHaveProperty('moderation');
        ok(await req(root, 'DELETE', `/content/${contentId}/tags/news`, { reason: 'x'.repeat(MAX_REASON_CHARS) }));
        expect((await read(contentId)).moderation).toMatchObject([{ action: 'tag_removed', reason: 'x'.repeat(MAX_REASON_CHARS) }]);
      });

      it('writes nothing down for a decision that was refused', async () => {
        const { root, alice, bob } = await setup();
        const contentId = await post(alice, 'Something #news');
        expect((await req(bob, 'DELETE', `/content/${contentId}/tags/news`, { reason: 'I say so.' })).statusCode).toBe(403);
        expect((await req(bob, 'PUT', `/content/${contentId}/tags/news`)).statusCode).toBe(403);
        expect((await req(root, 'DELETE', `/content/${contentId}/tags/sports`, { reason: 'Not sports.' })).statusCode).toBe(404);
        expect((await req(root, 'PUT', `/content/${contentId}/tags/sports`)).statusCode).toBe(404);
        expect(await read(contentId)).not.toHaveProperty('moderation');
        expect(await rows(contentId)).toEqual([]);
      });

      it('keeps the record when the moderator is gone, and deletes it with the post', async () => {
        const { root, alice, bob } = await setup();
        ok(await req(root, 'PUT', `/tags/news/moderators/${bob.userId}`), 201);
        const contentId = await post(alice, 'Something #news #sports');
        const other = await post(alice, 'Something else #news');
        ok(await req(bob, 'DELETE', `/content/${contentId}/tags/news`, { reason: 'Old news.' }));
        ok(await req(bob, 'PUT', `/content/${other}/tags/news`), 201);

        ok(await req(bob, 'DELETE', `/users/${bob.userId}`));
        await ctx.compact();
        expect(await ctx.db.selectFrom('users').select('id').where('id', '=', bob.userId).execute()).toEqual([]);
        expect((await read(contentId)).moderation).toMatchObject([{ action: 'tag_removed', tag: 'news', by: 'tag_moderator', reason: 'Old news.' }]);
        expect(await rows(contentId)).toMatchObject([{ moderator_id: null, moderator_role: 'tag_moderator' }]);
        // Who it was is gone with them, which those who would be told are told.
        expect((await read(contentId)).moderation![0]).not.toHaveProperty('moderator');
        expect((await read(contentId, root)).moderation).toMatchObject([{ by: 'tag_moderator', moderator: null }]);
        const log = ok(await req(root, 'GET', '/tags/news/log')).log as Entry[];
        expect(log.map((e) => [e.contentId, e.action, e.moderator]).sort()).toEqual([[contentId, 'tag_removed', null], [other, 'tag_approved', null]].sort());

        ok(await req(alice, 'DELETE', `/content/${contentId}`), 202);
        for (let i = 0; i < 3; i++) await ctx.compact();
        expect((await req(null, 'GET', `/content/${contentId}`)).statusCode).toBe(404);
        expect(await rows(contentId)).toEqual([]);
        expect(await rows(other)).toHaveLength(1);
      });
    });

    describe("a hashtag's log", () => {
      const logOf = async (tag: string, u: User | null = null, query = '') => ok(await req(u, 'GET', `/tags/${tag}/log${query}`)) as { tag: string; log: Entry[]; nextCursor: string | null };
      /** The posts of a hashtag's log as `u` is given it, newest decision first. */
      const listed = async (tag: string, u: User | null = null) => (await logOf(tag, u)).log.map((e) => e.contentId);

      it('lists what moderators did to the posts under a hashtag, newest first, to anyone, and says who did it to those who moderate the hashtag', async () => {
        const { root, mod, alice, bob, carol } = await setup();
        ok(await req(root, 'PUT', `/tags/cars/moderators/${bob.userId}`), 201);
        ok(await req(root, 'PUT', `/tags/trucks/moderators/${carol.userId}`), 201);
        const car = await post(alice, 'A car #cars #news');
        const boat = await post(carol, 'A boat #cars');
        ctx.clock.now += 1000;
        const approvedAt = now();
        ok(await req(bob, 'PUT', `/content/${car}/tags/cars`), 201);
        ctx.clock.now += 1000;
        const removedAt = now();
        ok(await req(mod, 'DELETE', `/content/${boat}/tags/cars`, { reason: 'A boat.' }));
        ctx.clock.now += 1000;
        ok(await req(root, 'DELETE', `/content/${car}/tags/news`));

        const approved: Entry = {
          contentId: car,
          publisher: { userId: alice.userId, username: 'alice' },
          action: 'tag_approved',
          tag: 'cars',
          by: 'tag_moderator',
          at: approvedAt,
          text: 'This post was approved under #cars by a moderator of the hashtag.',
        };
        const removed: Entry = {
          contentId: boat,
          publisher: { userId: carol.userId, username: 'carol' },
          action: 'tag_removed',
          tag: 'cars',
          by: 'server_moderator',
          reason: 'A boat.',
          at: removedAt,
          text: '#cars was removed from this post by a server moderator: A boat.',
        };

        // To anyone, with a key or without, and however the hashtag is written: as what each was done, and not by whom.
        const unnamed = { tag: 'cars', log: [removed, approved], nextCursor: null };
        expect(await logOf('cars')).toEqual(unnamed);
        expect(await logOf('%23Cars', alice)).toEqual(unnamed);
        // A moderator of another hashtag is anyone, here.
        expect(await logOf('cars', carol)).toEqual(unnamed);

        // Those who moderate it are told who: its own moderators, server moderators and admins.
        const named = { tag: 'cars', log: [{ ...removed, moderator: { userId: mod.userId, username: 'mod' } }, { ...approved, moderator: { userId: bob.userId, username: 'bob' } }], nextCursor: null };
        for (const u of [bob, mod, root]) expect(await logOf('cars', u)).toEqual(named);

        // A hashtag's log is its own, and one nobody decided under has none.
        expect((await logOf('news')).log).toMatchObject([{ contentId: car, action: 'tag_removed', tag: 'news', by: 'admin' }]);
        expect(await logOf('trucks', carol)).toEqual({ tag: 'trucks', log: [], nextCursor: null });

        // A key that isn't the user's is refused, as anywhere else, and so is what isn't a hashtag.
        expect((await req({ ...bob, apiKey: alice.apiKey }, 'GET', '/tags/cars/log')).statusCode).toBe(401);
        expect((await req(null, 'GET', '/tags/not-a-tag/log')).statusCode).toBe(400);
      });

      it('gives the log a page at a time, each decision once', async () => {
        const { root, alice } = await setup();
        const posts: string[] = [];
        for (const n of [1, 2, 3]) {
          posts.push(await post(alice, `Post ${n} #news`));
          ctx.clock.now += 1000;
          ok(await req(root, 'PUT', `/content/${posts[n - 1]}/tags/news`), 201);
        }
        // Two at the same instant.
        ok(await req(root, 'DELETE', `/content/${posts[2]}/tags/news`));

        const first = await logOf('news', null, '?limit=3');
        expect(first.log.map((e) => [e.contentId, e.action]).sort()).toEqual([[posts[1], 'tag_approved'], [posts[2], 'tag_approved'], [posts[2], 'tag_removed']].sort());
        expect(first.log[2]).toMatchObject({ contentId: posts[1] });
        expect(first.nextCursor).toEqual(expect.any(String));
        const second = await logOf('news', null, `?limit=3&cursor=${first.nextCursor}`);
        expect(second.log.map((e) => [e.contentId, e.action])).toEqual([[posts[0], 'tag_approved']]);
        expect(second.nextCursor).toBeNull();

        // One at a time, the two of one instant are each given once.
        const seen: string[] = [];
        for (let cursor: string | null = '', pages = 0; cursor !== null && pages < 10; pages++) {
          const page = await logOf('news', null, `?limit=1${cursor && `&cursor=${cursor}`}`);
          seen.push(...page.log.map((e) => `${e.contentId} ${e.action}`));
          cursor = page.nextCursor;
        }
        expect(seen).toHaveLength(4);
        expect(new Set(seen).size).toBe(4);
        expect(seen.slice(2)).toEqual([`${posts[1]} tag_approved`, `${posts[0]} tag_approved`]);

        expect((await req(null, 'GET', '/tags/news/log?cursor=nope')).statusCode).toBe(400);
        expect((await req(null, 'GET', '/tags/news/log?limit=0')).statusCode).toBe(400);
      });

      it('leaves out a post that is being deleted, and gives one that is withheld from readers to server moderators and admins only', async () => {
        const { root, mod, alice, bob } = await setup({ trust: { deleteBelow: 0 } });
        ok(await req(root, 'POST', '/moderation/blocked-words', { words: ['spam'] }));
        ok(await req(root, 'PUT', `/tags/news/moderators/${bob.userId}`), 201);
        const kept = await post(alice, 'Kept #news');
        const held = await post(alice, 'To be held #news');
        const gone = await post(alice, 'Soon gone #news');
        for (const contentId of [kept, held, gone]) {
          ctx.clock.now += 1000;
          ok(await req(bob, 'PUT', `/content/${contentId}/tags/news`), 201);
        }
        expect(await listed('news')).toEqual([gone, held, kept]);

        // An update the server holds takes the post from its readers, and its entries with it: they are for who reads it in the queue.
        ok(await storeText(alice, 'Spam, as of now #news', { contentId: held }), 202);
        expect((await req(null, 'GET', `/content/${held}`)).statusCode).toBe(404);
        expect(await listed('news')).toEqual([gone, kept]);
        expect(await listed('news', bob)).toEqual([gone, kept]);
        expect(await listed('news', mod)).toEqual([gone, held, kept]);
        expect(await listed('news', root)).toEqual([gone, held, kept]);
        // Once it is accepted, it is back for everyone.
        ok(await req(mod, 'POST', `/moderation/queue/${held}/accept`));
        expect(await listed('news')).toEqual([gone, held, kept]);

        // A post that is being deleted is gone, for everyone, before its rows are.
        ok(await req(alice, 'DELETE', `/content/${gone}`), 202);
        expect(await listed('news')).toEqual([held, kept]);
        expect(await listed('news', root)).toEqual([held, kept]);
        for (let i = 0; i < 3; i++) await ctx.compact();
        expect(await listed('news', root)).toEqual([held, kept]);
      });
    });

    describe('the moderation of several hashtags at once', () => {
      type Moderation = { tag: string; moderators: { userId: string; username: string; since: string }[]; rules: Omit<Rule, 'tag'>[]; blockedWords: string[] | null };
      const moderationOf = async (u: User | null, query: string) => (ok(await req(u, 'GET', `/tags/moderation?${query}`)) as { tags: Moderation[] }).tags;
      /** What a hashtag's own three routes give of it, the last to one who moderates it, put together as GET /tags/moderation gives it. */
      const oneByOne = async (moderator: User, tag: string): Promise<Moderation> => ({
        tag,
        moderators: ok(await req(null, 'GET', `/tags/${tag}/moderators`)).moderators,
        rules: ok(await req(null, 'GET', `/tags/${tag}/rules`)).rules,
        blockedWords: ok(await req(moderator, 'GET', `/tags/${tag}/blocked-words`)).words,
      });
      /** Three hashtags: #cars, which alice claimed and brought bob into, with two rules and two blocked words; #news, which bob moderates, with one of each; and #boats, which has nothing. */
      const hashtags = async () => {
        const users = await setup();
        const { root, alice, bob } = users;
        const claimed = now();
        ok(await claim(alice, 'cars'), 201);
        ctx.clock.now += 1000;
        const appointed = now();
        ok(await req(alice, 'PUT', `/tags/cars/moderators/${bob.userId}`), 201);
        ok(await req(root, 'PUT', `/tags/news/moderators/${bob.userId}`), 201);
        ok(await req(alice, 'POST', '/tags/cars/rules', { text: 'Cars only.' }), 201);
        ok(await req(bob, 'POST', '/tags/cars/rules', { text: 'Read these first.', position: 1 }), 201);
        ok(await req(bob, 'POST', '/tags/news/rules', { text: 'Link to your source.' }), 201);
        ok(await req(alice, 'POST', '/tags/cars/blocked-words', { words: ['Lemon', 'for sale'] }));
        ok(await req(bob, 'POST', '/tags/news/blocked-words', { words: ['rumour'] }));
        return { ...users, claimed, appointed };
      };

      it("gives each hashtag's moderators, rules and blocked words in one answer, as its own routes give them, in the order the hashtags were named", async () => {
        const { root, alice, bob, claimed, appointed } = await hashtags();
        const [cars, news, boats] = await moderationOf(root, 'tags=cars,news,boats');
        expect(cars).toMatchObject({
          tag: 'cars',
          moderators: [
            { userId: alice.userId, username: 'alice', since: claimed },
            { userId: bob.userId, username: 'bob', since: appointed },
          ],
          rules: [
            { position: 1, text: 'Read these first.' },
            { position: 2, text: 'Cars only.' },
          ],
          blockedWords: ['for sale', 'lemon'],
        });
        expect(news).toMatchObject({ tag: 'news', moderators: [{ userId: bob.userId, username: 'bob', since: appointed }], rules: [{ position: 1, text: 'Link to your source.' }], blockedWords: ['rumour'] });
        // A hashtag nobody moderates, with no rules and no post, is there like the others, with nothing in it.
        expect(boats).toEqual({ tag: 'boats', moderators: [], rules: [], blockedWords: [] });
        // Each is what the hashtag's own routes say of it, to the last field.
        for (const of of [cars, news, boats]) expect(of).toEqual(await oneByOne(root, of!.tag));

        // One hashtag is a list of one, and the order is the request's.
        expect(await moderationOf(root, 'tags=news')).toEqual([news]);
        expect(await moderationOf(root, 'tags=boats,news,cars')).toEqual([boats, news, cars]);
      });

      it("gives a hashtag's blocked words only to those who moderate it, and its moderators and rules to anyone", async () => {
        const { root, mod, alice, bob, carol } = await hashtags();
        const asked = 'tags=cars,news,boats';
        const all = await moderationOf(root, asked);
        expect(all.map((of) => of.blockedWords)).toEqual([['for sale', 'lemon'], ['rumour'], []]);
        const words = async (u: User | null) => (await moderationOf(u, asked)).map((of) => of.blockedWords);

        // A server moderator moderates every hashtag, as an admin does.
        expect(await moderationOf(mod, asked)).toEqual(all);
        // A hashtag's moderators: the hashtags that are theirs, and not the others.
        expect(await words(alice)).toEqual([['for sale', 'lemon'], null, null]);
        expect(await words(bob)).toEqual([['for sale', 'lemon'], ['rumour'], null]);
        // Anyone else, with a key or without: none of them, as on GET /tags/:tag/blocked-words, which refuses them.
        expect(await words(carol)).toEqual([null, null, null]);
        expect(await words(null)).toEqual([null, null, null]);
        expect((await req(carol, 'GET', '/tags/cars/blocked-words')).statusCode).toBe(403);
        // The rest is the same for all of them.
        const withoutWords = all.map((of) => ({ ...of, blockedWords: null }));
        for (const u of [alice, bob, carol, null]) expect((await moderationOf(u, asked)).map((of) => ({ ...of, blockedWords: null }))).toEqual(withoutWords);

        // Credentials that aren't a user's are refused, and not answered as if there were none.
        expect((await req({ ...carol, apiKey: alice.apiKey }, 'GET', `/tags/moderation?${asked}`)).statusCode).toBe(401);

        // One who moderates a hashtag no more reads its blocked words no more.
        ok(await req(root, 'DELETE', `/tags/cars/moderators/${bob.userId}`));
        expect(await words(bob)).toEqual([null, ['rumour'], null]);
      });

      it('takes the hashtags separated by commas, as repeated params, or both, each as a path names one, and each once', async () => {
        const { root } = await hashtags();
        const tags = async (query: string) => (await moderationOf(root, query)).map((of) => of.tag);
        expect(await tags('tags=cars&tags=news')).toEqual(['cars', 'news']);
        expect(await tags('tags=cars,news&tags=boats')).toEqual(['cars', 'news', 'boats']);
        // With or without its "#", in any case, with spaces around it.
        expect(await tags('tags=%23Cars,%20NEWS%20')).toEqual(['cars', 'news']);
        // A hashtag named twice is answered once, where it was first named.
        expect(await tags('tags=news,cars,%23News&tags=cars')).toEqual(['news', 'cars']);
        expect(await tags('tags=news,,cars,')).toEqual(['news', 'cars']);

        // One hashtag at least, and nothing that isn't one: the request is refused whole.
        for (const query of ['', 'tags=', 'tags=,', 'tag=news', 'tags=not-a-tag', 'tags=news,not-a-tag', `tags=${'x'.repeat(65)}`, 'tags=*']) {
          expect((await req(root, 'GET', `/tags/moderation?${query}`)).statusCode, query).toBe(400);
        }
      });

      it(`answers about ${MAX_MODERATION_TAGS} hashtags at most`, async () => {
        const { root, alice } = await hashtags();
        const names = Array.from({ length: MAX_MODERATION_TAGS + 1 }, (_, n) => `tag${n}`);
        const most = ['cars', ...names.slice(0, MAX_MODERATION_TAGS - 1)];
        const answered = await moderationOf(alice, `tags=${most.join(',')}`);
        expect(answered.map((of) => of.tag)).toEqual(most);
        expect(answered[0]).toEqual(await oneByOne(root, 'cars'));
        expect(answered.slice(1).every((of) => of.moderators.length === 0 && of.rules.length === 0 && of.blockedWords === null)).toBe(true);
        expect(await refused(req(alice, 'GET', `/tags/moderation?tags=${names.join(',')}`))).toEqual([400, `at most ${MAX_MODERATION_TAGS} hashtags are allowed, got ${MAX_MODERATION_TAGS + 1}`]);
        // It is the hashtags that are counted, not how many times they were named.
        expect(await moderationOf(alice, `tags=${[...most, ...most].join(',')}`)).toEqual(answered);
      });

      it("isn't moderating: reading leaves when a moderator last did something as it was", async () => {
        const { alice } = await hashtags();
        const actedAt = async () => Number((await ctx.db.selectFrom('tag_moderators').select('acted_at').where('tag', '=', 'cars').where('user_id', '=', alice.userId).executeTakeFirstOrThrow()).acted_at);
        const before = await actedAt();
        ctx.clock.now += DAY;
        await moderationOf(alice, 'tags=cars,news');
        expect(await actedAt()).toBe(before);
      });
    });

    describe('the hashtags that have a moderator', () => {
      type Moderated = { tags: { tag: string; moderators: { userId: string; username: string; since: string }[] }[]; nextCursor: string | null };
      const moderated = async (query = '', u: User | null = null) => ok(await req(u, 'GET', `/tags/moderated${query}`)) as Moderated;
      const appoint = async (by: User, tag: string, u: User) => ok(await req(by, 'PUT', `/tags/${tag}/moderators/${u.userId}`), 201);

      it('lists every hashtag that has one, in the order of their names, each with its moderators as its own route gives them, to anyone', async () => {
        const { root, mod, alice, bob, carol } = await setup();
        // A server where nobody was appointed to a hashtag has none, though its admin and its server moderator moderate every hashtag.
        expect(await moderated()).toEqual({ tags: [], nextCursor: null });

        const claimed = now();
        ok(await claim(alice, 'news'), 201);
        ctx.clock.now += 1000;
        const appointed = now();
        await appoint(alice, 'news', bob);
        await appoint(root, 'cars', bob);
        // A hashtag no post uses, which GET /tags doesn't list, and a server moderator who was appointed to one as well.
        await appoint(root, 'boats', carol);
        await appoint(root, 'boats', mod);
        await post(alice, 'A post under a hashtag nobody moderates #trucks');

        const listed = await moderated();
        expect(listed).toEqual({
          tags: [
            {
              tag: 'boats',
              moderators: [
                { userId: carol.userId, username: 'carol', since: appointed },
                { userId: mod.userId, username: 'mod', since: appointed },
              ].sort((a, b) => (a.userId < b.userId ? -1 : 1)),
            },
            { tag: 'cars', moderators: [{ userId: bob.userId, username: 'bob', since: appointed }] },
            {
              tag: 'news',
              moderators: [
                { userId: alice.userId, username: 'alice', since: claimed },
                { userId: bob.userId, username: 'bob', since: appointed },
              ],
            },
          ],
          nextCursor: null,
        });
        // Each is what the hashtag's own route says of it.
        for (const of of listed.tags) expect(of).toEqual(await moderatorsOf(of.tag));
        // With a key or without, whoever asks.
        for (const u of [root, mod, alice, carol]) expect(await moderated('', u)).toEqual(listed);
        expect(ok(await req(null, 'GET', '/tags')).tags.map((t: { tag: string }) => t.tag)).toEqual(['trucks']);

        // A hashtag is listed for as long as it has a moderator: not once its last one was removed, left, or closed their account.
        ok(await req(root, 'DELETE', `/tags/cars/moderators/${bob.userId}`));
        expect((await moderated()).tags.map((of) => of.tag)).toEqual(['boats', 'news']);
        ok(await req(carol, 'DELETE', `/tags/boats/moderators/${carol.userId}`));
        expect((await moderated()).tags).toMatchObject([{ tag: 'boats', moderators: [{ username: 'mod' }] }, { tag: 'news' }]);
        ok(await req(mod, 'DELETE', `/users/${mod.userId}`));
        expect((await moderated()).tags.map((of) => of.tag)).toEqual(['news']);
      });

      it('gives them a page at a time, each hashtag once, with all its moderators', async () => {
        const { root, alice, bob } = await setup();
        // Names that databases put in different orders: whichever it is, it is the one the pages are in.
        const names = ['a_b', 'ab', 'a1', 'news', 'cars', 'boats', '_', '9'];
        for (const tag of names) {
          await appoint(root, tag, alice);
          await appoint(root, tag, bob);
        }
        const all = await moderated();
        expect(all.nextCursor).toBeNull();
        expect(all.tags.map((of) => of.tag).sort()).toEqual([...names].sort());
        expect(all.tags.every((of) => of.moderators.length === 2)).toBe(true);

        const paged: Moderated['tags'] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const page: Moderated = await moderated(`?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
          expect(page.tags.length).toBeLessThanOrEqual(3);
          paged.push(...page.tags);
          cursor = page.nextCursor;
          pages++;
        } while (cursor);
        expect(pages).toBe(3);
        expect(paged).toEqual(all.tags);
        // A page that ends where the list does says so.
        expect(await moderated(`?limit=${names.length}`)).toEqual(all);
        expect((await moderated(`?limit=${names.length - 1}`)).nextCursor).not.toBeNull();

        // A cursor is one this list gave, and a page has a hashtag at least.
        const foreign = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
        for (const query of ['?cursor=nonsense', `?cursor=${foreign([1, alice.userId])}`, `?cursor=${foreign(['Not-A-Tag'])}`, `?cursor=${foreign('news')}`, '?limit=0', '?limit=1001', '?limit=many']) {
          expect((await req(null, 'GET', `/tags/moderated${query}`)).statusCode, query).toBe(400);
        }
      });
    });
  });
}

describe('the settings of claims', () => {
  const tagging = (env: Record<string, string>, overrides = {}) => loadConfig(overrides, { ...BASE_ENV, ...env }).tagging;

  it('gives a user two claims a day, unless told otherwise, and a claim no time to wait', () => {
    expect(tagging({})).toMatchObject({ mode: 'user', claimsPerDay: 2 });
    expect(tagging({ TAG_CLAIMS_PER_DAY: '1' })).toMatchObject({ claimsPerDay: 1 });
    expect(tagging({ TAG_CLAIMS_PER_DAY: '0' })).toMatchObject({ claimsPerDay: 0 });
    expect(tagging({}, { tagging: { claimsPerDay: 5 } })).toMatchObject({ claimsPerDay: 5 });
    for (const bad of ['-1', '1.5', 'soon']) expect(() => tagging({ TAG_CLAIMS_PER_DAY: bad }), bad).toThrow();
    // The time a claim once waited to be refused is no setting any more: one left in an environment changes nothing.
    expect(tagging({ TAG_CLAIM_REVIEW_HOURS: '72' })).toEqual(tagging({}));
    expect(tagging({})).not.toHaveProperty('claimReviewHours');
  });

  it("gives a hashtag's moderator a year to do something as one, unless told otherwise", () => {
    expect(tagging({})).toMatchObject({ moderatorInactiveDays: 365 });
    expect(tagging({ TAG_MODERATOR_INACTIVE_DAYS: '90' })).toMatchObject({ moderatorInactiveDays: 90 });
    // 0: a moderator's time never ends this way.
    expect(tagging({ TAG_MODERATOR_INACTIVE_DAYS: '0' })).toMatchObject({ moderatorInactiveDays: 0 });
    expect(tagging({}, { tagging: { moderatorInactiveDays: 30 } })).toMatchObject({ moderatorInactiveDays: 30, claimsPerDay: 2 });
    for (const bad of ['-1', '1.5', 'never']) expect(() => tagging({ TAG_MODERATOR_INACTIVE_DAYS: bad }), bad).toThrow();
  });
});
