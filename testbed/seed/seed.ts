import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../../src/app.js';
import { attest, signingKeys } from '../../src/attestation.js';
import { issueApiKey } from '../../src/auth/apiKey.js';
import { loadConfig } from '../../src/config.js';
import { bootstrap, createSummaryStore } from '../../src/deps.js';
import { setAdmin } from '../../src/moderation/policy.js';
import { compactorPath } from '../../src/native.js';
import { keysAddress, type KeyFetcher } from '../../src/originKeys.js';
import { DAY, HOUR, iso } from '../../src/time.js';
import { mapLimit } from '../../src/util.js';
import {
  article,
  articleText,
  between,
  gauss,
  interests,
  pick,
  picture,
  PUBLISHERS,
  readerNames,
  rng,
  shuffle,
  topicOf,
  updateNote,
  type PublisherSpec,
} from './corpus.js';

/**
 * Seeds the testbed through the app's own routes (register, store, like, repost), so every write takes the real
 * path: object store, summaries, database and the feed queue. Each request runs on its own clock, set back
 * in time, which spreads the posts over the last SEED_DAYS days while requests run concurrently. Summaries
 * use the real clock, so only posts younger than SUMMARY_HOT_DAYS are also kept in Redis. A final
 * `--rebuild` compaction on the real clock builds the day indexes, as after Redis lost its data, and counts
 * the posts as it writes them out: the server's, and each hashtag's. A testbed that was seeded before posts
 * were counted isn't seeded again: its posts are counted the next time this runs, by a reindex.
 */

const OUT = process.env.SEED_OUT ?? '/out';
const USERS_FILE = join(OUT, 'users.json');
const POSTS = Number(process.env.SEED_POSTS ?? 2400);
const READERS = Number(process.env.SEED_READERS ?? 220);
const DAYS = Number(process.env.SEED_DAYS ?? 45);
const UPDATES = Math.round(POSTS / 100);
/** Posts that a reader reposts under other hashtags, and posts on other servers that a reader reposts here. */
const REPOSTS = Math.round(POSTS / 60);
const REMOTE_REPOSTS = Math.round(POSTS / 300);
/** Share of posts their publisher declares created with AI. */
const AI_SHARE = Number(process.env.SEED_AI_SHARE ?? 0.2);

const log = (msg: string) => console.log(`${iso(Date.now())} seed: ${msg}`);

// It posts as fast as it can, on clocks set back in time, so the limit on posts a minute is off. No
// setting spares a registration its challenge, which no person is there to solve, so the users are
// registered by an admin (see below), whose requests the limit on registrations from one address counts
// like anyone's, so it is set past them. Every post carries its planned hashtags, whatever TAGGING_MODE
// the app runs with.
const config = loadConfig({
  logLevel: 'warn',
  registerRateLimitPerHour: 1_000_000,
  postRateLimitPerMinute: 0,
  tagging: { mode: 'user' },
});
const clock = new AsyncLocalStorage<number>();
const { close, ...deps } = await bootstrap(config, () => clock.getStore() ?? Date.now());
const { db } = deps;

/** How many posts the server has counted (`postCount` of GET /rules), which is what its compactor keeps as it writes posts out. */
async function countedPosts(): Promise<number> {
  const row = await db.selectFrom('server_counts').select('post_count').where('id', '=', 'server').executeTakeFirst();
  return Number(row?.post_count ?? 0);
}

