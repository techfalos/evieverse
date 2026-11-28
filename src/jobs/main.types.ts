import type { Config } from '../config.js';
import type { JobLog } from './scheduler.types.js';

/** What the job runner was asked on its command line. */
export interface JobsCommand {
  /** `--once`: run what is due and end, where the runner otherwise stays up. */
  once: boolean;
  /** With `--once`, the one job to run, due or not. */
  only?: string;
}

/** What the job runner runs with. */
export interface JobsOptions {
  config: Config;
  log: JobLog;
  /** The clock: the real one, unless a test gives its own. */
  now?: () => number;
  /** Ends a runner that stays up, once it aborts: the job under way stops at its next checkpoint. */
  stop?: AbortSignal;
}
