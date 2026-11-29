import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { ignoreConflicts, isForeignKeyViolation, isUniqueViolation, updateOnConflict } from '../db/index.js';
import type { IncentivePeriodsTable } from '../db/schema.js';
import type { AppDeps } from '../deps.types.js';
import { incentiveTerms, payoutShares, scorer } from '../incentives.js';
import type { IncentiveTerms, Scorer } from '../incentives.types.js';
import { DAY, utcDay } from '../time.js';
import type { Job, JobRun } from './scheduler.types.js';

/**
 * The engagement job: works out the creators' engagement scores for the payout interval that is
 * open, and closes an interval that has ended, with what each of its places is owed
 * (src/incentives.ts says what a score is, and what is owed). A scheduled job (see
 * scheduler.ts): due once a day, and at the end of each interval, on a server that offers
 * incentives. Off, and never run, on one that doesn't.
 *
 * The intervals are rows of `incentive_periods`, back to back. The first starts at midnight
 * (UTC) of the day the job first runs, and each next one where the one before ended, with the
 * length the setting has by then.
 *
 * A run scores the open period from its start, every time: a score is not added to as likes
 * come in, since a like can be taken back, a post withheld or deleted, and a liker banned, each
 * of which takes from scores already counted. So a run reads what there is now:
 *
 *   1. what every user's like weighs (`engagement_influence`): the likes of all of their own
 *      posts that count, from others than themselves. One walk of the posts, by their authors
 *   2. who liked whose posts in the period (`engagement_likers`): one walk of the period's likes,
 *      in the order they were given, which the index on when a like was given serves
 *   3. each creator's score, from their likers and what each weighs, a page of them at a time
 *      (`engagement_scores`), and the scores an earlier run left for creators who have none now
 *      are deleted
 *
 * Each step reads and writes in batches, with a checkpoint between two, so no transaction is
 * long, the runner's claim stays its own, and a runner that is told to stop does so within a
 * batch. The two working tables are emptied at the start of a run, and the scores are written
 * over the ones that are there, so a run that is cut short leaves nothing the next one, which
 * starts over, doesn't write again. An admin who reads the scores meanwhile reads the last
 * run's, with this run's among them as far as it got.
 *
 * Once the period has ended, the run that scores it next closes it, in one transaction: the
 * terms it closes on are kept with it, as the settings are then, the creators who are owed a
 * place each get a row of `incentive_payouts`, with their address as it is then, and the next
 * period is opened. A runner that was away for more than an interval closes each period it
 * missed, one after another, each on the likes of its own days.
 *
 * It reads the settings as they are when it runs, so a change of the pool, of how many are
 * paid or of how the pool is shared holds for the period that is open. A server that turns
 * incentives off and on again closes the period that ended meanwhile when the job next runs,
 * on the terms of then: an admin voids the payouts of a period the server didn't mean to pay.
 */

/** What the job's row of `scheduled_jobs` is named by. */
export const ENGAGEMENT_JOB = 'engagement';

/** Users whose posts' likes are added up at a time. */
const INFLUENCE_USERS = 500;

/** Likes of the period read at a time. */
const LIKES_PER_READ = 2000;

/** Likers read at a time, with what each weighs, as the scores are added up. */
const LIKERS_PER_READ = 5000;

/** Rows written by one statement: few enough values for every database's limit on them. */
const ROWS_PER_WRITE = 200;

/**
 * Whether a row of `content` is a post that counts, as a condition on it: written here, not
 * disclosed as made with AI, not set for deletion, and not withheld (in the moderation queue,
 * or hidden because its original is gone). See the top of src/incentives.ts.
 */
const COUNTS = sql<boolean>`(content.origin_hash is null and content.ai_generated = 0 and content.delete_requested_at is null and content.origin_gone_at is null and not exists (select 1 from moderation_queue where moderation_queue.content_id = content.id))`;

/**
 * The likes a row of `content` has from others than its author, as a number of it: its count,
 * less the author's own like if they have one there. Every post is liked by its author from the
 * start (see contentWriter's write), which says nothing of what others think of it.
 */
const LIKES_FROM_OTHERS = sql<number>`(case when content.like_count > 0 and exists (select 1 from likes where likes.content_id = content.id and likes.user_id = content.user_id) then content.like_count - 1 else content.like_count end)`;

/** What the job needs: the database, the settings and the clock. */
type EngagementDeps = Pick<AppDeps, 'db' | 'config'>;

/** A period, as its row has it. */
type Period = Pick<IncentivePeriodsTable, 'id' | 'starts_at' | 'ends_at' | 'scored_at'>;

