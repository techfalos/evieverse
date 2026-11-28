import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { authenticate } from '../auth/apiKey.js';
import type { AuthUser } from '../auth/apiKey.types.js';
import { PAYOUT_NETWORKS, type PayoutNetwork } from '../config.js';
import { lockUser, updateOnConflict } from '../db/index.js';
import type { IncentivePayoutsTable, IncentivePeriodsTable, PayoutAddressesTable } from '../db/schema.js';
import type { AppDeps } from '../deps.types.js';
import { badRequest, conflict, forbidden, notFound } from '../http/errors.js';
import { decodeCursorJson, encodeCursorJson, invalidCursor, listPage, listQuery } from '../http/listCursor.js';
import { Credentials, ListQuery } from '../http/schemas.js';
import type { NoticeKind } from '../inbox.js';
import { incentiveTerms } from '../incentives.js';
import { ENGAGEMENT_JOB } from '../jobs/engagement.js';
import { msg } from '../language.js';
import { payoutAddress, transactionId } from '../payoutAddress.js';
import { iso } from '../time.js';

/** The user a path names (/users/:userId/payout-address). */
const UserParams = z.object({ userId: z.string().uuid() });
/** The payout period a path names. */
const PeriodParams = z.object({ periodId: z.string().uuid() });
/** The payout a path names. */
const PayoutParams = z.object({ payoutId: z.string().uuid() });

/**
 * What PUT /users/:userId/payout-address says: the address. It is held to no schema here: what
 * it has to be is an address of the server's network (src/payoutAddress.ts), and a text that
 * isn't one is refused without any of it in the answer.
 */
const AddressBody = Credentials.extend({ address: z.unknown().optional() });

/** What marking a payout paid says: the id of the transaction that paid it, which is held to the payout's network as the address is, and for the same reason by no schema. */
const PaidBody = Credentials.extend({ txId: z.unknown().optional() });

/** What voiding a payout says: why, if the admin cares to. */
const VoidBody = Credentials.extend({ note: z.string().trim().max(500).optional() });

/** What a payout's row holds, with the creator's username beside it: null for an account that is gone. */
type PayoutRow = Pick<
  IncentivePayoutsTable,
  'id' | 'period_id' | 'place' | 'user_id' | 'score' | 'amount' | 'currency' | 'network' | 'address' | 'tx_id' | 'settled_at' | 'settled_by' | 'note' | 'created_at'
> & { status: string; username: string | null };

/** Where a page of scores ended, as its cursor says: the last score, and whose. 400 for a cursor that isn't a page of scores'. */
function decodeScoreCursor(cursor: string): { score: number; userId: string } {
  const raw = decodeCursorJson(cursor);
  if (Array.isArray(raw) && raw.length === 2 && Number.isSafeInteger(raw[0]) && typeof raw[1] === 'string' && raw[1].length <= 64) return { score: raw[0], userId: raw[1] };
  throw invalidCursor();
}

/** The network a row names, if it is one the server knows: undefined for a row written by a build that knew another. */
const networkOf = (network: string): PayoutNetwork | undefined => PAYOUT_NETWORKS.find((known) => known === network);

/**
 * Creator incentives (src/incentives.ts), as far as requests go: where a creator asks to be
 * paid, and what the server's admins read and record of scores and payouts. The scores are
 * worked out, and the periods closed, by the engagement job (src/jobs/engagement.ts), which no
 * request runs.
 *
 * A creator's part is one thing: their payout address, a public receiving address on the
 * server's network (PUT, GET and DELETE /users/:userId/payout-address). It is theirs alone to
 * set and to remove, and only they and the admins read it. Setting, changing or removing it
 * leaves a notice in their own inbox, in the transaction that does it: whoever has a user's key
 * can point their payouts elsewhere, and this is how the user learns of it. A creator is shown
 * no score, theirs or anyone's, and nothing of their place: what they learn of a payout is the
 * notice that it was sent.
 *
 * The admins' part is under /monetization/incentives: what the server offers and how the job
 * is doing, the periods, each period's scores and payouts, and what they did about a payout.
 * The server sends no funds and holds no key. An admin pays a payout from a wallet of their own,
 * to the address the payout names, and records the transaction here (`paid`), or voids it.
 */
