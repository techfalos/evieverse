-- 0023_incentives
--
-- Creator incentives, and the scheduled jobs that work them out.
--
-- A server can offer its creators an incentive (MONETIZATION_INCENTIVES): a pool of a
-- cryptocurrency, shared at the end of each payout interval among the creators with the highest
-- engagement scores (src/incentives.ts). The server pays nobody itself, and holds nothing that
-- can move funds: no private key, no seed phrase, no signature. It keeps the public address each
-- creator asks to be paid at, works out who is owed what, and records what its admins say they
-- paid, from wallets of their own.
--
-- The scores are worked out by a scheduled job (src/jobs/engagement.ts), which is a process of
-- its own beside the API and the compactor (src/jobs.ts): the job runner, which this migration
-- gives its table too.

-- The scheduled jobs, one row each: when a job is next due, and which runner has it. A runner
-- adds the row of a job it knows and finds none for. Any number of runners can be up: one that
-- finds a job due takes it with one UPDATE of its row (the claim), which only one of them wins,
-- as the compactor's sweep of reposts takes its entries (content.origin_check_at).
--
-- name: the job, as the code names it (engagement).
-- next_run_at: when the job is next due. 0: at once.
-- claimed_by: the runner that has the job, by an id it makes up as it starts. NULL once it is
--   done with it.
-- claimed_until: until when the job is that runner's. A runner renews it as it works, and one
--   that is killed stops renewing it: the job is then anyone's again once this has passed, and
--   starts from its beginning. 0: nobody's.
-- last_started_at, last_finished_at: when a runner last took the job, and when one last
--   finished it without an error.
-- last_error: what the last run failed with, cut short. NULL once a run finishes without one.
CREATE TABLE scheduled_jobs (
  name              varchar(64)  NOT NULL,
  next_run_at       bigint       NOT NULL DEFAULT 0,
  claimed_by        varchar(36),
  claimed_until     bigint       NOT NULL DEFAULT 0,
  last_started_at   bigint,
  last_finished_at  bigint,
  last_error        text,
  CONSTRAINT scheduled_jobs_pk PRIMARY KEY (name)
);

-- Where each creator asks to be paid: one public receiving address a user, on the network the
-- server pays on. It is the only thing of a wallet the server holds, and it is what a block
-- explorer shows of the wallet to anyone. It is validated as an address of its network before
-- it is stored (src/payoutAddress.ts), so a private key or a seed phrase sent by mistake is
-- refused, and is neither stored nor logged.
--
-- Only its user and the server's admins read it. It is in no profile, no feed and no search,
-- and never in Redis or the content store. It goes with the account: closing one deletes the
-- row at once (src/accounts.ts).
--
-- network: bitcoin, evm or solana: what the server paid on when the address was set
--   (MONETIZATION_INCENTIVES_NETWORK). An address of another network than the server's is paid
--   nothing, so a server that changes its network asks its creators for new ones.
-- address: the address, as its network writes one: an EVM address with its checksum's case.
-- created_at, updated_at: when the user first set one, and when they last changed it.
CREATE TABLE payout_addresses (
  user_id     varchar(36)  NOT NULL,
  network     varchar(16)  NOT NULL,
  address     varchar(128) NOT NULL,
  created_at  bigint       NOT NULL,
  updated_at  bigint       NOT NULL,
  CONSTRAINT payout_addresses_pk PRIMARY KEY (user_id),
  CONSTRAINT payout_addresses_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- The payout intervals, one row each, back to back: the first starts at midnight (UTC) of the
-- day the engagement job first runs, and each next one where the one before it ended. One of
-- them is open at a time: the one whose closed_at is NULL.
--
-- starts_at, ends_at: the period, which is the likes given from starts_at up to, and not at,
--   ends_at. Its length is the payout interval as it was when the period was opened
--   (MONETIZATION_INCENTIVES_INTERVAL_DAYS): a change of the setting holds from the next one.
-- scored_at: when the period's scores were last worked out. NULL until they first are.
-- closed_at: when the job closed the period, which is when its payouts were made. NULL while it
--   is open.
-- places, payout, pool, currency, network: the terms the period was closed on, as the settings
--   were then: how many creators are paid, how the pool is shared (even or laddered), the pool
--   as a decimal, what it is in (BTC, USDC), and the network it is paid on. NULL while the
--   period is open: an open period goes by the settings as they are.
CREATE TABLE incentive_periods (
  id         varchar(36)  NOT NULL,
  starts_at  bigint       NOT NULL,
  ends_at    bigint       NOT NULL,
  scored_at  bigint,
  closed_at  bigint,
  places     integer,
  payout     varchar(16),
  pool       varchar(40),
  currency   varchar(16),
  network    varchar(16),
  CONSTRAINT incentive_periods_pk PRIMARY KEY (id),
  CONSTRAINT incentive_periods_starts_uq UNIQUE (starts_at)
);

-- What the engagement job works with, and nothing reads but the job: each run empties the two
-- tables and fills them again.
--
-- engagement_influence: how much a user's like weighs, for every user in good standing (not
-- banned, not closed) whose posts are liked at all.
--
-- likes: the likes of all of the user's posts that count, whenever they were given: posts
--   written here, not disclosed as made with AI, not set for deletion, and not withheld (in the
--   moderation queue, or hidden because their original is gone).
-- account_created_at: when the user registered, which is what their like is weighted by.
CREATE TABLE engagement_influence (
  user_id             varchar(36) NOT NULL,
  likes               bigint      NOT NULL,
  account_created_at  bigint      NOT NULL,
  CONSTRAINT engagement_influence_pk PRIMARY KEY (user_id)
);

