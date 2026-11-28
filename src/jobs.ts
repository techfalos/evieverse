import pino from 'pino';
import { loadConfig } from './config.js';
import { runJobs } from './jobs/main.js';

/**
 * The job runner (`npm run jobs`, `node dist/jobs.js`): the process that runs the server's
 * scheduled jobs (src/jobs/index.ts), beside the API (server.ts) and the compactor
 * (compactor/src/main.rs), with the same settings and the same database. It needs no Redis and
 * no store of its own, though it reads the settings whole, as every process does.
 *
 *   node dist/jobs.js                 stays up, and runs each job when it is due: what the Docker
 *                                     images run (src/standalone.ts, compose.base.yml)
 *   node dist/jobs.js --once          runs what is due and ends, with 1 if a job failed: what a
 *                                     schedule runs (deploy/terraform, a cron entry)
 *   node dist/jobs.js --once <job>    runs one job now, due or not: for an operator
 *
 * What is due and which runner has it is in the database (src/jobs/scheduler.ts), so the two
 * ways of running it come to the same, and more than one runner at a time does no harm.
 *
 * SIGINT and SIGTERM stop it: the job under way ends at its next checkpoint, and is started
 * over by the next runner. The process then exits with 0.
 */

/** The server's settings, as `loadConfig` read them from the config file and the environment. */
const config = loadConfig();

/** Says what the runner does, as the server says what it does: a line of JSON for each thing. */
const log = pino({ name: 'jobs', level: config.logLevel });

/** Aborts when the process is told to end, which stops the runner. */
const stopping = new AbortController();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    log.info({}, `${signal}: stopping`);
    stopping.abort();
  });
}
process.exit(await runJobs(process.argv.slice(2), { config, log, stop: stopping.signal }));