export function incentivesRoutes(app: FastifyInstance, { db, config, now = Date.now }: AppDeps) {
  const { dialect } = config.db;

  async function asAdmin(req: FastifyRequest, body: Credentials): Promise<AuthUser> {
    const user = await authenticate(db, req, body);
    if (!user.admin) throw forbidden(msg('moderation.admin_only'));
    return user;
  }

  /** A notice of the incentives, as a row of the inbox: its kind, and the facts its message says (see DETAILED in src/inbox.ts). Never an address. */
  const notice = (userId: string, kind: NoticeKind, facts: Record<string, string>, at: number) => ({
    id: randomUUID(),
    user_id: userId,
    kind,
    sender_id: null,
    content_id: null,
    tag: null,
    body: JSON.stringify(facts),
    created_at: at,
    read_at: null,
  });

  /**
   * A user's payout address, as they and the admins read it: null for a user who has set none.
   * `payable` is whether it is of the network the server pays on now: one set before the server
   * changed its network is kept, and paid nothing.
   */
  const addressRecord = (userId: string, row: Pick<PayoutAddressesTable, 'network' | 'address' | 'updated_at'> | undefined) => ({
    userId,
    payoutAddress: row ? { network: row.network, address: row.address, updatedAt: iso(row.updated_at), payable: row.network === incentiveTerms(config)?.network } : null,
  });

  /** A period, as the admins read it: its days, when it was last scored, and once it is closed, when, and the terms it was closed on. */
  const periodRecord = (row: Pick<IncentivePeriodsTable, 'id' | 'starts_at' | 'ends_at' | 'scored_at' | 'closed_at' | 'places' | 'payout' | 'pool' | 'currency' | 'network'>) => ({
    periodId: row.id,
    startsAt: iso(row.starts_at),
    endsAt: iso(row.ends_at),
    scoredAt: row.scored_at === null ? null : iso(row.scored_at),
    closedAt: row.closed_at === null ? null : iso(row.closed_at),
    terms: row.closed_at === null ? null : { network: row.network, currency: row.currency, pool: row.pool, top: row.places, payout: row.payout },
  });

  /** A payout, as the admins read it: who is owed what, where it is to be paid, and what became of it. */
  const payoutRecord = (row: PayoutRow) => ({
    payoutId: row.id,
    periodId: row.period_id,
    place: row.place,
    userId: row.user_id,
    username: row.username,
    score: Number(row.score),
    amount: row.amount,
    currency: row.currency,
    network: row.network,
    address: row.address,
    status: row.status,
    txId: row.tx_id,
    settledAt: row.settled_at === null ? null : iso(row.settled_at),
    settledBy: row.settled_by,
    note: row.note,
    createdAt: iso(row.created_at),
  });

  /** The payouts, each with its creator's username: of a period, in the order of their places, or the one `payoutId` names. Not the name of an account that is closed. */
  const payouts = (where: { periodId: string } | { payoutId: string }): Promise<PayoutRow[]> =>
    db
      .selectFrom('incentive_payouts')
      .leftJoin('users', (join) => join.onRef('users.id', '=', 'incentive_payouts.user_id').on('users.deleted_at', 'is', null))
      .select(['incentive_payouts.id', 'incentive_payouts.period_id', 'incentive_payouts.place', 'incentive_payouts.user_id', 'users.username', 'incentive_payouts.score'])
      .select(['incentive_payouts.amount', 'incentive_payouts.currency', 'incentive_payouts.network', 'incentive_payouts.address', 'incentive_payouts.status'])
      .select(['incentive_payouts.tx_id', 'incentive_payouts.settled_at', 'incentive_payouts.settled_by', 'incentive_payouts.note', 'incentive_payouts.created_at'])
      .where('periodId' in where ? 'incentive_payouts.period_id' : 'incentive_payouts.id', '=', 'periodId' in where ? where.periodId : where.payoutId)
      .orderBy('incentive_payouts.place')
      .execute();

  /** The payout `payoutId` names, as the admins read it. 404 for one that isn't there. */
  async function requirePayout(payoutId: string): Promise<PayoutRow> {
    const [payout] = await payouts({ payoutId });
    if (!payout) throw notFound(msg('incentives.payout_not_found'));
    return payout;
  }

  /** 404 unless `periodId` is a period's. */
  async function requirePeriod(periodId: string): Promise<void> {
    if (!(await db.selectFrom('incentive_periods').select('id').where('id', '=', periodId).executeTakeFirst())) throw notFound(msg('incentives.period_not_found'));
  }

  // A creator's payout address.

  /**
   * Sets the caller's payout address, in place of the one they had: `{ address }`, a public
   * receiving address on the network the server pays on (GET /rules says which). Their own
   * only (403). 409 on a server that offers no incentives. 400 for anything that isn't such an
   * address, a private key and a seed phrase among them: the answer says what is wanted, and
   * nothing of what was sent, which is neither stored nor logged.
   *
   * The address is kept as its network writes it. A notice of the change goes to the caller's
   * own inbox, with the change. Setting the address they already have changes nothing, and
   * leaves no notice. A payout that is already owed keeps the address it was made with.
   */
  app.put('/users/:userId/payout-address', async (req) => {
    const { userId } = UserParams.parse(req.params);
    const body = AddressBody.parse(req.body ?? {});
    const user = await authenticate(db, req, body);
    if (user.id !== userId) throw forbidden(msg('incentives.address_own_only'));
    const terms = incentiveTerms(config);
    if (!terms) throw conflict(msg('incentives.off'));
    const { network } = terms;
    const address = typeof body.address === 'string' ? payoutAddress(network, body.address) : null;
    if (address === null) throw badRequest(msg('incentives.address_invalid', { network }));

    const at = now();
    const kept = await db.transaction().execute(async (trx) => {
      // The user's changes of address take turns, so each leaves the notice of what it changed.
      await lockUser(trx, dialect, userId);
      const current = await trx.selectFrom('payout_addresses').select(['network', 'address', 'updated_at']).where('user_id', '=', userId).executeTakeFirst();
      if (current?.network === network && current.address === address) return current;
      const change = { network, address, updated_at: at };
      await updateOnConflict(trx.insertInto('payout_addresses').values({ user_id: userId, created_at: at, ...change }), dialect, 'user_id', change).execute();
      await trx.insertInto('inbox').values(notice(userId, 'payout_address_changed', { network, userId }, at)).execute();
      return change;
    });
    return addressRecord(userId, kept);
  });

  /**
   * A user's payout address: `{ userId, payoutAddress }`, which is null for a user who has set
   * none. The user themself, or an admin, who needs it to tell why a creator isn't being paid
   * (403 for anyone else). It is read on a server that has turned its incentives off too: the
   * address is still there, and still the user's to see.
   */
  app.get('/users/:userId/payout-address', async (req) => {
    const { userId } = UserParams.parse(req.params);
    const user = await authenticate(db, req, Credentials.parse(req.body ?? {}));
    if (user.id !== userId && !user.admin) throw forbidden(msg('incentives.address_own_only'));
    return addressRecord(userId, await db.selectFrom('payout_addresses').select(['network', 'address', 'updated_at']).where('user_id', '=', userId).executeTakeFirst());
  });

  /**
   * Removes the caller's payout address: the server then holds nothing of their wallet, and pays
   * them nothing from the next period's close on. Their own only (403). `wasSet` says whether
   * there was one. A notice goes to their inbox, as for a change. It works on a server that has
   * turned its incentives off too. A payout that is already owed keeps its address: an admin
   * voids it, if it isn't to be paid.
   */
  app.delete('/users/:userId/payout-address', async (req) => {
    const { userId } = UserParams.parse(req.params);
    const user = await authenticate(db, req, Credentials.parse(req.body ?? {}));
    if (user.id !== userId) throw forbidden(msg('incentives.address_own_only'));
    const at = now();
    const wasSet = await db.transaction().execute(async (trx) => {
      await lockUser(trx, dialect, userId);
      const current = await trx.selectFrom('payout_addresses').select('network').where('user_id', '=', userId).executeTakeFirst();
      if (!current) return false;
      await trx.deleteFrom('payout_addresses').where('user_id', '=', userId).execute();
      await trx.insertInto('inbox').values(notice(userId, 'payout_address_removed', { network: current.network, userId }, at)).execute();
      return true;
    });
    return { ...addressRecord(userId, undefined), wasSet };
  });

  // What the admins read and record.

  /**
   * What the server offers, and how working it out is going. Admins only.
   *
   * `terms` is the offer as the settings have it (what GET /rules gives anyone), or null on a
   * server that offers none. `scoring` is the two settings a score goes by. `period` is the
   * period that is open, with when it was last scored, or null before the engagement job has
   * first run. `job` is that job's row: when it is next due, when it last started and last
   * finished, whether a runner has it now, and what its last run failed with, or null before a
   * job runner has ever looked at it. A server whose `job` stays null, or whose `lastError`
   * stays set, has no job runner, or one that can't do its work (`npm run jobs`).
   * `pendingPayouts` is how many payouts wait to be paid or voided.
   */
  app.get('/monetization/incentives', async (req) => {
    await asAdmin(req, Credentials.parse(req.body ?? {}));
    const at = now();
    const { accountsPerMonth, fullWeightMonths } = config.monetization.incentives;
    const open = await db.selectFrom('incentive_periods').selectAll().where('closed_at', 'is', null).orderBy('starts_at').executeTakeFirst();
    const job = await db.selectFrom('scheduled_jobs').selectAll().where('name', '=', ENGAGEMENT_JOB).executeTakeFirst();
    const pending = await db.selectFrom('incentive_payouts').select((eb) => eb.fn.countAll().as('pending')).where('status', '=', 'pending').executeTakeFirstOrThrow();
    return {
      terms: incentiveTerms(config),
      scoring: { accountsPerMonth, fullWeightMonths },
      period: open ? periodRecord(open) : null,
      job: job
        ? {
            nextRunAt: iso(job.next_run_at),
            running: job.claimed_until > at,
            lastStartedAt: job.last_started_at === null ? null : iso(job.last_started_at),
            lastFinishedAt: job.last_finished_at === null ? null : iso(job.last_finished_at),
            lastError: job.last_error,
          }
        : null,
      pendingPayouts: Number(pending.pending),
    };
  });

  /** The payout periods, the newest first, a page at a time (`limit`, `cursor`): `{ periods, nextCursor }`. Admins only. */
  app.get('/monetization/incentives/periods', async (req) => {
    await asAdmin(req, Credentials.parse(req.body ?? {}));
    const { rows, nextCursor } = await listPage(
      db.selectFrom('incentive_periods').selectAll().select('starts_at as created_at'),
      { createdAt: 'incentive_periods.starts_at', userId: 'incentive_periods.id' },
      listQuery(req.query),
    );
    return { periods: rows.map(periodRecord), nextCursor };
  });

  /**
   * The engagement scores of a period, the highest first, a page at a time (`limit`, `cursor`):
   * `{ periodId, scores, nextCursor }`. Admins only: this is the one place a score is read.
   * Each has whose it is, the score, how many likers it counts, and what says whether the
   * creator can be paid at the period's close: whether they are banned, and whether they have a
   * payout address of the network the server pays on now (`hasAddress`). The scores of the open
   * period are the last run's, and change with the next.
   */
  app.get('/monetization/incentives/periods/:periodId/scores', async (req) => {
    const { periodId } = PeriodParams.parse(req.params);
    await asAdmin(req, Credentials.parse(req.body ?? {}));
    await requirePeriod(periodId);
    const { limit, cursor } = ListQuery.parse(req.query);
    const after = cursor === undefined ? undefined : decodeScoreCursor(cursor);
    const network = incentiveTerms(config)?.network ?? null;
    // By engagement_scores_score_idx, (period_id, score). An account that is closed has no score to show: its rows go with it.
    let page = db
      .selectFrom('engagement_scores')
      .innerJoin('users', 'users.id', 'engagement_scores.user_id')
      .leftJoin('payout_addresses', 'payout_addresses.user_id', 'engagement_scores.user_id')
      .select(['engagement_scores.user_id', 'users.username', 'engagement_scores.score', 'engagement_scores.likers', 'users.banned_at', 'payout_addresses.network'])
      .where('engagement_scores.period_id', '=', periodId)
      .where('users.deleted_at', 'is', null)
      .orderBy('engagement_scores.score', 'desc')
      .orderBy('engagement_scores.user_id', 'asc')
      .limit(limit + 1);
    if (after) {
      page = page.where(
        sql<boolean>`(engagement_scores.score <= ${after.score} and (engagement_scores.score < ${after.score} or engagement_scores.user_id > ${after.userId}))`,
      );
    }
    const found = await page.execute();
    const rows = found.slice(0, limit);
    const last = rows.at(-1);
    return {
      periodId,
      scores: rows.map((r) => ({
        userId: r.user_id,
        username: r.username,
        score: Number(r.score),
        likers: Number(r.likers),
        banned: r.banned_at !== null,
        hasAddress: network !== null && r.network === network,
      })),
      nextCursor: found.length > limit && last ? encodeCursorJson([Number(last.score), last.user_id]) : null,
    };
  });

  /**
   * The payouts of a period, in the order of their places: `{ periodId, payouts }`. Admins
   * only. None for a period that is open, or that nobody could be paid for. Each has who is
   * owed, how much of what, the address to pay it to, as the creator's was when the period
   * closed, and its status: `pending`, `paid` (with the transaction's id) or `void`.
   */
  app.get('/monetization/incentives/periods/:periodId/payouts', async (req) => {
    const { periodId } = PeriodParams.parse(req.params);
    await asAdmin(req, Credentials.parse(req.body ?? {}));
    await requirePeriod(periodId);
    return { periodId, payouts: (await payouts({ periodId })).map(payoutRecord) };
  });

  /**
   * Records that a payout was paid: `{ txId }`, the id of the transaction that paid it, on the
   * payout's network. Admins only. The server checks nothing on the network: it takes the
   * admin's word, and keeps the id for whoever wants to look. 400 for a text that isn't a
   * transaction's id on that network, which is how a pasted address or key is kept out: the
   * answer says nothing of what was sent. 409 for a payout that is void.
   *
   * The creator is told, with a notice in their inbox that names the amount and the
   * transaction. Recording it again, for a payout that is paid already, corrects the id, and
   * tells nobody.
   */
  app.post('/monetization/incentives/payouts/:payoutId/paid', async (req) => {
    const { payoutId } = PayoutParams.parse(req.params);
    const body = PaidBody.parse(req.body ?? {});
    const admin = await asAdmin(req, body);
    const payout = await requirePayout(payoutId);
    if (payout.status === 'void') throw conflict(msg('incentives.payout_void'));
    const network = networkOf(payout.network);
    const txId = network !== undefined && typeof body.txId === 'string' ? transactionId(network, body.txId) : null;
    if (txId === null) throw badRequest(msg('incentives.tx_invalid', { network: payout.network }));

    const at = now();
    const settle = (from: 'pending' | 'paid') =>
      db.updateTable('incentive_payouts').set({ status: 'paid', tx_id: txId, settled_at: at, settled_by: admin.id }).where('id', '=', payoutId).where('status', '=', from).executeTakeFirst();
    if (Number((await settle('pending')).numUpdatedRows) === 1) {
      // What was done is done whether or not the creator can be told: an account that went meanwhile has no inbox.
      await db
        .insertInto('inbox')
        .values(notice(payout.user_id, 'payout_sent', { amount: payout.amount, currency: payout.currency, network: payout.network, txId, payoutId }, at))
        .execute()
        .catch((err) => req.log.warn({ err, payoutId, userId: payout.user_id }, 'could not leave the notice of a payout in the inbox; the creator is not told'));
    } else if (Number((await settle('paid')).numUpdatedRows) !== 1) {
      // Voided by another admin since it was read.
      throw conflict(msg('incentives.payout_void'));
    }
    return payoutRecord(await requirePayout(payoutId));
  });

  /**
   * Voids a payout that is pending: it is owed to nobody from then on, and its share stays with
   * the server. Admins only. `note` says why, for the other admins. 409 for a payout that is
   * paid, or void already: neither is undone here.
   */
  app.post('/monetization/incentives/payouts/:payoutId/void', async (req) => {
    const { payoutId } = PayoutParams.parse(req.params);
    const body = VoidBody.parse(req.body ?? {});
    const admin = await asAdmin(req, body);
    await requirePayout(payoutId);
    const voided = await db
      .updateTable('incentive_payouts')
      .set({ status: 'void', settled_at: now(), settled_by: admin.id, note: body.note || null })
      .where('id', '=', payoutId)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    if (Number(voided.numUpdatedRows) !== 1) throw conflict(msg('incentives.payout_not_pending', { status: (await requirePayout(payoutId)).status }));
    return payoutRecord(await requirePayout(payoutId));
  });
}