-- engagement_likers: who liked whose posts in the period being scored: one row for each creator
-- and each other user who gave a like, in the period, to a post of the creator's that counts.
CREATE TABLE engagement_likers (
  creator_id  varchar(36) NOT NULL,
  liker_id    varchar(36) NOT NULL,
  CONSTRAINT engagement_likers_pk PRIMARY KEY (creator_id, liker_id)
);

-- The engagement scores: one row for each period and each creator who has a score above nothing
-- in it. Only admins read them (GET /monetization/incentives/periods/:periodId/scores): a score
-- is in no response to anyone else, its creator included.
--
-- score: the engagement score (see scoreOf in src/incentives.ts).
-- likers: how many users' likes it counts.
-- computed_at: when the run that worked it out started. A run writes every score of the period
--   again, and then deletes the ones an earlier run left that it didn't.
CREATE TABLE engagement_scores (
  period_id    varchar(36) NOT NULL,
  user_id      varchar(36) NOT NULL,
  score        bigint      NOT NULL,
  likers       integer     NOT NULL,
  computed_at  bigint      NOT NULL,
  CONSTRAINT engagement_scores_pk PRIMARY KEY (period_id, user_id),
  CONSTRAINT engagement_scores_period_fk FOREIGN KEY (period_id) REFERENCES incentive_periods (id) ON DELETE CASCADE,
  CONSTRAINT engagement_scores_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX engagement_scores_score_idx ON engagement_scores (period_id, score);
CREATE INDEX engagement_scores_user_idx ON engagement_scores (user_id);

-- What the server owes for each period it closed: one row for each place that was filled. An
-- admin pays it from a wallet of their own, and records that here (POST
-- /monetization/incentives/payouts/:payoutId/paid): the server sends nothing.
--
-- place: 1 for the highest score, and so on. A place nobody was eligible for has no row.
-- user_id: the creator. No foreign key: the row is the server's record of what it owed and
--   paid, and outlasts the account.
-- score: the creator's score when the period closed.
-- amount, currency: what the place is owed, as a decimal, and what it is in.
-- network, address: where it is to be paid, as the creator's address was when the period
--   closed. A change of address afterwards moves no payout that is already owed.
-- status: pending, paid, or void (an admin voided it, or the account was closed first).
-- tx_id: the transaction that paid it, as the admin gave it. NULL unless paid.
-- settled_at, settled_by: when it was marked paid or void, and the admin who did. NULL while
--   pending, and settled_by where the server voided it itself.
-- note: what the admin said of a void, or why the server voided it.
CREATE TABLE incentive_payouts (
  id          varchar(36)  NOT NULL,
  period_id   varchar(36)  NOT NULL,
  place       integer      NOT NULL,
  user_id     varchar(36)  NOT NULL,
  score       bigint       NOT NULL,
  amount      varchar(40)  NOT NULL,
  currency    varchar(16)  NOT NULL,
  network     varchar(16)  NOT NULL,
  address     varchar(128) NOT NULL,
  status      varchar(8)   NOT NULL DEFAULT 'pending',
  tx_id       varchar(128),
  settled_at  bigint,
  settled_by  varchar(36),
  note        varchar(500),
  created_at  bigint       NOT NULL,
  CONSTRAINT incentive_payouts_pk PRIMARY KEY (id),
  CONSTRAINT incentive_payouts_place_uq UNIQUE (period_id, place),
  CONSTRAINT incentive_payouts_period_fk FOREIGN KEY (period_id) REFERENCES incentive_periods (id)
);
CREATE INDEX incentive_payouts_user_idx ON incentive_payouts (user_id, created_at);
