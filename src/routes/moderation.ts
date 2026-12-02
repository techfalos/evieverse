import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import { authenticate, authenticateIfNamed } from '../auth/apiKey.js';
import type { AuthUser } from '../auth/apiKey.types.js';
import { removeComment, removeCommentRows } from '../comments.js';
import { loadContent } from '../content.js';
import { addOnce, ignoreConflicts, lockUser } from '../db/index.js';
import type { Database } from '../db/schema.js';
import { setForDeletion } from '../deletion.js';
import type { RouteDeps } from '../deps.types.js';
import { badRequest, conflict, forbidden, notFound } from '../http/errors.js';
import { say } from '../http/language.js';
import { decodeCursorJson, encodeCursorJson, invalidCursor, listPage, listQuery } from '../http/listCursor.js';
import { perMinute } from '../http/rateLimitStore.js';
import { Credentials, Flag, Hashtag, ListQuery } from '../http/schemas.js';
import { excerpt, excerptOf, notify } from '../inbox.js';
import { msg } from '../language.js';
import { notifyMentions } from '../mentions.js';
import { recordAction } from '../moderation/activity.js';
import { claimTag } from '../moderation/claims.js';
import { moderatedAmong, moderates, moderatesServer, moderatorRole } from '../moderation/policy.js';
import { kindColumn, queueItems } from '../moderation/queues.js';
import { approveTag, MAX_REASON_CHARS, removeTag, tagLog, tagLogItem } from '../moderation/tagDecisions.js';
import { isPattern, MAX_LIST_PATTERNS, MAX_LIST_WORDS, MAX_PHRASE_WORDS, MAX_WORD_CHARS, normalizeWord, SERVER_LIST } from '../moderation/words.js';
import { effectiveComment, insertPending, pendingComment, writePending, type PendingReader } from '../pending.js';
import { normalizeTag } from '../tags.js';
import { iso } from '../time.js';
import { rulesOfTags } from './rules.js';

/** The hashtag a path names, for the routes under /tags/:tag: its blocked words, its moderators, a claim to it, and the users muted on it. */
const TagParams = z.object({ tag: Hashtag });
/** A hashtag and a user in a path: the user who is made or unmade a moderator of the hashtag, or muted or unmuted on it. */
const TagUserParams = z.object({ tag: Hashtag, userId: z.string().uuid() });
/** The user a path names: the one who is made or unmade an admin or a server moderator, banned or unbanned, or barred from claiming hashtags or let claim them again. */
const UserParams = z.object({ userId: z.string().uuid() });
/** The post a path names in the moderation queue, for the request that accepts or rejects it. */
const ContentParams = z.object({ contentId: z.string().uuid() });
/** The content and the hashtag under it that a path names (/content/:contentId/tags/:tag), for a tag's moderator to approve or remove. */
const ContentTagParams = z.object({ contentId: z.string().uuid(), tag: Hashtag });
/** The content and the user whose repost of it a path names (/content/:contentId/reposts/:userId), for a server moderator to remove. */
const RepostParams = z.object({ contentId: z.string().uuid(), userId: z.string().uuid() });
/** The comment a path names in the moderation queue, by its post's id and its own, for the request that accepts or rejects it. */
const CommentParams = z.object({ contentId: z.string().uuid(), commentId: z.string().uuid() });
/** Why a user is banned, or barred from claiming hashtags, which only moderators read. */
const BanBody = Credentials.extend({ reason: z.string().trim().min(1).max(500).optional() });
/**
 * The entries a request adds to a list of blocked words, or removes from it: 1 to 1000 of them,
 * each a word, a phrase or a pattern as it was typed, of 1000 characters at most. What a list keeps
 * of each, and whether it can keep it, is for `normalizeWords` to say.
 */
const WordsBody = Credentials.extend({ words: z.array(z.string().max(1000)).min(1).max(1000) });
/**
 * What a request that removes a hashtag from content says: with `mute`, its publisher is muted on
 * the hashtag too. Left out: they aren't. And why (`reason`), if the moderator says: it is kept
 * with the post, where anyone who reads the post reads it.
 */
const RemoveTagBody = Credentials.extend({ mute: Flag.default(false), reason: z.string().trim().min(1).max(MAX_REASON_CHARS).optional() });
/** A page of the moderation queue: smaller than other lists', as each post's meta file, or each comment, is read for it. */
const QueueQuery = ListQuery.extend({ limit: z.coerce.number().int().min(1).max(100).default(50) });
/**
 * The most hashtags GET /tags/moderation answers about in one request. Each can come with 100
 * rules and, for a caller who moderates it, a list of blocked words, so there is an end to them:
 * a client with more hashtags than this asks again for the rest.
 */
export const MAX_MODERATION_TAGS = 100;
/**
 * The hashtags GET /tags/moderation is asked about (`tags`), as /feed takes its own: separated by
 * commas ("news,mumbai"), as repeated ?tags= params, or both. Each is read as a path's hashtag
 * is, so "#News" is "news", and one named twice is one. One at least; how many at most is for the
 * route to say, once it knows how many there are.
 */
const TagsQuery = z.object({
  tags: z
    .union([z.string(), z.array(z.string())])
    .transform((given) =>
      [given]
        .flat()
        .flatMap((t) => t.split(','))
        .map((t) => t.trim())
        .filter(Boolean),
    )
    .pipe(z.array(Hashtag).min(1))
    .transform((tags) => [...new Set(tags)]),
});

/** Rows per insert of blocked words, well within every dialect's limit on parameters. */
const INSERT_BATCH = 200;

/** 404 for a post that isn't in the moderation queue, which is all a request can accept or reject there. */
const notQueued = () => notFound(msg('moderation.not_queued'));
/** 403 for a caller who isn't an admin, where only an admin may ask. */
const adminOnly = () => forbidden(msg('moderation.admin_only'));

/**
 * Where a page of GET /tags/moderated ended, as its cursor says: the last hashtag of the page.
 * 400 for a cursor that isn't one of that list's.
 */
function decodeModeratedCursor(cursor: string): string {
  const raw = decodeCursorJson(cursor);
  if (Array.isArray(raw) && raw.length === 1 && typeof raw[0] === 'string' && normalizeTag(raw[0]) === raw[0]) return raw[0];
  throw invalidCursor();
}