const { n: existingUsers } = await db.selectFrom('users').select(db.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
if (Number(existingUsers) > 0) {
  // A testbed that was seeded before the server counted its posts has posts and counts of 0: the schema is
  // brought up to date as this starts, and the posts were written out long ago. The reindex counts them, for
  // the server and for each hashtag, as it does on any server that had posts before (`compactor reindex`).
  const { n: seededPosts } = await db.selectFrom('content').select(db.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
  const uncounted = existsSync(USERS_FILE) && Number(seededPosts) > 0 && (await countedPosts()) === 0;
  await close();
  if (uncounted) {
    log(`counting the ${seededPosts} posts that were seeded before posts were counted`);
    execFileSync(compactorPath(), ['reindex'], { stdio: 'inherit', env: { ...process.env, LOG_LEVEL: 'warn' } });
    log('counted the posts');
  }
  if (existsSync(USERS_FILE)) {
    log(`already seeded (${existingUsers} users); run \`docker compose -f testbed/docker-compose.yml down -v\` to start over`);
    process.exit(0);
  }
  log('a previous seed did not finish; run `docker compose -f testbed/docker-compose.yml down -v` and start again');
  process.exit(1);
}

/**
 * The other servers some reposts are of posts on. They are made up, so each is given a key here to sign its
 * posts' attestations with, and the app asks this file for their keys where it would ask them over https.
 * The keys are made anew on every run, and kept nowhere: nothing signs for these servers once the seed is done.
 */
const OTHER_SERVERS = [
  { host: 'harbor-dispatch.example.org', username: 'Harbor Dispatch' },
  { host: 'northline.example.org', username: 'Northline Wire' },
  { host: 'lantern.example.org', username: 'The Daily Lantern' },
].map((server) => ({ ...server, key: signingKeys([randomBytes(32).toString('base64')])[0]! }));
const keyFetcher: KeyFetcher = async (address) => {
  const server = OTHER_SERVERS.find(({ host }) => address === keysAddress(`https://${host}`));
  if (!server) throw new Error(`the seed has no server at ${address}`);
  return { keys: [{ id: server.key.id, algorithm: 'ed25519', publicKey: server.key.publicKey }] };
};

// Summaries are written on the real clock, whatever the request's.
const summaries = createSummaryStore(config, deps.hot);
const app = await buildApp({ ...deps, summaries }, { logger: { level: 'error' }, keyFetcher });
await app.ready();

async function call<T>(time: number, opts: InjectOptions): Promise<T> {
  // With a callback, inject dispatches at once, inside the clock; without one it waits for `then`, outside it.
  const res = await new Promise<LightMyRequestResponse>((resolve, reject) =>
    clock.run(time, () => app.inject(opts, (err, response) => (err ? reject(err) : resolve(response!)))),
  );
  if (res.statusCode >= 300) {
    throw new Error(`${opts.method} ${opts.url} at ${iso(time)} -> ${res.statusCode} ${res.body}`);
  }
  return res.json() as T;
}

// Everything random is drawn up front, so the data is the same on every run.
const r = rng(20261109);
// Streams of their own, so the AI flags, captions and titles leave every other draw as it was.
const rAi = rng(20261110);
const rCaption = rng(20261111);
const rTitle = rng(20261113);
/** Whether the server's posts have titles (POST_TITLES): the seed's posts are sent with theirs unless it has them off, which refuses a post with one. */
const TITLES = config.postTitles !== 'off';
const start = Date.now();
const registeredAt = start - (DAYS + 1) * DAY;

interface UserPlan {
  username: string;
  role: 'publisher' | 'reader';
  interests: string[];
  spec?: PublisherSpec;
}
const userPlans: UserPlan[] = [
  ...PUBLISHERS.map((spec) => ({
    username: spec.username,
    role: 'publisher' as const,
    interests: [...new Set([...spec.beats.map(topicOf), ...spec.beats])],
    spec,
  })),
  ...readerNames(r, READERS).map((name) => ({
    username: name,
    role: 'reader' as const,
    interests: interests(r),
  })),
];
const readerIdx = userPlans.flatMap((u, i) => (u.role === 'reader' ? [i] : []));

/** Newest first in weight: a third in the last two days, a third in the rest of the week, a third before. */
function postedAt(): number {
  const x = r();
  const age = x < 0.35 ? r() * 2 * DAY : x < 0.65 ? (2 + r() * 5) * DAY : (7 + r() * (DAYS - 7)) * DAY;
  return start - Math.round(Math.max(age, 60_000));
}

const totalPull = PUBLISHERS.reduce((s, p) => s + p.pull, 0);
function publisher(): number {
  let x = r() * totalPull;
  return Math.max(0, PUBLISHERS.findIndex((p) => (x -= p.pull) < 0));
}

/** What /store is sent for a post, but its hashtags and AI flag. */
type PostBody =
  | { type: 'image'; content: string; contentEncoding: 'base64'; contentType: 'image/png'; filename: string; text?: string }
  | { type: 'text'; text: string }
  | { type: 'link'; url: string };

interface PostPlan {
  n: number;
  author: number;
  time: number;
  /** Its title: an article's, or for a picture, its caption or a headline of its beat. Sent where the server's posts have titles. */
  title: string;
  body: PostBody;
  tags: string[];
  aiGenerated: boolean;
  likers: { user: number; time: number }[];
  stored?: Promise<string>;
  contentId?: string;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const posts: PostPlan[] = [];
for (let n = 1; n <= POSTS; n++) {
  const author = publisher();
  const spec = PUBLISHERS[author]!;
  const beat = pick(r, spec.beats);
  const tags = [topicOf(beat), beat];
  if (spec.beats.length > 1 && r() < 0.35) tags.push(pick(r, spec.beats.filter((b) => b !== beat)));
  const time = postedAt();
  const id = String(n).padStart(4, '0');

  let body: PostBody;
  let title: string;
  if (r() < (spec.images ?? 0.04)) {
    if (!tags.includes('photography') && r() < 0.5) tags.push('photography');
    const png = picture(r, topicOf(beat));
    const caption = rCaption() < 0.6 ? article(rCaption, beat, tags).title : undefined;
    title = article(rTitle, beat, tags).title;
    body = { type: 'image', content: png.toString('base64'), contentEncoding: 'base64', contentType: 'image/png', filename: `seed-${id}.png`, ...(caption && { text: caption }) };
  } else {
    const a = article(r, beat, tags);
    title = a.title;
    // Some publishers' posts link to the article on their own site.
    body = r() < 0.08 ? { type: 'link', url: `https://${spec.host}.example.com/${beat}/${slug(a.title)}-${id}` } : { type: 'text', text: articleText(a) };
  }
  const plan = { n, author, time, title, tags, body };

  // Heavy-tailed likes; four in ten posts get none, and posts under 12 hours old have had less time.
  const age = start - time;
  const likes = r() < 0.4 ? 0 : Math.floor(Math.exp(1.5 + 1.1 * gauss(r)) * spec.pull * Math.min(1, age / (12 * HOUR)));
  const fans = new Set(readerIdx.filter((i) => userPlans[i]!.interests.some((t) => tags.includes(t))));
  const others = readerIdx.filter((i) => !fans.has(i));
  const likers = [...shuffle(r, [...fans]), ...shuffle(r, others)].slice(0, likes).map((user) => ({
    user,
    time: time + Math.round(r() * Math.min(age - 30_000, 2 * DAY)),
  }));
  posts.push({ ...plan, aiGenerated: rAi() < AI_SHARE, likers });
}
posts.sort((a, b) => a.time - b.time);

// A few text posts older than a day are edited some hours later.
const updates = shuffle(
  r,
  posts.filter((p) => p.body.type === 'text' && p.time < start - DAY),
)
  .slice(0, UPDATES)
  .map((p) => {
    const tags = p.tags.length > 2 && r() < 0.3 ? p.tags.slice(0, 2) : p.tags;
    const { text } = p.body as Extract<PostBody, { type: 'text' }>;
    const body: PostBody = { type: 'text', text: `${updateNote(r)}\n\n${text}` };
    return { post: p, body, tags, time: Math.min(p.time + between(r, 1, 20) * HOUR, start - 10 * 60_000) };
  });

// Some posts older than a few hours are reposted (POST /repost) by a reader who follows one of their hashtags,
// under one or two of the reader's other interests, some time after they were posted. Draws of their own,
// so every other draw is as it was.
const rRepost = rng(20261112);
interface RepostPlan {
  post: PostPlan;
  user: number;
  tags: string[];
  time: number;
}
const reposts: RepostPlan[] = [];
for (const p of shuffle(rRepost, posts.filter((p) => p.time < start - 6 * HOUR))) {
  if (reposts.length >= REPOSTS) break;
  const others = (i: number) => userPlans[i]!.interests.filter((t) => !p.tags.includes(t));
  const fans = readerIdx.filter((i) => userPlans[i]!.interests.some((t) => p.tags.includes(t)) && others(i).length > 0);
  if (!fans.length) continue;
  const user = pick(rRepost, fans);
  const tags = shuffle(rRepost, others(user)).slice(0, rRepost() < 0.3 ? 2 : 1);
  reposts.push({ post: p, user, tags, time: p.time + Math.round((0.2 + 0.75 * rRepost()) * (start - p.time)) });
}

// And a few readers repost a post that is on another server: the server keeps a link to it with its summary,
// as that server signed it (its attestation), which the reader's client sends. The other servers are made up
// (see OTHER_SERVERS), so these are text posts: there are no bytes to read there.
const remoteReposts = Array.from({ length: REMOTE_REPOSTS }, () => {
  const user = pick(rRepost, readerIdx);
  const beat = pick(rRepost, pick(rRepost, PUBLISHERS).beats);
  const tags = [topicOf(beat), beat];
  const from = pick(rRepost, OTHER_SERVERS);
  const time = start - Math.round((0.05 + rRepost() * 5) * DAY);
  const a = article(rRepost, beat, tags);
  return {
    user,
    tags,
    time,
    // Signed as of the repost's own time: an attestation is good for minutes.
    origin: {
      attestation: attest(
        from.key,
        {
          url: `https://${from.host}/content/${randomUUID()}`,
          publisher: { userId: randomUUID(), username: from.username },
          // Its title on its own server, which this one keeps with the entry, and shows where its own titles are on.
          title: a.title,
          preview: { kind: 'text', text: articleText(a) },
          aiGenerated: false,
        },
        time,
      ),
    },
  };
});

// Registering takes a challenge that a person solves, except when an admin registers the user. So the
// seed registers its users as an admin of its own: an account put straight in the database, as the
// operator's first admin is, which is no longer an admin, and deleted, once the users are registered.
const seedAdminId = randomUUID();
await db
  .insertInto('users')
  .values({ id: seedAdminId, username: 'testbed-seed', username_folded: 'testbed-seed', created_at: registeredAt, updated_at: registeredAt, admin: 1 })
  .execute();
const asSeedAdmin = { authorization: `Bearer ${await issueApiKey(db, seedAdminId, registeredAt)}`, 'x-user-id': seedAdminId };

log(`registering ${userPlans.length} users`);
const users: (UserPlan & { userId: string; apiKey: string })[] = new Array(userPlans.length);
await mapLimit(
  userPlans.map((u, i) => ({ u, i })),
  16,
  async ({ u, i }) => {
    const res = await call<{ userId: string; apiKey: string }>(registeredAt, {
      method: 'POST',
      url: '/register',
      headers: asSeedAdmin,
      payload: { username: u.username },
    });
    users[i] = { ...u, userId: res.userId, apiKey: res.apiKey };
  },
);

// The only admin's account isn't deleted, so it gives up the role first, then deletes itself as any user does.
await setAdmin(db, seedAdminId, false);
const { status: seedAdminStatus } = await call<{ status: string }>(registeredAt, { method: 'DELETE', url: `/users/${seedAdminId}`, headers: asSeedAdmin });
if (seedAdminStatus !== 'deleted') throw new Error(`the seed's admin account was not deleted: ${seedAdminStatus}`);
const creds = (i: number) => ({ userId: users[i]!.userId, apiKey: users[i]!.apiKey });

// Edits go in time order with the posts: each store stamps its hashtags' last activity (what /tags sorts by)
// with its own time, so a backdated edit run after every post would make those hashtags look days old.
const writes = [
  ...posts.map((post) => ({ time: post.time, post, update: undefined })),
  ...updates.map((update) => ({ time: update.time, post: update.post, update })),
].sort((a, b) => a.time - b.time);

log(`storing ${posts.length} posts and ${updates.length} edits from ${iso(writes[0]!.time)} to ${iso(writes.at(-1)!.time)}`);
let stored = 0;
await mapLimit(writes, 8, async ({ post: p, update: u }) => {
  if (u) {
    // mapLimit starts items in order, so the post's own store has already begun.
    const contentId = await p.stored!;
    // No aiGenerated: an edit that doesn't say keeps the post's. Its title is said again, as an edit says all of the post.
    await call(u.time, { method: 'POST', url: '/store', payload: { ...creds(p.author), contentId, ...u.body, ...(TITLES && { title: p.title }), tags: u.tags } });
    return;
  }
  p.stored = call<{ contentId: string }>(p.time, {
    method: 'POST',
    url: '/store',
    payload: { ...creds(p.author), ...p.body, ...(TITLES && { title: p.title }), tags: p.tags, aiGenerated: p.aiGenerated },
  }).then((res) => res.contentId);
  p.contentId = await p.stored;
  if (++stored % 250 === 0) log(`stored ${stored}/${posts.length}`);
});

// Likes and reposts go in time order together: a repost shows the likes its post got since, so it has to
// be made between them, not after the last.
const likes = posts.flatMap((p) => p.likers.map((l) => ({ ...l, contentId: p.contentId! }))).sort((a, b) => a.time - b.time);
const reactions = [
  ...likes.map((l) => ({ time: l.time, url: '/like', payload: { ...creds(l.user), contentId: l.contentId } })),
  ...reposts.map((p) => ({ time: p.time, url: '/repost', payload: { ...creds(p.user), contentId: p.post.contentId!, tags: p.tags } })),
  ...remoteReposts.map((p) => ({ time: p.time, url: '/repost', payload: { ...creds(p.user), tags: p.tags, origin: p.origin } })),
].sort((a, b) => a.time - b.time);
log(`liking and reposting: ${likes.length} likes, ${reposts.length} reposts, and ${remoteReposts.length} reposts of posts on other servers`);
let reacted = 0;
await mapLimit(reactions, 16, async ({ time, url, payload }) => {
  await call(time, { method: 'POST', url, payload });
  if (++reacted % 2000 === 0) log(`liked or reposted ${reacted}/${reactions.length}`);
});

const span = await db
  .selectFrom('content')
    .select((eb) => [eb.fn.min('created_at').as('first'), eb.fn.max('created_at').as('last')])
  .executeTakeFirstOrThrow();
if (Number(span.first) > start - (DAYS - 7) * DAY) {
  throw new Error(`posts were not backdated: the oldest is from ${iso(Number(span.first))}`);
}

// The compactor is a program of its own, which reads the environment this process was given: one pass of it, on
// the real clock, that builds everything from the database and the meta files.
log('rebuilding the feed index');
execFileSync(compactorPath(), ['--rebuild', '--once'], { stdio: 'inherit', env: { ...process.env, LOG_LEVEL: 'warn' } });
log('rebuilt the feed index');

// That pass wrote every post out, which is what counts it: for the server (`postCount` of GET /rules), and for
// each of its hashtags (GET /tags, which lists them by it with sort=popular).
const postCount = await countedPosts();
if (postCount === 0) throw new Error('the posts were not counted: the server says it has none');
const popular = (await app.inject({ method: 'GET', url: '/tags?sort=popular&limit=5' })).json() as { tags: { tag: string; postCount: number }[] };
log(`counted ${postCount} posts; the hashtags with the most: ${popular.tags.map((t) => `#${t.tag} (${t.postCount})`).join(', ')}`);

const checks = [
  '/feed?tags=news&hours=24',
  '/feed?tags=ai,space,football&hours=72&algorithm=chronological',
  '/feed?tags=news&hours=24&aiGenerated=true',
  '/feed?tags=ai&hours=168&addRelated=true',
];
for (const url of checks) {
  const res = await app.inject({ method: 'GET', url });
  const feed = res.json() as { count: number; truncated: boolean; related?: string[] };
  log(`${url}: ${res.statusCode}, ${feed.count} records, truncated=${feed.truncated}${feed.related ? `, related=${feed.related.join(',') || 'none'}` : ''}`);
}

await mkdir(OUT, { recursive: true });
await writeFile(
  USERS_FILE,
  JSON.stringify({
    seededAt: iso(start),
    posts: posts.length,
    aiGenerated: posts.filter((p) => p.aiGenerated).length,
    updates: updates.length,
    likes: likes.length,
    reposts: reposts.length + remoteReposts.length,
    users: users.map((u) => ({
      userId: u.userId,
      apiKey: u.apiKey,
      username: u.username,
      role: u.role,
      interests: u.interests,
    })),
  }),
);
log(
  `done: ${users.length} users, ${posts.length} posts (${posts.filter((p) => p.aiGenerated).length} created with AI), ${updates.length} updates, ${likes.length} likes, ${reposts.length + remoteReposts.length} reposts`,
);

await app.close();
await close();
