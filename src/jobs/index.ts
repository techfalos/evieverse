import type { AppDeps } from '../deps.types.js';
import { engagementJob } from './engagement.js';
import type { Job } from './scheduler.types.js';

/**
 * The server's scheduled jobs, which the job runner runs (src/jobs.ts, scheduler.ts): a new one
 * is added here. Each says of itself whether the settings have it do anything (`enabled`).
 *
 *   engagement   the creators' engagement scores, and the payouts of a payout interval that
 *                ended (engagement.ts): on a server that offers incentives
 */
export function scheduledJobs(deps: Pick<AppDeps, 'db' | 'config'>): Job[] {
  return [engagementJob(deps)];
}
