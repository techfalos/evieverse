import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { ENGAGEMENT_JOB } from '../src/jobs/engagement.js';
import { jobsCommand, runJobs } from '../src/jobs/main.js';
import { CLAIM_MS, createRunner, RETRY_MS } from '../src/jobs/scheduler.js';
import type { Job, JobLog, JobRun } from '../src/jobs/scheduler.types.js';
import { DAY, MINUTE } from '../src/time.js';
import { createTestContext, TARGETS, TEST_REDIS_URL, type TestContext } from './helpers.js';

/** A log that keeps what it is told, by level. */
function recorder() {
  const lines: { level: string; facts: object; message?: string }[] = [];
  const at = (level: string) => (facts: object, message?: string) => void lines.push({ level, facts, message });
  const log: JobLog = { info: at('info'), warn: at('warn'), error: at('error') };
  return { log, lines, said: (level: string) => lines.filter((line) => line.level === level).map((line) => line.message) };
}

/** What the incentives of a server that offers them are set to, for the tests that run its one real job. */
const OFFER = { enabled: true, network: 'evm' as const, currency: 'ETH', pool: '1' };

describe('the job runner\'s command line', () => {
  it('stays up unless told to run once, and takes one job by name', () => {
    expect(jobsCommand([])).toEqual({ once: false });
    expect(jobsCommand(['--once'])).toEqual({ once: true });
    expect(jobsCommand(['--once', 'engagement'])).toEqual({ once: true, only: 'engagement' });
    for (const args of [['engagement'], ['--often'], ['--once', '--all'], ['--once', 'a', 'b']]) expect(() => jobsCommand(args), args.join(' ')).toThrow(/usage/);
  });
});