/**
 * Moderation: admins make and revoke admins, appoint server moderators and tag moderators, and keep
 * the server's blocked words; server moderators and admins ban users, bar users from claiming hashtags,
 * and end any tag moderator's time on a hashtag; server moderators (and admins) accept or reject the posts and the
 * comments their trust score sent to the moderation queue, and remove a user's repost of a post; a tag's moderators (and server moderators
 * and admins, on every tag) keep its blocked words, mute users on it, and approve the content under
 * it or remove it from content. Where publishers choose their posts' hashtags, a user claims a
 * hashtag that has no moderator, and moderates it from then on, until they leave it or an admin or
 * a server moderator ends that (src/moderation/claims.ts). A hashtag's own moderators appoint its other moderators,
 * as an admin does, and remove the ones who became one after them. A hashtag's rules are its
 * moderators' to set too (routes/rules.ts).
 * Mutes and blocked words apply to what is written from then on; what a tag's moderator decides
 * about content shows in the tag's feeds at once, and the compactor applies it. A tag's moderators
 * have no say over comments.
 *
 * Whoever it is done to is told: a notice goes to the inbox (src/inbox.ts) of a user who is muted
 * or unmuted, of one who is made a hashtag's moderator or is one no more, of one who is barred from claiming hashtags or let claim them again, of one whose repost is removed, of the publisher of a post that loses a hashtag, or is accepted or rejected in the
 * moderation queue, and of the author of a comment that is accepted or rejected there. And what a
 * tag's moderator decides about a post is written down on the post, for its readers, and in the
 * hashtag's log (GET /tags/:tag/log), which says who decided to those who moderate the hashtag
 * (src/moderation/tagDecisions.ts).
 */
