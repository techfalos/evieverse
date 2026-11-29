import { PAYOUT_DECIMALS, type Config, type PayoutType } from './config.js';
import type { IncentiveTerms, Liker, Score, Scorer, ScoreRules } from './incentives.types.js';
import { DAY } from './time.js';

/**
 * Creator incentives: what a server that turns them on (MONETIZATION_INCENTIVES) offers its
 * creators, and the arithmetic of it. A pool of a cryptocurrency is shared, at the end of every
 * payout interval, among the creators with the highest engagement scores of that interval.
 *
 * The engagement score of a creator, for a period, is what the people who liked their posts in
 * that period are worth, and not how many likes there were:
 *
 *   - the likers are the other users who gave a like, in the period, to a post of the creator's
 *     that counts, and still have it there: a like that was taken back is gone. Each is counted
 *     once, however many of the creator's posts they liked
 *   - a liker is worth the likes of all of their own posts that count, whenever those were given
 *     (their `likes`): someone nobody likes adds nothing, and an account made to like does too.
 *     Their own like of a post of theirs, which every post starts with, is not one of them
 *   - that is weighted by the age of the liker's account: 1 in its first month, and one more for
 *     each month after, up to `fullWeightMonths` (see ageWeight)
 *   - of the likers who registered in the same calendar month, only `accountsPerMonth` count:
 *     the ones worth the most. A wave of accounts made together adds no more than that
 *
 * The score is the sum of what the likers that count are worth, each times its weight.
 *
 * A post that counts, on both sides, is one written here (not an entry for a post on another
 * server), not disclosed as made with AI, not set for deletion, and not withheld: not waiting in
 * the moderation queue, where its trust score sent it, and not hidden because its original is
 * gone. A post a moderator accepted from the queue counts again. Neither a banned user nor a
 * closed account is a liker.
 *
 * Scores are worked out by the engagement job (src/jobs/engagement.ts), which the job runner
 * runs (src/jobs.ts), and are kept for admins alone: no response gives a creator theirs, or
 * anyone else's.
 *
 * When a period ends, the job closes it: the `top` creators by score, of those who can be paid,
 * are each owed a share of the pool (see payoutShares). A creator can be paid if they have a
 * payout address of the server's network on file then (src/payoutAddress.ts), a score above
 * nothing, and an account that is neither banned nor closed. The server sends nothing: an admin
 * pays what is owed from a wallet of their own, and records the transaction (routes/incentives.ts).
 */

/** A month of an account's age, in milliseconds: 30 days. */
export const AGE_MONTH = 30 * DAY;

/** How many of the smallest unit an amount is counted in there are to one of its currency: amounts are whole numbers of 10^-PAYOUT_DECIMALS. */
const UNITS = 10n ** BigInt(PAYOUT_DECIMALS);

/** What the server offers, from its settings: null on one that offers no incentives. */
export function incentiveTerms({ monetization: { incentives } }: Pick<Config, 'monetization'>): IncentiveTerms | null {
  const { enabled, network, currency, pool, top, payout, intervalDays } = incentives;
  // The three are set wherever incentives are on: the configuration is refused otherwise (src/config.ts).
  if (!enabled || network === undefined || currency === undefined || pool === undefined) return null;
  return { network, currency, pool, top, payout, intervalDays };
}

/**
 * What a like weighs for its account's age at `at`: 1 from an account in its first month
 * (AGE_MONTH), and one more for each whole month since, up to `fullWeightMonths`. An account
 * registered after `at` is in its first month.
 */
export function ageWeight(createdAt: number, at: number, fullWeightMonths: number): number {
  return Math.min(1 + Math.max(0, Math.floor((at - createdAt) / AGE_MONTH)), fullWeightMonths);
}

/** The calendar month, in UTC, an account was registered in, as one number: what likers are grouped by. */
export function signupMonth(createdAt: number): number {
  const at = new Date(createdAt);
  return at.getUTCFullYear() * 12 + at.getUTCMonth();
}

/** Whether liker `a` is counted before liker `b` of the same month: the one worth more, then the older account, then the lower id, so the choice is the same on every run. */
function before(a: Liker, b: Liker): boolean {
  if (a.likes !== b.likes) return a.likes > b.likes;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt;
  return a.userId < b.userId;
}

/**
 * Adds up a creator's score from their likers, given one at a time and in any order, each once.
 * It keeps `accountsPerMonth` likers of each calendar month at most, so what it holds is small
 * whatever the number of likers: a creator with a million of them is scored a page at a time.
 */
export function scorer({ accountsPerMonth, fullWeightMonths, at }: ScoreRules): Scorer {
  /** The likers that count so far, by the month they registered in: each list the best first, and `accountsPerMonth` long at most. */
  const months = new Map<number, Liker[]>();
  return {
    add(liker) {
      if (liker.likes <= 0) return;
      const month = signupMonth(liker.createdAt);
      const kept = months.get(month) ?? [];
      if (!months.has(month)) months.set(month, kept);
      const place = kept.findIndex((other) => before(liker, other));
      if (place < 0) {
        if (kept.length < accountsPerMonth) kept.push(liker);
        return;
      }
      kept.splice(place, 0, liker);
      if (kept.length > accountsPerMonth) kept.pop();
    },
    result(): Score {
      let score = 0;
      let likers = 0;
      for (const kept of months.values()) {
        for (const liker of kept) {
          score += liker.likes * ageWeight(liker.createdAt, at, fullWeightMonths);
          likers += 1;
        }
      }
      return { score, likers };
    },
  };
}

/** The engagement score of a creator whose likers are `likers`, each given once (see scorer). */
export function scoreOf(likers: Iterable<Liker>, rules: ScoreRules): Score {
  const adding = scorer(rules);
  for (const liker of likers) adding.add(liker);
  return adding.result();
}

/** An amount, written as a decimal with PAYOUT_DECIMALS decimal places at most, in units of 10^-PAYOUT_DECIMALS. Throws for a text that isn't one. */
export function amountUnits(amount: string): bigint {
  const parts = new RegExp(`^(\\d+)(?:\\.(\\d{1,${PAYOUT_DECIMALS}}))?$`).exec(amount.trim());
  if (!parts) throw new Error(`"${amount}" is not an amount with at most ${PAYOUT_DECIMALS} decimal places`);
  return BigInt(parts[1]!) * UNITS + BigInt((parts[2] ?? '').padEnd(PAYOUT_DECIMALS, '0'));
}

/** Units of 10^-PAYOUT_DECIMALS as a decimal, with no zeros it doesn't need ("0.05", "2500"). */
export function amountText(units: bigint): string {
  const whole = units / UNITS;
  const fraction = (units % UNITS).toString().padStart(PAYOUT_DECIMALS, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

/**
 * What each of `places` places is owed of `pool`, the first place first, as decimals:
 *
 *   even       the pool divided by `places`, to each
 *   laddered   half of the pool to the first, a quarter to the second, an eighth to the third,
 *              and so on: each place half of the one before it. What is left after the last
 *              (as much as the last place got) is owed to nobody
 *
 * A share is cut to PAYOUT_DECIMALS decimal places, never rounded up, so the shares never come
 * to more than the pool. A place nobody takes is owed to nobody, whichever the type: the shares
 * of the others stay what they are.
 */
export function payoutShares(pool: string, places: number, type: PayoutType): string[] {
  const units = amountUnits(pool);
  return Array.from({ length: places }, (_, i) => amountText(type === 'even' ? units / BigInt(places) : units / 2n ** BigInt(i + 1)));
}