for (const target of TARGETS) {
  describe(`scheduled jobs (${target.name})`, () => {
    let ctx: TestContext;
    afterEach(() => ctx.close());

    const row = (name: string) => ctx.db.selectFrom('scheduled_jobs').selectAll().where('name', '=', name).executeTakeFirst();
    /** A runner of `jobs` on the test's database and clock. */
    const runner = (jobs: Job[], id?: string) => {
      const { log, lines, said } = recorder();
      return { ...createRunner({ db: ctx.db, dialect: target.dialect, jobs, log, now: () => ctx.clock.now, id }), lines, said };
    };
    /** A job that counts its runs, and is due again `everyMs` after each. */
    const counting = (name: string, everyMs: number, enabled = true) => {
      const job = { name, enabled, runs: 0, run: async (run: JobRun) => (job.runs += 1, run.now() + everyMs) };
      return job;
    };

    it('runs a job when it is due, and not again until it is due again', async () => {
      ctx = await createTestContext(target);
      const job = counting('hourly', 60 * MINUTE);
      const off = counting('never', MINUTE, false);
      const one = runner([job, off]);
      const started = ctx.clock.now;

      // A job the server has never run is due at once.
      expect(await one.runDue()).toEqual([{ name: 'hourly', outcome: 'done', nextRunAt: started + 60 * MINUTE }]);
      expect(job.runs).toBe(1);
      expect(await row('hourly')).toEqual({ name: 'hourly', next_run_at: started + 60 * MINUTE, claimed_by: null, claimed_until: 0, last_started_at: started, last_finished_at: started, last_error: null });

      // Not due: nothing runs, whoever looks.
      ctx.clock.now += 59 * MINUTE;
      expect(await one.runDue()).toEqual([]);
      expect(await runner([job]).runDue()).toEqual([]);
      expect(job.runs).toBe(1);

      ctx.clock.now += MINUTE;
      expect((await one.runDue()).map(({ outcome }) => outcome)).toEqual(['done']);
      expect(job.runs).toBe(2);

      // By name, it runs whether it is due or not.
      expect((await one.runDue('hourly')).map(({ outcome }) => outcome)).toEqual(['done']);
      expect(job.runs).toBe(3);

      // A job the settings have off is never run, by name either, and has no row.
      expect(await one.runDue('never')).toEqual([]);
      expect(off.runs).toBe(0);
      expect(await row('never')).toBeUndefined();
    });

    it('lets one runner have a job at a time, and gives the job of a runner that was killed to the next', async () => {
      ctx = await createTestContext(target);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let entered!: () => void;
      const running = new Promise<void>((resolve) => (entered = resolve));
      let lost: unknown;
      const slow: Job = {
        name: 'slow',
        enabled: true,
        async run(run) {
          entered();
          await held;
          // Its claim has run out by now, and the job is another runner's.
          await run.checkpoint().catch((err: unknown) => {
            lost = err;
            throw err;
          });
          return run.now();
        },
      };
      const quick = counting('slow', DAY);
      const first = runner([slow], 'first');
      const second = runner([quick], 'second');

      const firstRun = first.runDue();
      await running;
      expect((await row('slow'))?.claimed_by).toBe('first');
      // The second runner finds the job taken, due as it is, and asked for by name or not.
      expect(await second.runDue()).toEqual([]);
      expect(await second.runDue('slow')).toEqual([]);
      expect(quick.runs).toBe(0);

      // The first runner is as good as killed: it renews nothing, and its claim runs out.
      ctx.clock.now += CLAIM_MS;
      expect((await second.runDue()).map(({ outcome }) => outcome)).toEqual(['done']);
      expect(quick.runs).toBe(1);
      const after = await row('slow');
      expect(after).toMatchObject({ claimed_by: null, next_run_at: ctx.clock.now + DAY, last_error: null });

      // The first runner comes back, learns at its next checkpoint that the job isn't its own, and leaves the row alone.
      release();
      expect((await firstRun).map(({ outcome }) => outcome)).toEqual(['failed']);
      expect(String(lost)).toContain("another runner's");
      expect(await row('slow')).toEqual(after);
      expect(first.said('warn')).toHaveLength(1);
    });

    it('keeps what a failed run failed with, tries again later, and forgets it once a run goes through', async () => {
      ctx = await createTestContext(target);
      let fail = true;
      const flaky: Job = {
        name: 'flaky',
        enabled: true,
        async run(run) {
          if (fail) throw new Error(`the disk is full ${'x'.repeat(2000)}`);
          return run.now() + DAY;
        },
      };
      const one = runner([flaky]);
      const started = ctx.clock.now;

      const [failed] = await one.runDue();
      expect(failed).toMatchObject({ name: 'flaky', outcome: 'failed', nextRunAt: started + RETRY_MS });
      const kept = await row('flaky');
      expect(kept).toMatchObject({ next_run_at: started + RETRY_MS, claimed_by: null, claimed_until: 0, last_started_at: started, last_finished_at: null });
      // Cut short: a row holds a line of it, not a stack of any length.
      expect(kept!.last_error).toMatch(/^the disk is full x+…$/);
      expect(kept!.last_error!.length).toBe(1000);

      // Not before its time.
      ctx.clock.now += RETRY_MS - 1;
      expect(await one.runDue()).toEqual([]);
      ctx.clock.now += 1;
      fail = false;
      expect((await one.runDue()).map(({ outcome }) => outcome)).toEqual(['done']);
      expect(await row('flaky')).toMatchObject({ next_run_at: ctx.clock.now + DAY, last_finished_at: ctx.clock.now, last_error: null });
    });

    it('stops a job at its next checkpoint when the runner is told to stop, and leaves it due', async () => {
      ctx = await createTestContext(target);
      let batches = 0;
      let stop = () => {};
      const long: Job = {
        name: 'long',
        enabled: true,
        async run(run) {
          for (;;) {
            await run.checkpoint();
            batches += 1;
            if (batches === 3) stop();
          }
        },
      };
      const one = runner([long]);
      stop = one.stop;
      expect(await one.runDue()).toEqual([{ name: 'long', outcome: 'stopped' }]);
      expect(batches).toBe(3);
      // Nobody's, and as due as it was: the next runner starts it over.
      expect(await row('long')).toMatchObject({ next_run_at: 0, claimed_by: null, claimed_until: 0, last_finished_at: null, last_error: null });
      // A stopped runner takes nothing more.
      expect(await one.runDue()).toEqual([]);
      await one.start();
    });

    it('renews its claim as a long job works, so no other runner takes the job from it', async () => {
      ctx = await createTestContext(target);
      const other = counting('long', DAY);
      const second = runner([other], 'second');
      const taken: unknown[] = [];
      const one = runner(
        [
          {
            name: 'long',
            enabled: true,
            async run(run) {
              // Three times as long as a claim lasts, a few minutes a batch.
              for (let batch = 0; batch < 15; batch++) {
                ctx.clock.now += 2 * MINUTE;
                await run.checkpoint();
                taken.push(...(await second.runDue()));
              }
              return run.now() + DAY;
            },
          },
        ],
        'first',
      );
      expect((await one.runDue()).map(({ outcome }) => outcome)).toEqual(['done']);
      expect(taken).toEqual([]);
      expect(other.runs).toBe(0);
    });

    it('runs what is due once and ends, with what says whether it went through', async () => {
      ctx = await createTestContext(target, { monetization: { incentives: OFFER } });
      const { log, said } = recorder();
      const once = (args: string[], config = ctx.config) => runJobs(args, { config, log, now: () => ctx.clock.now });

      // The engagement job, which is the server's one job: due at once, and done.
      expect(await once(['--once'])).toBe(0);
      const done = await row(ENGAGEMENT_JOB);
      expect(done).toMatchObject({ claimed_by: null, last_finished_at: ctx.clock.now, last_error: null, next_run_at: ctx.clock.now + DAY });
      expect(await ctx.db.selectFrom('incentive_periods').select(['closed_at']).execute()).toEqual([{ closed_at: null }]);
      // Nothing due: it ends at once, and well.
      expect(await once(['--once'])).toBe(0);
      expect(await row(ENGAGEMENT_JOB)).toEqual(done);
      // By name, it runs again.
      ctx.clock.now += MINUTE;
      expect(await once(['--once', ENGAGEMENT_JOB])).toBe(0);
      expect((await row(ENGAGEMENT_JOB))?.last_finished_at).toBe(ctx.clock.now);

      // What it can't do, it says, and fails: a job there is none of, a command it doesn't take, a job the settings have off.
      expect(await once(['--once', 'nothing'])).toBe(1);
      expect(await once(['--twice'])).toBe(1);
      const off = loadConfig({ db: ctx.config.db, redis: { url: TEST_REDIS_URL } }, {});
      expect(await once(['--once', ENGAGEMENT_JOB], off)).toBe(1);
      expect(said('error')).toEqual(['there is no job named nothing', 'usage: jobs [--once [<job>]]', "the server's settings have this job off"]);
      // With every job off, there is nothing to run, and nothing wrong with that.
      expect(await once(['--once'], off)).toBe(0);

      // A job that fails makes the run fail, and is kept as due again later.
      await sql`DROP TABLE engagement_likers`.execute(ctx.db);
      ctx.clock.now += DAY;
      expect(await once(['--once'])).toBe(1);
      const failed = await row(ENGAGEMENT_JOB);
      expect(failed).toMatchObject({ claimed_by: null, next_run_at: ctx.clock.now + RETRY_MS });
      expect(failed!.last_error).toMatch(/engagement_likers/);
    });

    it('does not migrate: a runner that runs once fails on a database whose schema is behind', async () => {
      ctx = await createTestContext(target);
      const { log, said } = recorder();
      if (target.dialect === 'sqlite') {
        // A database nothing has migrated.
        const dir = await mkdtemp(join(tmpdir(), 'evieverse-jobs-'));
        try {
          const config = loadConfig({ db: { dialect: 'sqlite', url: join(dir, 'empty.sqlite') }, redis: { url: TEST_REDIS_URL } }, {});
          expect(await runJobs(['--once'], { config, log })).toBe(1);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      } else {
        // One that lacks the newest migration.
        await sql`DELETE FROM kysely_migration WHERE name = '0023_incentives'`.execute(ctx.db);
        expect(await runJobs(['--once'], { config: ctx.config, log })).toBe(1);
      }
      expect(said('error')).toEqual(['the database schema is not up to date, and the job runner does not migrate it: start the API, or run `npm run migrate`, first']);

      // One that stays up waits for the schema instead, and ends when it is told to.
      const stopping = new AbortController();
      const config = target.dialect === 'sqlite' ? loadConfig({ db: { dialect: 'sqlite', url: join(ctx.dir, 'none.sqlite') }, redis: { url: TEST_REDIS_URL } }, {}) : ctx.config;
      const up = runJobs([], { config, log, stop: stopping.signal });
      await expect.poll(() => said('info')).toContain('waiting for the database schema to be brought up to date');
      stopping.abort();
      expect(await up).toBe(0);
    });
  });
}
