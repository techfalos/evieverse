import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ignoreConflicts } from '../db/index.js';
import { MINUTE } from '../time.js';
import type { Job, JobOutcome, JobRun, Runner, RunnerOptions } from './scheduler.types.js';

/**
 * The scheduled jobs: what the server does by the clock, and not for a request. The job runner
 * (src/jobs.ts) is a process of its own beside the API and the compactor, with the same
 * settings and the same database, and this is what it runs.
 *
 * What is due, and who is doing it, is in the database (`scheduled_jobs`, one row a job), so a
 * runner holds nothing between two looks, and it doesn't matter how it comes to be running: one
 * that stays up and looks every minute (the Docker images), or one that a schedule starts, runs
 * what is due and ends (`--once`: a scheduled task of a cloud deployment, a cron entry). Any
 * number of them can be up at once.
 *
 * A runner takes a job with one UPDATE of its row, which sets the row's claim to itself where
 * the job is due and nobody's: of the runners that try at once, the database lets one through.
 * It renews the claim as the job works (see JobRun.checkpoint), and gives the job back when it
 * is done, with the time it is next due. A runner that is killed gives nothing back: its claim
 * runs out (CLAIM_MS), and the job is then started over by whichever runner looks next. So a
 * job is written to be started over at any point (see Job.run).
 *
 * A runner that is told to stop lets the job under way reach its next checkpoint, and gives the
 * job back as due as it was, for the next runner to start over.
 */

/** How long a claim lasts unless it is renewed: how long a job is left alone after its runner was killed. */
export const CLAIM_MS = 10 * MINUTE;

/** How old a claim is before a checkpoint renews it: a job checks in far more often than its claim needs writing. */
const RENEW_AFTER_MS = MINUTE;

/** How long after a run that failed the job is due again. */
export const RETRY_MS = 10 * MINUTE;

/** How often a runner that stays up looks for jobs that are due. */
export const POLL_MS = MINUTE;

/** How much of an error's message a job's row keeps (`last_error`). */
const MAX_ERROR_CHARS = 1000;

/** What a checkpoint throws in a runner that is stopping: the run ends there, and the job is left as due as it was. */
export class JobStopped extends Error {
  constructor(name: string) {
    super(`the job ${name} was stopped, and starts over on its next run`);
  }
}

/** What a checkpoint throws once the job is another runner's: this one's claim ran out before it was renewed. */
export class ClaimLost extends Error {
  constructor(name: string) {
    super(`the job ${name} is another runner's now: this one's claim ran out`);
  }
}

/** What a job's row keeps of the error a run failed with. */
function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text;
}

/** A runner of `jobs` (see the top of this file). It doesn't open the database, and doesn't close it. */
export function createRunner({ db, dialect, jobs, log, now = Date.now, id = randomUUID() }: RunnerOptions): Runner {
  /** Ends the wait between two looks of `start`, and says the runner is stopping. */
  const stopped = new AbortController();

  /** Sets what a job's row says, where the job is still this runner's. False where it no longer is. */
  async function release(name: string, set: { next_run_at?: number; last_finished_at?: number; last_error?: string | null }): Promise<boolean> {
    const done = await db
      .updateTable('scheduled_jobs')
      .set({ claimed_by: null, claimed_until: 0, ...set })
      .where('name', '=', name)
      .where('claimed_by', '=', id)
      .executeTakeFirst();
    return Number(done.numUpdatedRows) === 1;
  }

  /** Takes a job that is nobody's, and due, or with `force`, due or not. False where it isn't, or where another runner took it first. */
  async function claim(name: string, force: boolean): Promise<boolean> {
    const at = now();
    let take = db
      .updateTable('scheduled_jobs')
      .set({ claimed_by: id, claimed_until: at + CLAIM_MS, last_started_at: at })
      .where('name', '=', name)
      .where('claimed_until', '<=', at);
    if (!force) take = take.where('next_run_at', '<=', at);
    return Number((await take.executeTakeFirst()).numUpdatedRows) === 1;
  }

  /** Runs a job this runner has claimed, and gives it back. */
  async function work(job: Job): Promise<JobOutcome> {
    let renewedAt = now();
    const run: JobRun = {
      now,
      log,
      async checkpoint() {
        if (stopped.signal.aborted) throw new JobStopped(job.name);
        const at = now();
        if (at - renewedAt < RENEW_AFTER_MS) return;
        const renewed = await db
          .updateTable('scheduled_jobs')
          .set({ claimed_until: at + CLAIM_MS })
          .where('name', '=', job.name)
          .where('claimed_by', '=', id)
          .executeTakeFirst();
        if (Number(renewed.numUpdatedRows) !== 1) throw new ClaimLost(job.name);
        renewedAt = at;
      },
    };
    try {
      const nextRunAt = await job.run(run);
      await release(job.name, { next_run_at: nextRunAt, last_finished_at: now(), last_error: null });
      log.info({ job: job.name, nextRunAt: new Date(nextRunAt).toISOString() }, 'job done');
      return { name: job.name, outcome: 'done', nextRunAt };
    } catch (err) {
      if (err instanceof JobStopped) {
        await release(job.name, {});
        log.info({ job: job.name }, 'job stopped: it starts over on its next run');
        return { name: job.name, outcome: 'stopped' };
      }
      const error = errorText(err);
      // Another runner's by now: its row is that runner's to write.
      if (err instanceof ClaimLost) {
        log.warn({ job: job.name }, error);
        return { name: job.name, outcome: 'failed', error };
      }
      const nextRunAt = now() + RETRY_MS;
      await release(job.name, { next_run_at: nextRunAt, last_error: error });
      log.error({ job: job.name, err, nextRunAt: new Date(nextRunAt).toISOString() }, 'job failed: it is tried again later');
      return { name: job.name, outcome: 'failed', nextRunAt, error };
    }
  }

  async function runDue(only?: string): Promise<JobOutcome[]> {
    const wanted = jobs.filter((job) => job.enabled && (only === undefined || job.name === only));
    if (!wanted.length) return [];
    // A job this server has never run has no row yet: it gets one that is due at once.
    await ignoreConflicts(db.insertInto('scheduled_jobs').values(wanted.map(({ name }) => ({ name }))), dialect).execute();
    const outcomes: JobOutcome[] = [];
    for (const job of wanted) {
      if (stopped.signal.aborted) break;
      if (await claim(job.name, only !== undefined)) outcomes.push(await work(job));
    }
    return outcomes;
  }

  return {
    id,
    runDue,
    async start() {
      while (!stopped.signal.aborted) {
        // A look that fails (the database is away) is logged, and the next one is taken all the same.
        await runDue().catch((err) => log.error({ err }, 'could not look for the jobs that are due'));
        await delay(POLL_MS, undefined, { signal: stopped.signal }).catch(() => {});
      }
    },
    stop: () => stopped.abort(),
  };
}
