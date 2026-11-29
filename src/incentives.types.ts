import type { PayoutNetwork, PayoutType } from './config.js';

/** What a server that offers incentives offers: its settings, as GET /rules gives them to anyone and a period is closed on. */
export interface IncentiveTerms {
  /** The network the pool is paid on, which a creator's payout address has to be of. */
  network: PayoutNetwork;
  /** What the pool is in: a ticker (BTC, USDC). */
  currency: string;
  /** The pool of one payout interval, as a decimal. */
  pool: string;
  /** How many creators a period pays: the ones with the highest engagement scores. */
  top: number;
  /** How the pool is shared among them. */
  payout: PayoutType;
  /** The payout interval, in days. */
  intervalDays: number;
}

/** A user who liked a creator's posts in a period, as far as the creator's score goes by them. */
export interface Liker {
  userId: string;
  /** What their like weighs before their account's age does: the likes of all of their own posts that count, from others than themselves. */
  likes: number;
  /** When they registered. */
  createdAt: number;
}

/** How likers are counted toward a score: the two settings of it, and the time accounts' ages are told at. */
export interface ScoreRules {
  /** Of the likers who registered in the same calendar month, how many count. */
  accountsPerMonth: number;
  /** How many months old an account is when its like weighs the most it can. */
  fullWeightMonths: number;
  /** When the ages are told: the end of the period. */
  at: number;
}

/** What a creator's likers come to. */
export interface Score {
  /** The engagement score: a whole number. */
  score: number;
  /** How many likers it counts. */
  likers: number;
}

/** What adds up a creator's score, a liker at a time (see scorer). */
export interface Scorer {
  /** Counts a liker, who is given once. */
  add(liker: Liker): void;
  /** The score of the likers given so far. */
  result(): Score;
}
