import { setTimeout as delay } from 'node:timers/promises';
import { createDb } from '../db/index.js';
import { schemaReady } from '../db/migrator.js';
import { scheduledJobs } from './index.js';
import type { JobsCommand, JobsOptions } from './main.types.js';
import { createRunner } from './scheduler.js';

/**
 * What the job runner does once it is started (src/jobs.ts), apart from the process around it,
 * so a test can run it too.
 *
 * It never migrates the database: the API does as it starts, or a deployment's own step does
 * (`npm run migrate`), and a second process that did would race it. A runner that stays up
 * waits for the schema, as the compactor does. One that runs once and ends (`--once`) doesn't
 * wait: it says the schema is behind and fails, and whatever scheduled it runs it again.
 */

/** How often a runner that stays up looks whether the schema is up to date yet. */
const SCHEMA_POLL_MS = 2000;

/** What `args` (the command line, after the program) ask for; throws for anything the runner doesn't take. */
export function jobsCommand(args: string[]): JobsCommand {
  const [first, second, ...rest] = args;
  if (first === undefined) return { once: false };
  if (first !== '--once' || rest.length > 0 || second?.startsWith('-')) throw new Error('usage: jobs [--once [<job>]]');
  return { once: true, ...(second !== undefined && { only: second }) };
}

/**
 * Runs the server's scheduled jobs (see scheduler.ts), and returns what the process exits with.
 *
 *   no argument      stays up: runs what is due, and looks again every minute, until `stop`
 *                    aborts. 0
 *   --once           runs what is due now, and ends. 1 if a job failed, or the schema is behind
 *   --once <job>     runs that job now, due or not. 1 if it failed, if there is no such job,
 *                    or if the settings have it off. 0, with nothing run, if another runner
 *                    is running it
 */
export async function runJobs(args: string[], { config, log, now = Date.now, stop }: JobsOptions): Promise<number> {
  let command: JobsCommand;
  try {
    command = jobsCommand(args);
  } catch (err) {
    log.error({}, (err as Error).message);
    return 1;
  }
  const db = await createDb(config.db);
  try {
    const jobs = scheduledJobs({ db, config });
    const runner = createRunner({ db, dialect: config.db.dialect, jobs, log, now });

    if (command.once) {
      if (!(await schemaReady(db))) {
        log.error({}, 'the database schema is not up to date, and the job runner does not migrate it: start the API, or run `npm run migrate`, first');
        return 1;
      }
      if (command.only !== undefined) {
        const job = jobs.find(({ name }) => name === command.only);
        if (!job) {
          log.error({ jobs: jobs.map(({ name }) => name) }, `there is no job named ${command.only}`);
          return 1;
        }
        if (!job.enabled) {
          log.error({ job: job.name }, "the server's settings have this job off");
          return 1;
        }
      }
      const outcomes = await runner.runDue(command.only);
      if (command.only !== undefined && outcomes.length === 0) log.info({ job: command.only }, 'another runner is running this job');
      return outcomes.some(({ outcome }) => outcome === 'failed') ? 1 : 0;
    }

    stop?.addEventListener('abort', () => runner.stop(), { once: true });
    for (let told = false; !stop?.aborted && !(await schemaReady(db)); told = true) {
      if (!told) log.info({}, 'waiting for the database schema to be brought up to date');
      await delay(SCHEMA_POLL_MS, undefined, { signal: stop }).catch(() => {});
    }
    if (stop?.aborted) return 0;
    log.info({ runner: runner.id, jobs: jobs.filter(({ enabled }) => enabled).map(({ name }) => name) }, 'job runner started');
    await runner.start();
    return 0;
  } finally {
    await db.destroy();
  }
}