/** A like of the period, as step 2 reads it: when it was given, by whom, to which post of whose, and whether the liker's like weighs anything and the post counts, each as the database gives a condition (true, 1 or "1"). */
type LikeRead = { created_at: number; user_id: string; content_id: string; creator_id: string; weighs: unknown; counts: unknown };

/** A liker of a creator's, as step 3 reads them: with what their like weighs, and when they registered. */
type LikerRead = { creator_id: string; liker_id: string; likes: number; account_created_at: number };

/** `rows` in lists of ROWS_PER_WRITE at most. */
function chunks<T>(rows: T[]): T[][] {
  const lists: T[][] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_WRITE) lists.push(rows.slice(i, i + ROWS_PER_WRITE));
  return lists;
}

/** The engagement job of a server with these settings (see the top of this file). */
export function engagementJob({ db, config }: EngagementDeps): Job {
  const { dialect } = config.db;
  const { accountsPerMonth, fullWeightMonths } = config.monetization.incentives;

  /** The period that is open: the one there is, or a new one, where the last one ended or, on a server that has had none, at the start of today (UTC). */
  async function openPeriod(terms: IncentiveTerms, at: number): Promise<Period> {
    for (;;) {
      const open = await db.selectFrom('incentive_periods').select(['id', 'starts_at', 'ends_at', 'scored_at']).where('closed_at', 'is', null).orderBy('starts_at').executeTakeFirst();
      if (open) return open;
      const last = await db.selectFrom('incentive_periods').select('ends_at').orderBy('starts_at', 'desc').executeTakeFirst();
      const startsAt = last ? last.ends_at : utcDay(at) * DAY;
      try {
        await db.insertInto('incentive_periods').values({ id: randomUUID(), starts_at: startsAt, ends_at: startsAt + terms.intervalDays * DAY }).execute();
      } catch (err) {
        // Another runner opened it first: that one is the period.
        if (!isUniqueViolation(err)) throw err;
      }
    }
  }

  /**
   * Step 1: fills `engagement_influence` with what every user's like weighs, for the users in
   * good standing whose posts that count have any likes from others. A user's like of their own
   * post weighs nothing (see LIKES_FROM_OTHERS): it is looked up by the primary key of `likes`,
   * once for each post that has a like.
   */
  async function weighLikers(run: JobRun): Promise<void> {
    await db.deleteFrom('engagement_influence').execute();
    for (let after = ''; ; ) {
      await run.checkpoint();
      // By content_user_idx: the posts of the next users, in the order of their ids.
      const users = await db
        .selectFrom('content')
        .innerJoin('users', 'users.id', 'content.user_id')
        .select((eb) => ['content.user_id', eb.fn.sum(LIKES_FROM_OTHERS).as('likes'), eb.fn.min('users.created_at').as('created_at')])
        .where(COUNTS)
        .where('users.banned_at', 'is', null)
        .where('users.deleted_at', 'is', null)
        .where('content.user_id', '>', after)
        .groupBy('content.user_id')
        .having((eb) => eb(eb.fn.sum(LIKES_FROM_OTHERS), '>', 0))
        .orderBy('content.user_id')
        .limit(INFLUENCE_USERS)
        .execute();
      for (const list of chunks(users)) {
        await ignoreConflicts(
          db.insertInto('engagement_influence').values(list.map((u) => ({ user_id: u.user_id, likes: Number(u.likes), account_created_at: Number(u.created_at) }))),
          dialect,
        ).execute();
      }
      if (users.length < INFLUENCE_USERS) return;
      after = users.at(-1)!.user_id;
    }
  }

  /**
   * Step 2: fills `engagement_likers` with who liked whose posts in the period: each creator and
   * each other user whose like weighs anything, once, for a like given in the period to a post
   * of the creator's that counts.
   */
  async function findLikers(run: JobRun, period: Period): Promise<void> {
    await db.deleteFrom('engagement_likers').execute();
    for (let after: { at: number; userId: string; contentId: string } | null = null; ; ) {
      await run.checkpoint();
      // By likes_created_idx: the period's likes in the order they were given, then by their keys, which tell apart the ones given at the same time.
      let likes = db
        .selectFrom('likes')
        .innerJoin('content', 'content.id', 'likes.content_id')
        .select(['likes.created_at', 'likes.user_id', 'likes.content_id', 'content.user_id as creator_id'])
        .select((eb) => eb.exists(eb.selectFrom('engagement_influence').select('engagement_influence.user_id').whereRef('engagement_influence.user_id', '=', 'likes.user_id')).as('weighs'))
        .select(COUNTS.as('counts'))
        .where('likes.created_at', '>=', after?.at ?? period.starts_at)
        .where('likes.created_at', '<', period.ends_at)
        .orderBy('likes.created_at')
        .orderBy('likes.user_id')
        .orderBy('likes.content_id')
        .limit(LIKES_PER_READ);
      if (after) {
        likes = likes.where(
          sql<boolean>`(likes.created_at > ${after.at} or (likes.created_at = ${after.at} and (likes.user_id > ${after.userId} or (likes.user_id = ${after.userId} and likes.content_id > ${after.contentId}))))`,
        );
      }
      const read: LikeRead[] = await likes.execute();
      // Each pair once: a user who liked ten of a creator's posts is one liker of theirs.
      const pairs = new Map<string, { creator_id: string; liker_id: string }>();
      for (const like of read) {
        if (!Number(like.weighs) || !Number(like.counts) || like.creator_id === like.user_id) continue;
        pairs.set(`${like.creator_id} ${like.user_id}`, { creator_id: like.creator_id, liker_id: like.user_id });
      }
      for (const list of chunks([...pairs.values()])) await ignoreConflicts(db.insertInto('engagement_likers').values(list), dialect).execute();
      if (read.length < LIKES_PER_READ) return;
      const last = read.at(-1)!;
      after = { at: last.created_at, userId: last.user_id, contentId: last.content_id };
    }
  }

  /** Writes the scores of some creators for a period: over the ones they have there, or as new rows. A creator whose account went meanwhile has none written. */
  async function writeScores(periodId: string, scores: { userId: string; score: number; likers: number }[], stamp: number): Promise<void> {
    const write = (from: typeof db, { userId, score, likers }: (typeof scores)[number]) =>
      updateOnConflict(
        from.insertInto('engagement_scores').values({ period_id: periodId, user_id: userId, score, likers, computed_at: stamp }),
        dialect,
        ['period_id', 'user_id'],
        { score, likers, computed_at: stamp },
      ).execute();
    try {
      await db.transaction().execute(async (trx) => {
        for (const one of scores) await write(trx, one);
      });
    } catch (err) {
      if (!isForeignKeyViolation(err)) throw err;
      // One of them is a user who is gone: the others are written one by one.
      for (const one of scores) {
        await write(db, one).catch((failed) => {
          if (!isForeignKeyViolation(failed)) throw failed;
        });
      }
    }
  }

  /** Step 3: each creator's score for the period, from `engagement_likers` and `engagement_influence`, and none left of an earlier run's for a creator who has none now. */
  async function addUp(run: JobRun, period: Period, stamp: number): Promise<number> {
    let creators = 0;
    let creator: string | null = null;
    let adding: Scorer | null = null;
    let ready: { userId: string; score: number; likers: number }[] = [];
    const finish = () => {
      if (creator === null || adding === null) return;
      const { score, likers } = adding.result();
      if (score > 0) ready.push({ userId: creator, score, likers });
    };
    const flush = async (all: boolean) => {
      while (ready.length >= (all ? 1 : ROWS_PER_WRITE)) {
        const list = ready.slice(0, ROWS_PER_WRITE);
        ready = ready.slice(ROWS_PER_WRITE);
        await writeScores(period.id, list, stamp);
        creators += list.length;
      }
    };
    for (let after: { creatorId: string; likerId: string } | null = null; ; ) {
      await run.checkpoint();
      // By the primary key of engagement_likers: a creator's likers together, creator after creator.
      let likers = db
        .selectFrom('engagement_likers')
        .innerJoin('engagement_influence', 'engagement_influence.user_id', 'engagement_likers.liker_id')
        .select(['engagement_likers.creator_id', 'engagement_likers.liker_id', 'engagement_influence.likes', 'engagement_influence.account_created_at'])
        .orderBy('engagement_likers.creator_id')
        .orderBy('engagement_likers.liker_id')
        .limit(LIKERS_PER_READ);
      if (after) {
        likers = likers.where(
          sql<boolean>`(engagement_likers.creator_id >= ${after.creatorId} and (engagement_likers.creator_id > ${after.creatorId} or engagement_likers.liker_id > ${after.likerId}))`,
        );
      }
      const read: LikerRead[] = await likers.execute();
      for (const row of read) {
        if (row.creator_id !== creator) {
          finish();
          creator = row.creator_id;
          adding = scorer({ accountsPerMonth, fullWeightMonths, at: period.ends_at });
        }
        adding!.add({ userId: row.liker_id, likes: Number(row.likes), createdAt: Number(row.account_created_at) });
      }
      await flush(false);
      if (read.length < LIKERS_PER_READ) break;
      const last = read.at(-1)!;
      after = { creatorId: last.creator_id, likerId: last.liker_id };
    }
    finish();
    await flush(true);
    await db.deleteFrom('engagement_scores').where('period_id', '=', period.id).where('computed_at', '<', stamp).execute();
    return creators;
  }

  /** Scores a period from its start (steps 1 to 3), and returns how many creators have a score in it. */
  async function score(run: JobRun, period: Period): Promise<number> {
    // What tells this run's scores from an earlier run's: later than that one's, whatever the clock says.
    const stamp = Math.max(run.now(), (period.scored_at ?? 0) + 1);
    await weighLikers(run);
    await findLikers(run, period);
    const creators = await addUp(run, period, stamp);
    await run.checkpoint();
    await db.updateTable('incentive_periods').set({ scored_at: stamp }).where('id', '=', period.id).where('closed_at', 'is', null).execute();
    return creators;
  }

  /**
   * Closes a period that has ended and was just scored, in one transaction: keeps the terms with
   * it, makes the payouts, and opens the next period. The places go to the highest scores among
   * the creators who can be paid: an account that is neither banned nor closed, with a payout
   * address of the server's network. Of two with the same score, the older account comes first,
   * and then the lower id. Returns how many places were filled: 0 too where another runner
   * closed the period first.
   */
  function close(period: Period, terms: IncentiveTerms, at: number): Promise<number> {
    return db.transaction().execute(async (trx) => {
      const closed = await trx
        .updateTable('incentive_periods')
        .set({ closed_at: at, places: terms.top, payout: terms.payout, pool: terms.pool, currency: terms.currency, network: terms.network })
        .where('id', '=', period.id)
        .where('closed_at', 'is', null)
        .executeTakeFirst();
      if (Number(closed.numUpdatedRows) !== 1) return 0;
      const winners = await trx
        .selectFrom('engagement_scores')
        .innerJoin('users', 'users.id', 'engagement_scores.user_id')
        .innerJoin('payout_addresses', 'payout_addresses.user_id', 'engagement_scores.user_id')
        .select(['engagement_scores.user_id', 'engagement_scores.score', 'payout_addresses.address'])
        .where('engagement_scores.period_id', '=', period.id)
        .where('engagement_scores.score', '>', 0)
        .where('users.banned_at', 'is', null)
        .where('users.deleted_at', 'is', null)
        .where('payout_addresses.network', '=', terms.network)
        .orderBy('engagement_scores.score', 'desc')
        .orderBy('users.created_at', 'asc')
        .orderBy('users.id', 'asc')
        .limit(terms.top)
        .execute();
      const shares = payoutShares(terms.pool, terms.top, terms.payout);
      const payouts = winners
        .map((winner, i) => ({
          id: randomUUID(),
          period_id: period.id,
          place: i + 1,
          user_id: winner.user_id,
          score: Number(winner.score),
          amount: shares[i]!,
          currency: terms.currency,
          network: terms.network,
          address: winner.address,
          created_at: at,
        }))
        // A share too small to be written in the amount's decimal places is owed to nobody.
        .filter((payout) => /[1-9]/.test(payout.amount));
      if (payouts.length) await trx.insertInto('incentive_payouts').values(payouts).execute();
      await trx.insertInto('incentive_periods').values({ id: randomUUID(), starts_at: period.ends_at, ends_at: period.ends_at + terms.intervalDays * DAY }).execute();
      return payouts.length;
    });
  }

  return {
    name: ENGAGEMENT_JOB,
    enabled: config.monetization.incentives.enabled,
    async run(run) {
      const terms = incentiveTerms(config);
      if (!terms) throw new Error('the engagement job was run on a server that offers no incentives (MONETIZATION_INCENTIVES)');
      for (;;) {
        const at = run.now();
        const period = await openPeriod(terms, at);
        const creators = await score(run, period);
        if (at < period.ends_at) {
          run.log.info({ job: ENGAGEMENT_JOB, periodId: period.id, creators }, 'engagement scores worked out for the open period');
          // Again in a day, or when the period ends, whichever is first.
          return Math.min(at + DAY, period.ends_at);
        }
        const paid = await close(period, terms, run.now());
        run.log.info({ job: ENGAGEMENT_JOB, periodId: period.id, creators, payouts: paid }, 'payout period closed');
      }
    },
  };
}