export function moderationRoutes(app: FastifyInstance, deps: RouteDeps) {
  const { db, config, comments, writer, now = Date.now } = deps;

  async function asAdmin(req: FastifyRequest, body: Credentials): Promise<AuthUser> {
    const user = await authenticate(db, req, body);
    if (!user.admin) throw adminOnly();
    return user;
  }

  /** For the moderation queue: a server moderator, or an admin. */
  async function asServerModerator(req: FastifyRequest, body: Credentials): Promise<AuthUser> {
    const user = await authenticate(db, req, body);
    if (!moderatesServer(user)) throw forbidden(msg('moderation.server_moderator_only'));
    return user;
  }

  /** For what a hashtag's moderators do: one of them, or a server moderator or an admin, who moderate every hashtag. */
  async function asModerator(req: FastifyRequest, tag: string, body: Credentials): Promise<AuthUser> {
    const user = await authenticate(db, req, body);
    if (!(await moderates(db, user, tag))) throw forbidden(msg('moderation.tag_moderator_only', { tag }));
    return user;
  }

  /** Since when a user is one of a hashtag's own moderators, by their row for it; undefined for one who has none. */
  const moderatorSince = async (tag: string, userId: string): Promise<number | undefined> =>
    (await db.selectFrom('tag_moderators').select('created_at').where('tag', '=', tag).where('user_id', '=', userId).executeTakeFirst())?.created_at;

  /**
   * For who appoints a hashtag's moderators: an admin, or one of the hashtag's own moderators.
   * Not a server moderator as such: they moderate every hashtag, and appoint to none.
   */
  async function asAppointer(req: FastifyRequest, tag: string, body: Credentials): Promise<AuthUser> {
    const user = await authenticate(db, req, body);
    if (!user.admin && (await moderatorSince(tag, user.id)) === undefined) throw forbidden(msg('moderation.own_moderator_only', { tag }));
    return user;
  }

  /**
   * For who ends a moderator's time on a hashtag: an admin or a server moderator, who end
   * anyone's, at any time, or one of the hashtag's own moderators, with since when they are one
   * (`since`; null for an admin or a server moderator, who needs no row for it).
   */
  async function asRemover(req: FastifyRequest, tag: string, body: Credentials): Promise<{ user: AuthUser; since: number | null }> {
    const user = await authenticate(db, req, body);
    if (moderatesServer(user)) return { user, since: null };
    const since = await moderatorSince(tag, user.id);
    if (since === undefined) throw forbidden(msg('moderation.tag_moderator_only', { tag }));
    return { user, since };
  }

  /**
   * Notes that `user` did something as a moderator of `tag`: what a request below calls once it
   * has done what it was asked, where that is more than reading. It is what keeps a hashtag's
   * moderator one (see recordAction), and nothing to an admin or a server moderator with no row
   * for the hashtag.
   */
  const acted = (req: FastifyRequest, user: AuthUser, tag: string) => recordAction(deps, user.id, tag, req.log);

  /** A user who is there: one whose account was deleted isn't, though its row may be for a while. */
  async function findUser(userId: string) {
    const user = await db.selectFrom('users').select(['id', 'username', 'admin', 'moderator']).where('id', '=', userId).where('deleted_at', 'is', null).executeTakeFirst();
    if (!user) throw notFound(msg('user.not_found'));
    return user;
  }

  // Admins.

  /** The server's admins. Admins only. */
  app.get('/admins', async (req) => {
    await asAdmin(req, Credentials.parse(req.body ?? {}));
    return {
      admins: (await db.selectFrom('users').select(['id', 'username']).where('admin', '=', 1).orderBy('username').execute()).map((a) => ({ userId: a.id, username: a.username })),
    };
  });

  /** Makes a user an admin. Admins only. */
  app.put('/admins/:userId', async (req, reply) => {
    const { userId } = UserParams.parse(req.params);
    await asAdmin(req, Credentials.parse(req.body ?? {}));
    const { username } = await findUser(userId);
    const already = Number((await db.updateTable('users').set({ admin: 1 }).where('id', '=', userId).where('admin', '=', 0).executeTakeFirst()).numUpdatedRows) === 0;
    return reply.status(already ? 200 : 201).send({ userId, username, alreadyAdmin: already });
  });

  /**
   * Revokes a user's admin role. Admins only, and never the last one: the admin left in place is the
   * caller, or for an admin stepping down, any other admin there is.
   */
  app.delete('/admins/:userId', async (req) => {
    const { userId } = UserParams.parse(req.params);
    const caller = await asAdmin(req, Credentials.parse(req.body ?? {}));
    // Looks again, up to 3 times, for an admin to leave in place, when the one it chose stopped being one meanwhile.
    for (let attempt = 0; attempt < 3; attempt++) {
      const other =
        userId === caller.id
          ? await db.selectFrom('users').select('id').where('admin', '=', 1).where('id', '<>', userId).limit(1).executeTakeFirst()
          : caller;
      if (!other) throw conflict(msg('moderation.only_admin'));
      // Revokes `userId`'s admin role, leaving `other` an admin: true if it did, false if `userId`
      // wasn't an admin, null if `other` isn't one any more. The updates that change nothing come
      // first, so both rows are locked (in the order of their ids, so two revocations can't deadlock):
      // every revocation holds the row of an admin it leaves in place, and so the server always has one.
      const wasAdmin = await db.transaction().execute(async (trx) => {
        const ids = [userId, other.id].sort();
        for (const id of ids) await trx.updateTable('users').set((eb) => ({ admin: eb.ref('admin') })).where('id', '=', id).execute();
        const rows = await trx.selectFrom('users').select(['id', 'admin']).where('id', 'in', ids).execute();
        const isAdmin = (id: string) => rows.some((r) => r.id === id && r.admin === 1);
        if (!isAdmin(other.id)) return null;
        if (!isAdmin(userId)) return false;
        await trx.updateTable('users').set({ admin: 0 }).where('id', '=', userId).execute();
        return true;
      });
      if (wasAdmin !== null) return { userId, wasAdmin };
      // The caller was revoked while this request was under way.
      if (other.id === caller.id) throw adminOnly();
    }
    throw conflict(msg('moderation.admins_changed'));
  });

  // Server moderators: who works through the moderation queue, and moderates every hashtag, without being an admin.

  /** The server's moderators. Admins only. */
  app.get('/moderators', async (req) => {
    await asAdmin(req, Credentials.parse(req.body ?? {}));
    return {
      moderators: (await db.selectFrom('users').select(['id', 'username']).where('moderator', '=', 1).orderBy('username').execute()).map((m) => ({
        userId: m.id,
        username: m.username,
      })),
    };
  });

  /** Makes a user a server moderator. Admins only. */
  app.put('/moderators/:userId', async (req, reply) => {
    const { userId } = UserParams.parse(req.params);
    await asAdmin(req, Credentials.parse(req.body ?? {}));
    const { username } = await findUser(userId);
    const already =
      Number((await db.updateTable('users').set({ moderator: 1 }).where('id', '=', userId).where('moderator', '=', 0).executeTakeFirst()).numUpdatedRows) === 0;
    return reply.status(already ? 200 : 201).send({ userId, username, alreadyModerator: already });
  });

  /** Ends a user's time as a server moderator. Admins only. What the user decided in the queue stays decided. */
  app.delete('/moderators/:userId', async (req) => {
    const { userId } = UserParams.parse(req.params);
    await asAdmin(req, Credentials.parse(req.body ?? {}));
    return {
      userId,
      wasModerator: Number((await db.updateTable('users').set({ moderator: 0 }).where('id', '=', userId).where('moderator', '=', 1).executeTakeFirst()).numUpdatedRows) > 0,
    };
  });

  // Bans: who can't post, comment, like or send messages.

  /**
   * Users who are banned, most recently banned first, a page at a time, with who banned each and why.
   * Server moderators and admins.
   */
  app.get('/banned', async (req) => {
    const page = listQuery(req.query);
    await asServerModerator(req, Credentials.parse(req.body ?? {}));
    const { rows, nextCursor } = await listPage(
      db
        .selectFrom('users')
        .leftJoin('users as bans', 'bans.id', 'users.banned_by')
        .select((eb) => [
          'users.id',
          'users.username',
          eb.ref('users.banned_at').$castTo<number>().as('created_at'),
          'users.ban_reason',
          'bans.id as by_id',
          'bans.username as by_username',
        ])
        .where('users.banned_at', 'is not', null)
        .where('users.deleted_at', 'is', null),
      { createdAt: 'users.banned_at', userId: 'users.id' },
      page,
    );
    return {
      banned: rows.map((r) => ({
        userId: r.id,
        username: r.username,
        bannedAt: iso(r.created_at),
        reason: r.ban_reason,
        bannedBy: r.by_id !== null && r.by_username !== null ? { userId: r.by_id, username: r.by_username } : null,
      })),
      nextCursor,
    };
  });

  /**
   * Bans a user: they keep their account and can read, but are refused whatever writes a post, a
   * comment, a like or a message (see refuseBanned). `reason` is kept for moderators. Server moderators and
   * admins, and never of an admin or a server moderator, whose role has to end first, or of
   * oneself. The user is told, once: `201`, or `200` with `alreadyBanned` and the first ban's time
   * and reason for one who already was.
   */
  app.put('/banned/:userId', async (req, reply) => {
    const { userId } = UserParams.parse(req.params);
    const body = BanBody.parse(req.body ?? {});
    const moderator = await asServerModerator(req, body);
    if (userId === moderator.id) throw badRequest(msg('moderation.ban_yourself'));
    const { username, admin, moderator: staff } = await findUser(userId);
    if (admin === 1 || staff === 1) throw forbidden(msg('moderation.ban_staff'));
    const at = now();
    // Only a user who isn't banned and holds no role, so a ban never overwrites the first, nor lands on someone made staff meanwhile.
    if (
      Number(
        (
          await db
            .updateTable('users')
            .set({ banned_at: at, banned_by: moderator.id, ban_reason: body.reason ?? null })
            .where('id', '=', userId)
            .where('banned_at', 'is', null)
            .where('admin', '=', 0)
            .where('moderator', '=', 0)
            .where('deleted_at', 'is', null)
            .executeTakeFirst()
        ).numUpdatedRows,
      ) === 0
    ) {
      const current = await db.selectFrom('users').select(['banned_at', 'ban_reason']).where('id', '=', userId).where('deleted_at', 'is', null).executeTakeFirst();
      if (!current) throw notFound(msg('user.not_found'));
      if (current.banned_at === null) throw forbidden(msg('moderation.ban_staff'));
      return { userId, username, bannedAt: iso(current.banned_at), reason: current.ban_reason, alreadyBanned: true };
    }
    req.log.info({ userId, moderator: moderator.id }, 'banned a user');
    await notify(deps, { userId, kind: 'user_banned', by: moderator.id }, req.log);
    return reply.status(201).send({ userId, username, bannedAt: iso(at), reason: body.reason ?? null, alreadyBanned: false });
  });

  /** Ends a ban, which the user is told of. Server moderators and admins. */
  app.delete('/banned/:userId', async (req) => {
    const { userId } = UserParams.parse(req.params);
    const moderator = await asServerModerator(req, Credentials.parse(req.body ?? {}));
    const wasBanned =
      Number(
        (
          await db
            .updateTable('users')
            .set({ banned_at: null, banned_by: null, ban_reason: null })
            .where('id', '=', userId)
            .where('banned_at', 'is not', null)
            .where('deleted_at', 'is', null)
            .executeTakeFirst()
        ).numUpdatedRows,
      ) > 0;
    if (wasBanned) {
      req.log.info({ userId, moderator: moderator.id }, 'ended a ban');
      await notify(deps, { userId, kind: 'user_unbanned', by: moderator.id }, req.log);
    }
    return { userId, wasBanned };
  });

  // Claim bars: who can't claim a hashtag, whatever else they can do (src/moderation/claims.ts).

  /**
   * Users who are barred from claiming hashtags, most recently barred first, a page at a time, with
   * who barred each and why. Server moderators and admins.
   */
  app.get('/claim-barred', async (req) => {
    const page = listQuery(req.query);
    await asServerModerator(req, Credentials.parse(req.body ?? {}));
    const { rows, nextCursor } = await listPage(
      db
        .selectFrom('users')
        .leftJoin('users as bars', 'bars.id', 'users.claims_barred_by')
        .select((eb) => [
          'users.id',
          'users.username',
          eb.ref('users.claims_barred_at').$castTo<number>().as('created_at'),
          'users.claims_bar_reason',
          'bars.id as by_id',
          'bars.username as by_username',
        ])
        .where('users.claims_barred_at', 'is not', null)
        .where('users.deleted_at', 'is', null),
      { createdAt: 'users.claims_barred_at', userId: 'users.id' },
      page,
    );
    return {
      barred: rows.map((r) => ({
        userId: r.id,
        username: r.username,
        barredAt: iso(r.created_at),
        reason: r.claims_bar_reason,
        barredBy: r.by_id !== null && r.by_username !== null ? { userId: r.by_id, username: r.by_username } : null,
      })),
      nextCursor,
    };
  });

  /**
   * Bars a user from claiming hashtags: their claims are refused from then on (see claimTag), and
   * nothing else is. The hashtags they moderate stay theirs, which DELETE
   * /tags/:tag/moderators/:userId ends one at a time, and they can still be appointed to one.
   * `reason` is kept for moderators. Server moderators and admins. The user is told, once: `201`,
   * or `200` with `alreadyBarred` and the first bar's time and reason for one who already was.
   */
  app.put('/claim-barred/:userId', async (req, reply) => {
    const { userId } = UserParams.parse(req.params);
    const body = BanBody.parse(req.body ?? {});
    const moderator = await asServerModerator(req, body);
    const at = now();
    // Under the lock of the user's row, so a bar never overwrites the first.
    const bar = await db.transaction().execute(async (trx) => {
      await lockUser(trx, config.db.dialect, userId);
      const user = await trx.selectFrom('users').select(['username', 'claims_barred_at', 'claims_bar_reason']).where('id', '=', userId).where('deleted_at', 'is', null).executeTakeFirst();
      if (!user) throw notFound(msg('user.not_found'));
      if (user.claims_barred_at !== null) return { username: user.username, at: user.claims_barred_at, reason: user.claims_bar_reason, already: true };
      const reason = body.reason ?? null;
      await trx.updateTable('users').set({ claims_barred_at: at, claims_barred_by: moderator.id, claims_bar_reason: reason }).where('id', '=', userId).execute();
      return { username: user.username, at, reason, already: false };
    });
    if (!bar.already) {
      req.log.info({ userId, moderator: moderator.id }, 'barred a user from claiming hashtags');
      await notify(deps, { userId, kind: 'claims_barred', by: moderator.id }, req.log);
    }
    return reply.status(bar.already ? 200 : 201).send({ userId, username: bar.username, barredAt: iso(bar.at), reason: bar.reason, alreadyBarred: bar.already });
  });

  /** Lets a user claim hashtags again, which the user is told of. Server moderators and admins. */
  app.delete('/claim-barred/:userId', async (req) => {
    const { userId } = UserParams.parse(req.params);
    const moderator = await asServerModerator(req, Credentials.parse(req.body ?? {}));
    const wasBarred =
      Number(
        (
          await db
            .updateTable('users')
            .set({ claims_barred_at: null, claims_barred_by: null, claims_bar_reason: null })
            .where('id', '=', userId)
            .where('claims_barred_at', 'is not', null)
            .where('deleted_at', 'is', null)
            .executeTakeFirst()
        ).numUpdatedRows,
      ) > 0;
    if (wasBarred) {
      req.log.info({ userId, moderator: moderator.id }, 'let a user claim hashtags again');
      await notify(deps, { userId, kind: 'claims_unbarred', by: moderator.id }, req.log);
    }
    return { userId, wasBarred };
  });

  // Blocked words: the server's list, and each hashtag's.

  function normalizeWords(inputs: string[]): string[] {
    const words = new Set<string>();
    for (const input of inputs) {
      const word = normalizeWord(input);
      if (!word) {
        throw badRequest(
          msg(isPattern(input) ? 'moderation.pattern_unblockable' : 'moderation.word_unblockable', {
            word: input.slice(0, 100),
            maxWords: MAX_PHRASE_WORDS,
            maxChars: MAX_WORD_CHARS,
          }),
        );
      }
      words.add(word);
    }
    return [...words];
  }

  const listWords = async (list: string) =>
    (await db.selectFrom('blocked_words').select('word').where('tag', '=', list).execute()).map((r) => r.word).sort();

  async function addWords(list: string, inputs: string[]): Promise<string[]> {
    const have = new Set(await listWords(list));
    const words = normalizeWords(inputs).filter((w) => !have.has(w));
    if (have.size + words.length > MAX_LIST_WORDS) throw conflict(msg('moderation.list_full', { max: MAX_LIST_WORDS }));
    // Fewer patterns than words: each is run over every post the list applies to.
    if (words.some(isPattern) && [...have, ...words].filter(isPattern).length > MAX_LIST_PATTERNS) {
      throw conflict(msg('moderation.patterns_full', { max: MAX_LIST_PATTERNS }));
    }
    const ts = now();
    for (let i = 0; i < words.length; i += INSERT_BATCH) {
      // Another request may have added some of them meanwhile.
      await ignoreConflicts(
        db.insertInto('blocked_words').values(words.slice(i, i + INSERT_BATCH).map((word) => ({ tag: list, word, created_at: ts }))),
        config.db.dialect,
      ).execute();
    }
    return listWords(list);
  }

  async function removeWords(list: string, inputs: string[]): Promise<string[]> {
    await db.deleteFrom('blocked_words').where('tag', '=', list).where('word', 'in', normalizeWords(inputs)).execute();
    return listWords(list);
  }

  /**
   * The server's blocked words, which admins keep: a post containing one isn't published. And each
   * hashtag's, which its moderators, server moderators and admins keep: a post containing one doesn't get the hashtag.
   * An entry is a word, a phrase, or a pattern written between slashes (src/moderation/words.ts).
   */
  const wordLists = [
    {
      url: '/moderation/blocked-words',
      open: (req: FastifyRequest) => ({ list: SERVER_LIST, named: {}, allow: (body: Credentials) => asAdmin(req, body) }),
    },
    {
      url: '/tags/:tag/blocked-words',
      open: (req: FastifyRequest) => {
        const { tag } = TagParams.parse(req.params);
        return { list: tag, named: { tag }, allow: (body: Credentials) => asModerator(req, tag, body) };
      },
    },
  ];

  /** One route per list, answering with the list's words as `change` leaves them. */
  function wordsRoutes<B extends Credentials>(method: 'GET' | 'POST' | 'DELETE', Body: z.ZodType<B>, change: (list: string, body: B) => Promise<string[]>) {
    for (const { url, open } of wordLists) {
      app.route({
        method,
        url,
        handler: async (req) => {
          const { list, named, allow } = open(req);
          const body = Body.parse(req.body ?? {});
          const user = await allow(body);
          const words = await change(list, body);
          // Keeping a hashtag's list is moderating the hashtag; reading it isn't.
          if (method !== 'GET' && list !== SERVER_LIST) await acted(req, user, list);
          return { ...named, words };
        },
      });
    }
  }

  wordsRoutes('GET', Credentials, (list) => listWords(list));
  wordsRoutes('POST', WordsBody, (list, body) => addWords(list, body.words));
  wordsRoutes('DELETE', WordsBody, (list, body) => removeWords(list, body.words));

  // Tag moderators.

  /** Who moderates a hashtag, in the order they became one. Public, like posts. */
  app.get('/tags/:tag/moderators', async (req) => {
    const { tag } = TagParams.parse(req.params);
    const moderators = await db
      .selectFrom('tag_moderators')
      .innerJoin('users', 'users.id', 'tag_moderators.user_id')
      .select(['users.id', 'users.username', 'tag_moderators.created_at'])
      .where('tag_moderators.tag', '=', tag)
      .orderBy('tag_moderators.created_at')
      .orderBy('tag_moderators.user_id')
      .execute();
    return { tag, moderators: moderators.map((r) => ({ userId: r.id, username: r.username, since: iso(r.created_at) })) };
  });

  /**
   * The hashtags that have a moderator, a page at a time, in the order of their names: `tags`,
   * each with who moderates it, as GET /tags/:tag/moderators gives them, and `nextCursor`, which
   * asks for the page after this one, or null if there is none. Public, like that route: it needs
   * no key, and reads none. `limit` is the most hashtags of one page (100 unless the request
   * says, 1000 at most).
   *
   * A hashtag is here for as long as it has a row of `tag_moderators`: one a user was appointed
   * to or claimed, whether or not any post uses it, which GET /tags doesn't list until one does.
   * Admins and server moderators moderate every hashtag without a row, so they make no hashtag
   * one of these, and are named under one only if they were appointed to it as well.
   *
   * A page is two queries, however many hashtags it has: the names of the page's hashtags, and
   * the moderators of the hashtags from its first to its last. The answer is made of the second,
   * so a hashtag whose last moderator left between the two isn't listed with none.
   *
   * One address gets `tagging.moderationRateLimitPerMinute` requests a minute, counted apart from
   * those to GET /tags/moderation, and is refused past that (429) before anything is read for it
   * (see app.ts): it needs no key, and a page of it reads the database.
   */
  app.get('/tags/moderated', { config: perMinute(config.tagging.moderationRateLimitPerMinute) }, async (req) => {
    const q = ListQuery.parse(req.query);
    const after = q.cursor === undefined ? undefined : decodeModeratedCursor(q.cursor);
    let names = db
      .selectFrom('tag_moderators')
      .select('tag')
      .distinct()
      .orderBy('tag')
      .limit(q.limit + 1);
    if (after !== undefined) names = names.where('tag', '>', after);
    const found = (await names.execute()).map((r) => r.tag);
    const first = found[0];
    const last = found[Math.min(found.length, q.limit) - 1];
    if (first === undefined || last === undefined) return { tags: [], nextCursor: null };
    const rows = await db
      .selectFrom('tag_moderators')
      .innerJoin('users', 'users.id', 'tag_moderators.user_id')
      .select(['tag_moderators.tag', 'users.id', 'users.username', 'tag_moderators.created_at'])
      .where('tag_moderators.tag', '>=', first)
      .where('tag_moderators.tag', '<=', last)
      .orderBy('tag_moderators.tag')
      .orderBy('tag_moderators.created_at')
      .orderBy('tag_moderators.user_id')
      .execute();
    const tags: { tag: string; moderators: { userId: string; username: string; since: string }[] }[] = [];
    for (const r of rows) {
      let of = tags.at(-1);
      if (of?.tag !== r.tag) tags.push((of = { tag: r.tag, moderators: [] }));
      of.moderators.push({ userId: r.id, username: r.username, since: iso(r.created_at) });
    }
    return { tags, nextCursor: found.length > q.limit ? encodeCursorJson([last]) : null };
  });

  /**
   * What the server keeps of how each of several hashtags is moderated, in one request: who
   * moderates it (as GET /tags/:tag/moderators gives them), its rules (as GET /tags/:tag/rules),
   * and its blocked words (as GET /tags/:tag/blocked-words). `?tags=news,cars` names the
   * hashtags (see TagsQuery), MAX_MODERATION_TAGS of them at most, and `tags` answers one entry
   * for each, in the order they were named: a hashtag nobody moderates, with no rules, has an
   * entry like any other, with nothing in it.
   *
   * Moderators and rules are for anyone: the request needs no key. Blocked words are for whoever
   * moderates the hashtag, as on its own route, so `blockedWords` is the list for the hashtags
   * the caller moderates (all of them, for a server moderator or an admin) and null for the
   * others, and for a request without credentials. `401` for credentials that aren't a user's.
   *
   * Each of the three is one query for all the hashtags, however many there are, and which of
   * them a caller moderates is one more for a caller who is neither a server moderator nor an
   * admin: nothing is read hashtag by hashtag. It reads only, and asking is not moderating (see
   * recordAction).
   *
   * One address gets `tagging.moderationRateLimitPerMinute` requests a minute, whichever hashtags
   * they ask about and with a key or without, and is refused past that (429) before anything is
   * read for it (see app.ts): it needs no key, and one request reads the database for up to
   * MAX_MODERATION_TAGS hashtags.
   */
  app.get('/tags/moderation', { config: perMinute(config.tagging.moderationRateLimitPerMinute) }, async (req) => {
    const { tags } = TagsQuery.parse(req.query);
    if (tags.length > MAX_MODERATION_TAGS) throw badRequest(msg('tags.too_many', { max: MAX_MODERATION_TAGS, got: tags.length }));
    const user = await authenticateIfNamed(db, req, Credentials.parse(req.body ?? {}));
    const theirs = [...(await moderatedAmong(db, user, tags))];
    const [moderatorRows, rules, wordRows] = await Promise.all([
      db
        .selectFrom('tag_moderators')
        .innerJoin('users', 'users.id', 'tag_moderators.user_id')
        .select(['tag_moderators.tag', 'users.id', 'users.username', 'tag_moderators.created_at'])
        .where('tag_moderators.tag', 'in', tags)
        .orderBy('tag_moderators.created_at')
        .orderBy('tag_moderators.user_id')
        .execute(),
      rulesOfTags(db, tags),
      theirs.length ? db.selectFrom('blocked_words').select(['tag', 'word']).where('tag', 'in', theirs).execute() : [],
    ]);
    const moderators = new Map(tags.map((tag) => [tag, [] as { userId: string; username: string; since: string }[]]));
    for (const r of moderatorRows) moderators.get(r.tag)?.push({ userId: r.id, username: r.username, since: iso(r.created_at) });
    const words = new Map(theirs.map((tag) => [tag, [] as string[]]));
    for (const r of wordRows) words.get(r.tag)?.push(r.word);
    return {
      tags: tags.map((tag) => ({ tag, moderators: moderators.get(tag) ?? [], rules: rules.get(tag) ?? [], blockedWords: words.get(tag)?.sort() ?? null })),
    };
  });

  /**
   * Makes a user a moderator of a hashtag. An admin's to do, and the hashtag's own moderators'.
   * The user is told (`tag_moderator_added`), unless they were one already.
   */
  app.put('/tags/:tag/moderators/:userId', async (req, reply) => {
    const { tag, userId } = TagUserParams.parse(req.params);
    const user = await asAppointer(req, tag, Credentials.parse(req.body ?? {}));
    await findUser(userId);
    const { at, already } = await addOnce(
      now,
      () => db.selectFrom('tag_moderators').select('created_at').where('tag', '=', tag).where('user_id', '=', userId).executeTakeFirst(),
      // The time they have to do something as its moderator starts with it (src/moderation/activity.ts).
      (createdAt) => db.insertInto('tag_moderators').values({ tag, user_id: userId, created_at: createdAt, acted_at: createdAt }).execute(),
    );
    await acted(req, user, tag);
    if (!already) await notify(deps, { userId, kind: 'tag_moderator_added', tag, by: user.id }, req.log);
    return reply.status(already ? 200 : 201).send({ tag, userId, since: iso(at), alreadyModerator: already });
  });

  /**
   * Ends a user's time as a moderator of a hashtag. An admin or a server moderator ends anyone's,
   * at any time, however they came to moderate it: appointed, or by a claim. One of the hashtag's
   * own moderators ends that of those who became one after them, and their own: so whoever a
   * moderator brought in can't turn them out, and the one who was there first stays until they
   * leave or an admin or a server moderator says so. `403` for one who was there before the
   * caller, or since the same moment. Whoever is a moderator no more is told
   * (`tag_moderator_removed`), unless they left themselves.
   */
  app.delete('/tags/:tag/moderators/:userId', async (req) => {
    const { tag, userId } = TagUserParams.parse(req.params);
    const { user, since } = await asRemover(req, tag, Credentials.parse(req.body ?? {}));
    if (since !== null && userId !== user.id) {
      const other = await moderatorSince(tag, userId);
      if (other !== undefined && other <= since) throw forbidden(msg('moderation.joined_before', { tag }));
    }
    const wasModerator = Number((await db.deleteFrom('tag_moderators').where('tag', '=', tag).where('user_id', '=', userId).executeTakeFirst()).numDeletedRows) > 0;
    // One who left has no row left to note it on.
    await acted(req, user, tag);
    if (wasModerator) await notify(deps, { userId, kind: 'tag_moderator_removed', tag, by: user.id }, req.log);
    return { tag, userId, wasModerator };
  });

  // Claims: where publishers choose their posts' hashtags, how a hashtag that has no moderator gets its first (src/moderation/claims.ts).

  /**
   * Claims a hashtag for the caller, who moderates it from then on (see claimTag): nothing waits,
   * and the admins and server moderators are told of it, any of whom can end it (DELETE
   * /tags/:tag/moderators/:userId, above). `201`, or `200` with `alreadyModerator` for a hashtag
   * the caller moderates already.
   */
  app.post('/tags/:tag/claim', async (req, reply) => {
    const { tag } = TagParams.parse(req.params);
    const user = await authenticate(db, req, Credentials.parse(req.body ?? {}));
    const { since, already } = await claimTag(deps, user, tag, req.log);
    return reply.status(already ? 200 : 201).send({ tag, userId: user.id, username: user.username, since: iso(since), alreadyModerator: already });
  });

  // Mutes.

  const mute = (tag: string, userId: string) =>
    addOnce(
      now,
      () => db.selectFrom('tag_mutes').select('created_at').where('user_id', '=', userId).where('tag', '=', tag).executeTakeFirst(),
      (createdAt) => db.insertInto('tag_mutes').values({ user_id: userId, tag, created_at: createdAt }).execute(),
    );

  /** Users muted on a hashtag, most recently muted first, a page at a time. Its moderators, server moderators and admins. */
  app.get('/tags/:tag/muted', async (req) => {
    const { tag } = TagParams.parse(req.params);
    const page = listQuery(req.query);
    await asModerator(req, tag, Credentials.parse(req.body ?? {}));
    const { rows, nextCursor } = await listPage(
      db
        .selectFrom('tag_mutes')
        .innerJoin('users', 'users.id', 'tag_mutes.user_id')
        .select(['users.id', 'users.username', 'tag_mutes.created_at'])
        .where('tag_mutes.tag', '=', tag),
      { createdAt: 'tag_mutes.created_at', userId: 'tag_mutes.user_id' },
      page,
    );
    return { tag, muted: rows.map((r) => ({ userId: r.id, username: r.username, mutedAt: iso(r.created_at) })), nextCursor };
  });

  /** Mutes a user on a hashtag: their new posts and updates don't get it. Its moderators, server moderators and admins. The user is told, once. */
  app.put('/tags/:tag/muted/:userId', async (req, reply) => {
    const { tag, userId } = TagUserParams.parse(req.params);
    const moderator = await asModerator(req, tag, Credentials.parse(req.body ?? {}));
    await findUser(userId);
    const { at, already } = await mute(tag, userId);
    await acted(req, moderator, tag);
    if (!already) await notify(deps, { userId, kind: 'tag_muted', tag, by: moderator.id }, req.log);
    return reply.status(already ? 200 : 201).send({ tag, userId, mutedAt: iso(at), alreadyMuted: already });
  });

  /** Ends a mute, which the user is told of too. */
  app.delete('/tags/:tag/muted/:userId', async (req) => {
    const { tag, userId } = TagUserParams.parse(req.params);
    const moderator = await asModerator(req, tag, Credentials.parse(req.body ?? {}));
    const wasMuted = Number((await db.deleteFrom('tag_mutes').where('user_id', '=', userId).where('tag', '=', tag).executeTakeFirst()).numDeletedRows) > 0;
    await acted(req, moderator, tag);
    if (wasMuted) await notify(deps, { userId, kind: 'tag_unmuted', tag, by: moderator.id }, req.log);
    return { tag, userId, wasMuted };
  });

  // A hashtag's moderators decide on the posts under it with these two routes: approve, or remove the hashtag.

  // Each is written down on the post, which GET /content/:contentId gives with it (`moderation`): what was done, as what, and for a removal why.
  // The hashtag's log is the same rows, of all its posts.

  /** Approves content under a hashtag (see approveTag), which flags it as moderated under the hashtag. Its moderators, server moderators and admins. */
  app.put('/content/:contentId/tags/:tag', async (req, reply) => {
    const { contentId, tag } = ContentTagParams.parse(req.params);
    const moderator = await asModerator(req, tag, Credentials.parse(req.body ?? {}));
    const { alreadyApproved } = await approveTag(deps, contentId, tag, { id: moderator.id, role: moderatorRole(moderator) });
    await acted(req, moderator, tag);
    return reply.status(alreadyApproved ? 200 : 201).send({ contentId, tag, moderated: true, alreadyApproved });
  });

  /**
   * Removes a hashtag from content (see removeTag), and with `mute`, mutes its publisher on it too.
   * Its moderators, server moderators and admins. The publisher is told of the removal, which may have left the post
   * with no hashtag and so in no hashtag's feed, and of a mute it brought them. With `reason`, the
   * post says why to whoever reads it.
   */
  app.delete('/content/:contentId/tags/:tag', async (req) => {
    const { contentId, tag } = ContentTagParams.parse(req.params);
    const body = RemoveTagBody.parse(req.body ?? {});
    const moderator = await asModerator(req, tag, body);
    const { userId, tags } = await removeTag(deps, contentId, tag, { id: moderator.id, role: moderatorRole(moderator) }, body.reason);
    const muted = body.mute ? await mute(tag, userId) : null;
    await acted(req, moderator, tag);
    await notify(deps, { userId, kind: tags.length ? 'tag_removed' : 'last_tag_removed', contentId, tag, by: moderator.id }, req.log);
    if (muted && !muted.already) await notify(deps, { userId, kind: 'tag_muted', tag, by: moderator.id }, req.log);
    return { contentId, tag, tags, muted: body.mute };
  });

  /**
   * A hashtag's log: what moderators did to the posts under it, newest first, a page at a time
   * (see tagLog). Each entry is one decision, as the post's own record gives it (GET
   * /content/:contentId, `moderation`), with the post it is about and who published it. Public,
   * like the posts' own records: it needs no key.
   *
   * Who made each decision (`moderator`) is given to a caller who moderates the hashtag: one of
   * its moderators, a server moderator or an admin. Anyone else gets as what they made it (`by`),
   * and nothing more. `401` for credentials that aren't a user's.
   *
   * The entries of a post that waits in the moderation queue, or whose original is gone from its
   * own server, are given to server moderators and admins only, who are who reads such a post.
   *
   * One address gets `tagging.logRateLimitPerMinute` requests a minute, whichever hashtags' logs
   * they are for, and is refused past that (429) before anything is read for it (see app.ts): it
   * needs no key, and a page of it reads the database.
   */
  app.get('/tags/:tag/log', { config: perMinute(config.tagging.logRateLimitPerMinute) }, async (req) => {
    const { tag } = TagParams.parse(req.params);
    const page = listQuery(req.query);
    const user = await authenticateIfNamed(db, req, Credentials.parse(req.body ?? {}));
    const named = user !== null && (await moderates(db, user, tag));
    const { entries, nextCursor } = await tagLog(db, tag, page, { held: user !== null && moderatesServer(user) });
    return { tag, log: entries.map((entry) => tagLogItem(entry, (text) => say(req, text), named)), nextCursor };
  });

  // A repost is a server moderator's to take down, on its own: the post it is of stays.

  /**
   * Removes one user's repost of a post from this server (see contentWriter's unrepost). Server
   * moderators and admins. What the repost added goes: the post's place in the reposter's own
   * index, where those who follow them saw it as new, and the hashtags the repost gave it, with
   * its places under them. The post stays, with its likes and comments, where its publisher and
   * its other reposts put it: `status: "removed"`, with the hashtags that go (`tags`) and when
   * the repost was made. Feeds stop showing it once the compactor has run.
   *
   * The server's entry for a post on another server is the repost of the user who first
   * reposted it: it is theirs, and there is nothing of it but the repost. Removing that one
   * sets the entry for deletion, as deleting it does (202, `status: "pending_deletion"`), and
   * the reposts others made of the entry go with it. The original, on its own server, is as it
   * was: this server only stops showing it. A later repost of such an entry is removed on its
   * own, like a repost of a post written here.
   *
   * Nothing is blocked by it: the original, or the post, can be reposted again, by that user
   * too. A user who shouldn't is banned (PUT /banned/:userId), and reposts nothing; one whose
   * hashtags were the trouble is muted on them (PUT /tags/:tag/muted/:userId), and gives them to
   * nothing.
   *
   * The reposter is told. 404 for content that isn't there or is set for deletion, and where
   * the user has no repost of it.
   */
  app.delete('/content/:contentId/reposts/:userId', async (req, reply) => {
    const { contentId, userId } = RepostParams.parse(req.params);
    const moderator = await asServerModerator(req, Credentials.parse(req.body ?? {}));
    const row = await loadContent(db, contentId);
    if (row.origin_hash !== null && row.user_id === userId) {
      const requestedAt = await setForDeletion(deps, row);
      req.log.info({ contentId, userId, moderator: moderator.id }, 'removed a repost of a post on another server: its entry is set for deletion');
      await notify(deps, { userId, kind: 'repost_removed', contentId, by: moderator.id }, req.log);
      return reply.status(202).send({ contentId, userId, status: 'pending_deletion', requestedAt: iso(requestedAt) });
    }
    const removed = await writer.unrepost({ contentId, userId });
    if (!removed) throw notFound(msg('repost.not_reposted'));
    req.log.info({ contentId, userId, moderator: moderator.id }, 'removed a repost');
    await notify(deps, { userId, kind: 'repost_removed', contentId, by: moderator.id }, req.log);
    return { contentId, userId, status: 'removed', tags: removed.tags, repostedAt: iso(removed.at) };
  });

  // The moderation queue: the posts, under any hashtag, and the comments, whose trust score neither had them refused nor published.

  /**
   * What waits in the moderation queue, posts and comments in one list, longest waiting first, a
   * page at a time. `kind` says which each is: a post is a feed record with its whole text or
   * caption, a comment is as GET /content/:contentId/comments gives it. Each has the trust score
   * that sent it there and since when it waits. Server moderators and admins.
   */
  app.get('/moderation/queue', async (req) => {
    const page = listQuery(req.query, QueueQuery);
    await asServerModerator(req, Credentials.parse(req.body ?? {}));
    const { rows, nextCursor } = await listPage(
      db
        .selectFrom(
          db
            .selectFrom('moderation_queue')
            .innerJoin('content', 'content.id', 'moderation_queue.content_id')
            .select([kindColumn('post'), 'moderation_queue.content_id as id', 'moderation_queue.content_id', 'moderation_queue.trust_score', 'moderation_queue.created_at'])
            // Content set for deletion (rejected, or deleted by its publisher) is gone, though its row is still there.
            .where('content.delete_requested_at', 'is', null)
            .unionAll(
              db
                .selectFrom('comment_queue')
                .innerJoin('content', 'content.id', 'comment_queue.content_id')
                .select([kindColumn('comment'), 'comment_queue.comment_id as id', 'comment_queue.content_id', 'comment_queue.trust_score', 'comment_queue.created_at'])
                // And so are the comments on it.
                .where('content.delete_requested_at', 'is', null),
            )
            .as('queue'),
        )
        .selectAll('queue'),
      { createdAt: 'queue.created_at', userId: 'queue.id' },
      page,
      'oldest',
    );
    const items = await queueItems(deps, rows, { held: true });
    return {
      queue: rows.flatMap((r, i) => {
        const item = items[i];
        return item ? [{ ...item, trustScore: r.trust_score, queuedAt: iso(r.created_at) }] : [];
      }),
      nextCursor,
    };
  });

  /**
   * Accepts a post from the moderation queue: it is published under its hashtags (see
   * ContentWriter.publish). Server moderators and admins. Its publisher is told, and so are the
   * users it mentions, who weren't while it waited (see notifyMentions).
   */
  app.post('/moderation/queue/:contentId/accept', async (req) => {
    const { contentId } = ContentParams.parse(req.params);
    const moderator = await asServerModerator(req, Credentials.parse(req.body ?? {}));
    const row = await loadContent(db, contentId);
    const meta = row.queued ? await writer.publish(row) : null;
    if (!meta) throw notQueued();
    req.log.info({ contentId, moderator: moderator.id }, 'accepted from the moderation queue');
    await notify(deps, { userId: row.user_id, kind: 'post_accepted', contentId, by: moderator.id }, req.log);
    await notifyMentions(deps, { by: row.user_id, contentId, mentions: meta.mentions, excerpt: excerptOf(meta) }, req.log);
    return { contentId, status: 'published', tags: meta.tags };
  });

  /**
   * Rejects a post in the moderation queue: it is set for deletion (see setForDeletion). Server
   * moderators and admins. Only what waits in the queue: published content is an admin's to delete,
   * unless it was reported (see routes/reports.ts).
   * Its publisher is told.
   */
  app.post('/moderation/queue/:contentId/reject', async (req, reply) => {
    const { contentId } = ContentParams.parse(req.params);
    const moderator = await asServerModerator(req, Credentials.parse(req.body ?? {}));
    const row = await loadContent(db, contentId);
    if (!row.queued) throw notQueued();
    const requestedAt = await setForDeletion(deps, row);
    req.log.info({ contentId, moderator: moderator.id }, 'rejected from the moderation queue');
    await notify(deps, { userId: row.user_id, kind: 'post_rejected', contentId, by: moderator.id }, req.log);
    return reply.status(202).send({ contentId, status: 'pending_deletion', requestedAt: iso(requestedAt) });
  });

  /**
   * Takes a comment's row out of the moderation queue, in the transaction of the decision on it:
   * of two decisions on one comment only the first finds the row, and a decision that fails leaves
   * the row where it was, to be decided again. 404 for a comment that isn't in the queue.
   */
  const unqueue = async (trx: Transaction<Database>, contentId: string, commentId: string): Promise<void> => {
    if (Number((await trx.deleteFrom('comment_queue').where('comment_id', '=', commentId).where('content_id', '=', contentId).executeTakeFirst()).numDeletedRows) === 0) {
      throw notFound(msg('comment.not_queued'));
    }
  };

  /**
   * Accepts a comment from the moderation queue: it is published among its post's comments, or
   * among the replies to the comment it replies to (see CommentStore.publish), where it was sent,
   * not where it was accepted. A comment that an edit took back to the queue is published as
   * edited, with the replies and the likes it had. Server moderators and admins. Its author is told,
   * and so are the users it mentions, who weren't while it waited (see notifyMentions).
   *
   * It is one commit: the comment's row leaves the queue, and a write of the comment, published,
   * is added to its post's (`pending_writes`), which the compactor's next run applies. The comment
   * is the one that is there as this commits, with every edit of it that committed before.
   *
   * A reply to a comment that was deleted while the reply waited is published like any other,
   * under the placeholder the comment left. Only a reply whose comment left nothing at all isn't:
   * it is removed, and the request is refused (404).
   */
  app.post('/moderation/queue/:contentId/comments/:commentId/accept', async (req) => {
    const { contentId, commentId } = CommentParams.parse(req.params);
    const moderator = await asServerModerator(req, Credentials.parse(req.body ?? {}));
    const post = await loadContent(db, contentId);
    const current = (reader: PendingReader) => effectiveComment(reader, comments, contentId, commentId);
    const accepted = await writePending(db, contentId, { seq: post.seq, state: await current(db) }, current, async (trx, seq, state) => {
      await unqueue(trx, contentId, commentId);
      // A row whose comment is nowhere: it is out of the queue, and there is nothing to publish.
      if (!state) return null;
      const { comment } = state;
      // Published already, by an edit that left its row behind: the row is all there was to take.
      if (!state.held) return { comment, published: true };
      const { parentId } = comment;
      // The rows first, then the store (see effectiveMeta). A comment whose removal waits to be applied leaves a placeholder for the replies it has, this one among them (see hasReplies).
      if (parentId !== undefined && !(await pendingComment(trx, contentId, parentId)) && !(await comments.find(contentId, parentId))) {
        await removeCommentRows(trx, contentId, commentId);
        await insertPending(trx, { contentId, seq, kind: 'comment_remove', commentId, payload: { parentId }, at: now() });
        return { comment, published: false };
      }
      await insertPending(trx, { contentId, seq, kind: 'comment_put', commentId, payload: { comment, held: false }, at: now() });
      return { comment, published: true };
    });
    if (!accepted) throw notFound(msg('comment.not_found'));
    if (!accepted.published) throw notFound(msg('comment.reply_to_gone'));
    const { comment } = accepted;
    req.log.info({ contentId, commentId, moderator: moderator.id }, 'accepted a comment from the moderation queue');
    await notify(deps, { userId: comment.userId, kind: 'comment_accepted', contentId, comment: comment.text, by: moderator.id }, req.log);
    await notifyMentions(deps, { by: comment.userId, contentId, commentId, mentions: comment.mentions, excerpt: excerpt(comment.text) }, req.log);
    return { contentId, commentId, status: 'published' };
  });

  /**
   * Rejects a comment in the moderation queue: it is deleted, at once and for good, as any comment
   * is (see removeComment): that comment, and none of the comments that reply to it, which a
   * comment that an edit took back to the queue may have. They stay, under a placeholder that
   * says the comment was deleted. Server moderators and admins. Only what waits in the queue: a published comment is its
   * author's, the post's publisher's or an admin's to delete, unless it was reported (see
   * routes/reports.ts). Its author is told.
   */
  app.post('/moderation/queue/:contentId/comments/:commentId/reject', async (req) => {
    const { contentId, commentId } = CommentParams.parse(req.params);
    const moderator = await asServerModerator(req, Credentials.parse(req.body ?? {}));
    const post = await loadContent(db, contentId);
    const seen = await effectiveComment(db, comments, contentId, commentId);
    // With what else the queues had of it: the reports of it, made while it was published.
    const comment = await removeComment(deps, post, commentId, seen, (trx) => unqueue(trx, contentId, commentId));
    req.log.info({ contentId, commentId, moderator: moderator.id }, 'rejected a comment from the moderation queue');
    if (comment) await notify(deps, { userId: comment.userId, kind: 'comment_rejected', contentId, comment: comment.text, by: moderator.id }, req.log);
    return { contentId, commentId, status: 'deleted' };
  });
}
