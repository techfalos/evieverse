import type { Db, DbDialect } from '../db/index.js';

/** What a runner and its jobs say what they do with: a logger's three levels, as pino and Fastify have them. */
export interface JobLog {
  info(facts: object, message?: string): void;
  warn(facts: object, message?: string): void;
  error(facts: object, message?: string): void;
}

/** What a job is given for one run of it. */
export interface JobRun {
  /** The time, in UTC epoch ms, by the runner's clock. */
  now(): number;
  /**
   * What a job calls between two batches of its work. It keeps the job this runner's (the claim
   * is renewed), and is where a run ends early: it throws when the runner is stopping, or when
   * the job has become another runner's. A job lets that pass through: whatever it wrote so far
   * is written again by the run that starts it over.
   */
  checkpoint(): Promise<void>;
  log: JobLog;
}

/** A scheduled job: something the server does by the clock, and not for a request. */
export interface Job {
  /** What its row of `scheduled_jobs` is named by: letters, digits and dashes, 64 at most. */
  name: string;
  /** Whether the server's settings have it do anything. A job that is off is never run, and nothing of it is touched. */
  enabled: boolean;
  /**
   * Does the job's work, and returns when it is next due. It may be started over at any point
   * (a runner that is killed leaves it to the next), so everything it writes can be written
   * again. One that throws is tried again later (RETRY_MS).
   */
  run(run: JobRun): Promise<number>;
}

/** What a runner is made of. */
export interface RunnerOptions {
  db: Db;
  dialect: DbDialect;
  jobs: Job[];
  log: JobLog;
  /** The clock: the real one, unless a test gives its own. */
  now?: () => number;
  /** What the runner's claims are made in the name of: an id of its own, unless given. */
  id?: string;
}

/** How one run of a job went. */
export interface JobOutcome {
  name: string;
  /** `done`: it finished. `failed`: it threw, or lost its claim, and is tried again. `stopped`: the runner was stopping, and left it for the next. */
  outcome: 'done' | 'failed' | 'stopped';
  /** When it is next due: what it said, for one that finished, and when it is tried again, for one that failed. */
  nextRunAt?: number;
  /** What it failed with. */
  error?: string;
}

/** What runs the jobs (see createRunner). */
export interface Runner {
  /** The id its claims are made in the name of. */
  id: string;
  /**
   * Runs the jobs that are due and that no other runner has, one after another, and says how
   * each went. With `only`, that job alone, whether it is due or not: none if another runner has it.
   */
  runDue(only?: string): Promise<JobOutcome[]>;
  /** Runs what is due, then again every POLL_MS, until `stop` is called. */
  start(): Promise<void>;
  /** Ends `start`, and has the job under way stop at its next checkpoint. */
  stop(): void;
}
