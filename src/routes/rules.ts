import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../auth/apiKey.js';
import type { AuthUser } from '../auth/apiKey.types.js';
import { updateOnConflict, type Db } from '../db/index.js';
import type { ServerPrivacyTable, ServerRulesTable, ServerTermsTable } from '../db/schema.js';
import type { AppDeps } from '../deps.types.js';
import { badRequest, conflict, forbidden, notFound } from '../http/errors.js';
import { say } from '../http/language.js';
import { Credentials, Hashtag } from '../http/schemas.js';
import { incentiveTerms } from '../incentives.js';
import { msg } from '../language.js';
import type { Message } from '../language.types.js';
import { recordAction } from '../moderation/activity.js';
import { moderates } from '../moderation/policy.js';
import { LinkUrl, takenPostTypes } from '../posts.js';
import { RELEASE } from '../release.js';
import { iso } from '../time.js';

/** The most rules a server has, and the most a hashtag has. GET /rules and GET /tags/:tag/rules give all of them at once, to anyone, so there is an end to them. */
export const MAX_RULES = 100;
/** The longest a rule's text can be, which is what `server_rules.body` and `tag_rules.body` hold. */
export const MAX_RULE_CHARS = 2000;

/** A rule's text as a request gives it: 1 to MAX_RULE_CHARS characters once trimmed. */
const RuleText = z.string().trim().min(1).max(MAX_RULE_CHARS);
/** A rule's place in the list, counted from 1. One past the last rule's means the end of the list. */
const Position = z.coerce.number().int().min(1);
/** What POST /rules and POST /tags/:tag/rules say: the new rule's text, and with `position`, its place in the list. Left out: the end. */
const AddBody = Credentials.extend({ text: RuleText, position: Position.optional() });
/** What PATCH /rules/:ruleId and PATCH /tags/:tag/rules/:ruleId say: the rule's new text, its new place in the list, or both. The route refuses a request that says neither. */
const UpdateBody = Credentials.extend({ text: RuleText.optional(), position: Position.optional() });
/** The rule a path names (/rules/:ruleId), for the routes that change or remove it. */
const RuleParams = z.object({ ruleId: z.string().uuid() });
/** The hashtag a path names (/tags/:tag/rules), whose rules the routes read or add to. */
const TagParams = z.object({ tag: Hashtag });
/** The hashtag and the rule of its a path names (/tags/:tag/rules/:ruleId), for the routes that change or remove it. */
const TagRuleParams = z.object({ tag: Hashtag, ruleId: z.string().uuid() });

/**
 * What PUT /rules/privacy says: which of the two things the server says of privacy (`kind`), and
 * for `policy`, the address of the privacy policy (`url`), an http or https URL.
 */
const PrivacyBody = z.discriminatedUnion('kind', [Credentials.extend({ kind: z.literal('not_shared') }), Credentials.extend({ kind: z.literal('policy'), url: LinkUrl })]);

/** The id of the one row of `server_privacy`. */
const PRIVACY_ROW = 'server';

/** What PUT /rules/terms says: the address of the terms of service (`url`), an http or https URL, or null to take it away. */
const TermsBody = Credentials.extend({ url: LinkUrl.nullable() });

/** The id of the one row of `server_terms`. */
const TERMS_ROW = 'server';

/** The columns of a rule the routes read, which `server_rules` and `tag_rules` both have. */
const COLUMNS = ['id', 'sort_order', 'body', 'created_at', 'updated_at'] as const;

type RuleRow = Pick<ServerRulesTable, 'id' | 'sort_order' | 'body' | 'created_at' | 'updated_at'>;

/**
 * A list of rules, as the routes keep one: the server's (`server_rules`), or a hashtag's (the
 * rows of `tag_rules` that name it). Each is kept the same way, and this is what differs: where
 * its rows are. `db` is the database, or a transaction of it.
 */
interface RuleList {
  /** What a request is told that would add a rule to a list of MAX_RULES. */
  full: Message;
  /** Every rule of the list, in its order. */
  inOrder(db: Db): Promise<RuleRow[]>;
  insert(trx: Db, rule: RuleRow): Promise<unknown>;
  /** Changes a rule of the list: its text and when it was changed, or its number among the others. */
  update(trx: Db, ruleId: string, change: Partial<Pick<RuleRow, 'sort_order' | 'body' | 'updated_at'>>): Promise<unknown>;
  /** Deletes a rule of the list, and says whether it was there. */
  remove(db: Db, ruleId: string): Promise<boolean>;
}

/** The server's rules. */
const serverRules: RuleList = {
  full: msg('rule.limit', { max: MAX_RULES }),
  inOrder: (db) =>
    db
      .selectFrom('server_rules')
      .select(COLUMNS)
      .orderBy('sort_order')
      // Two rows hold the same number only when two admins changed the list at once.
      .orderBy('created_at')
      .orderBy('id')
      .execute(),
  insert: (trx, rule) => trx.insertInto('server_rules').values(rule).execute(),
  update: (trx, ruleId, change) => trx.updateTable('server_rules').set(change).where('id', '=', ruleId).execute(),
  remove: async (db, ruleId) => Number((await db.deleteFrom('server_rules').where('id', '=', ruleId).executeTakeFirst()).numDeletedRows) > 0,
};

/** A rule as responses give it. `index` is its place among the rules, from 0. */
const record = (rule: RuleRow, index: number) => ({
  ruleId: rule.id,
  position: index + 1,
  text: rule.body,
  createdAt: iso(rule.created_at),
  updatedAt: iso(rule.updated_at),
});

/** The rules of the hashtag `tag`. A rule of another hashtag isn't one of the list: it is neither changed nor removed by its id here. */
const tagRules = (tag: string): RuleList => ({
  full: msg('rule.tag_limit', { max: MAX_RULES }),
  inOrder: (db) =>
    db
      .selectFrom('tag_rules')
      .select(COLUMNS)
      .where('tag', '=', tag)
      .orderBy('sort_order')
      // Two rows hold the same number only when two moderators changed the list at once.
      .orderBy('created_at')
      .orderBy('id')
      .execute(),
  insert: (trx, rule) => trx.insertInto('tag_rules').values({ ...rule, tag }).execute(),
  update: (trx, ruleId, change) => trx.updateTable('tag_rules').set(change).where('id', '=', ruleId).where('tag', '=', tag).execute(),
  remove: async (db, ruleId) => Number((await db.deleteFrom('tag_rules').where('id', '=', ruleId).where('tag', '=', tag).executeTakeFirst()).numDeletedRows) > 0,
});

/**
 * The rules of each of the hashtags `tags`, by hashtag, as GET /tags/:tag/rules gives one
 * hashtag's: in their order, each with its place among its own hashtag's. One query for all of
 * them, and no entry for a hashtag that has none. `tags` names one hashtag at least.
 */
export async function rulesOfTags(db: Db, tags: string[]): Promise<Map<string, ReturnType<typeof record>[]>> {
  const rows = await db
    .selectFrom('tag_rules')
    .select(['tag', ...COLUMNS])
    .where('tag', 'in', tags)
    // The order tagRules reads one hashtag's in, which is each hashtag's own here too.
    .orderBy('sort_order')
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  const rules = new Map<string, ReturnType<typeof record>[]>();
  for (const row of rows) {
    const of = rules.get(row.tag) ?? [];
    rules.set(row.tag, of);
    of.push(record(row, of.length));
  }
  return rules;
}

/** Numbers the rules 1, 2, 3 ... in the order given, writing only the rows whose number changes. */
async function arrange(list: RuleList, trx: Db, rules: Pick<RuleRow, 'id' | 'sort_order'>[]): Promise<void> {
  for (const [index, rule] of rules.entries()) {
    if (rule.sort_order !== index + 1) await list.update(trx, rule.id, { sort_order: index + 1 });
  }
}

/**
 * Adds a rule to a list: at its end, or with `position`, at that place, which moves the rules
 * from there on down by one. A position past the end is the end. 409 for a list that already has
 * MAX_RULES.
 */
function addRule(db: Db, list: RuleList, { text, position }: { text: string; position?: number }, at: number) {
  return db.transaction().execute(async (trx) => {
    const rules = await list.inOrder(trx);
    if (rules.length >= MAX_RULES) throw conflict(list.full);
    const index = Math.min(position ?? Infinity, rules.length + 1) - 1;
    const rule: RuleRow = { id: randomUUID(), sort_order: index + 1, body: text, created_at: at, updated_at: at };
    await list.insert(trx, rule);
    await arrange(list, trx, [...rules.slice(0, index), rule, ...rules.slice(index)]);
    return record(rule, index);
  });
}

/**
 * Changes the text of a rule of a list, its place there, or both: with `position`, the rule
 * moves there, and the rules between its old place and its new one move by one to make room. A
 * position past the end is the end. A request that would leave the rule as it is writes nothing;
 * 400 for one that says neither, 404 for a rule the list doesn't have.
 */
function changeRule(db: Db, list: RuleList, ruleId: string, body: { text?: string; position?: number }, at: number) {
  if (body.text === undefined && body.position === undefined) throw badRequest(msg('rule.nothing_to_update'));
  return db.transaction().execute(async (trx) => {
    const rules = await list.inOrder(trx);
    const from = rules.findIndex((rule) => rule.id === ruleId);
    const current = rules[from];
    if (!current) throw notFound(msg('rule.not_found'));
    const to = body.position === undefined ? from : Math.min(body.position, rules.length) - 1;
    const text = body.text ?? current.body;
    if (to === from && text === current.body) return record(current, from);
    await list.update(trx, ruleId, { body: text, updated_at: at });
    rules.splice(from, 1);
    rules.splice(to, 0, current);
    await arrange(list, trx, rules);
    return record({ ...current, body: text, updated_at: at }, to);
  });
}

/**
 * How many posts the server has, as the compactor last counted them (the one row of
 * `server_counts`): the posts anyone can read, each once it is in feeds, and until the run that
 * deletes it. Not one that waits in the moderation queue, nor an entry for a post that is gone
 * from its own server. The server's entries for posts on other servers are among them. 0 on a
 * server whose compactor has counted none.
 */
async function postCount(db: Db): Promise<number> {
  const row = await db.selectFrom('server_counts').select('post_count').where('id', '=', 'server').executeTakeFirst();
  return Number(row?.post_count ?? 0);
}

/** What `server_privacy` holds of what the server says of privacy. */
type PrivacyRow = Pick<ServerPrivacyTable, 'kind' | 'policy_url' | 'updated_at'>;

/** What the server's admins chose to say of privacy (the one row of `server_privacy`): undefined on a server whose admins have chosen nothing. */
function privacyRow(db: Db): Promise<PrivacyRow | undefined> {
  return db.selectFrom('server_privacy').select(['kind', 'policy_url', 'updated_at']).where('id', '=', PRIVACY_ROW).executeTakeFirst();
}

/**
 * What the server says of privacy, as responses give it: the statement, in the language the
 * request is answered in (`text`), or the address of the privacy policy (`url`), each with which
 * of the two it is (`kind`) and when an admin chose it. Null where none has chosen.
 */
function privacyRecord(req: FastifyRequest, row: PrivacyRow | undefined) {
  if (row?.kind === 'not_shared') return { kind: 'not_shared' as const, text: say(req, msg('rule.privacy_not_shared')), updatedAt: iso(row.updated_at) };
  if (row?.kind === 'policy' && row.policy_url !== null) return { kind: 'policy' as const, url: row.policy_url, updatedAt: iso(row.updated_at) };
  return null;
}

/** What `server_terms` holds of the server's terms of service. */
type TermsRow = Pick<ServerTermsTable, 'url' | 'updated_at'>;

/** The address of the server's terms of service (the one row of `server_terms`): undefined on a server whose admins have set none. */
function termsRow(db: Db): Promise<TermsRow | undefined> {
  return db.selectFrom('server_terms').select(['url', 'updated_at']).where('id', '=', TERMS_ROW).executeTakeFirst();
}

/** The server's terms of service, as responses give them: their address, and when an admin set it. Null where none has. */
const termsRecord = (row: TermsRow | undefined) => (row ? { url: row.url, updatedAt: iso(row.updated_at) } : null);

/**
 * The server's rules, its minimum age, what it says of generative AI, what it does with post
 * titles, the types of post it takes, whether it marks its ads "Sponsored", what it offers its
 * creators, what it says of privacy, the address of its terms of service, its support address and its modification disclosure; and
 * each hashtag's rules.
 *
 * The rules are what the operator asks of the people who use the server, a list its admins keep
 * (`server_rules`): they add a rule, change its text or its place among the others, and remove
 * it. The server holds nothing to them itself: no post is checked against a rule.
 *
 * A hashtag has rules of its own (`tag_rules`), which say what its moderators ask of the posts
 * under it: a list of the same kind, kept the same way under /tags/:tag/rules, by whoever
 * moderates the hashtag (its moderators, and server moderators and admins, who moderate every
 * hashtag). No post is checked against one of these either: they are what a moderator goes by,
 * and what a publisher reads to know it.
 *
 * The modification disclosure is what the additional terms Evieverse is licensed under have a
 * modified version say, here, to anyone: that it is one (`EVIEVERSE_MODIFIED`), the release of
 * Evieverse it is based on (the version this code carries), and where its source code can be
 * obtained (`EVIEVERSE_SOURCE_URL`). A server that runs a release says that instead. It is the
 * operator's statement, set where the server is deployed: no request changes it.
 *
 * The support address is the email address people write to for support (`SUPPORT_EMAIL`), which
 * is the operator's to set too, and a placeholder until they do. The server sends it nothing.
 *
 * The minimum age is the youngest a person may be to use the server, in years (`MINIMUM_AGE`):
 * the operator's to set as well, and optional. A server whose operator set none says so in
 * words, "All Legal Ages Allowed", in the language the request is answered in. The server holds
 * nobody to it: it asks nobody's age.
 *
 * What the server says of generative AI is whether content made with it is allowed, and whether
 * its author has to declare that it was (`GEN_AI`): one of three words, the operator's to set
 * as well, which a client shows in its own. The server holds nobody to it either, yet: a post
 * or a comment is taken with the declaration (`aiGenerated`) or without it, whatever this says.
 *
 * What the server does with post titles is whether a post has a title, and whether it has to
 * (`POST_TITLES`): one of three words too, the operator's to set. This one the server holds
 * posts to (POST /store), so a client reads it to know whether to ask for a title, and whether
 * to send a post without one.
 *
 * The types of post the server takes are the ones its operator left on, of the five there are
 * (`POST_TYPE_TEXT`, `POST_TYPE_IMAGE`, `POST_TYPE_VIDEO`, `POST_TYPE_AUDIO`, `POST_TYPE_LINK`):
 * all of them unless told otherwise, and at least one. The server holds posts to this too (POST
 * /store, POST /uploads), and a comment's image or video, so a client reads it to know which
 * types to offer.
 *
 * Whether the server marks its ads is whether each ad it shows comes with the word "Sponsored"
 * (`MONETIZATION_SPONSORED_LABEL`, see src/monetization.ts): the operator's to set too, and off
 * unless they turn it on. It is the setting as it is, whether the server shows ads or not, so a
 * client reads it to know whether an ad will come with a `label`, and whoever reads the rules
 * whether this server says which of what it shows is an ad.
 *
 * What the server says of privacy is one of two things: the statement that the data stored in
 * the instance will not be copied externally, exported, or sold, or the address of the server's
 * privacy policy. Unlike the settings above, it is its admins' to choose, with a request (PUT
 * /rules/privacy), and kept in the database (`server_privacy`). Until one of them does, the
 * server says nothing of it: the statement is a promise, and the server makes it for nobody.
 * The server holds nobody to it either: it is what the operator tells the people who use it.
 *
 * The address of the server's terms of service is its admins' too, kept the same way (PUT
 * /rules/terms, `server_terms`), and none until one of them sets it. They can take it away again.
 * The server doesn't fetch it, and holds nobody to what is there.
 *
 * What the server offers its creators is its incentives (`MONETIZATION_INCENTIVES`, see
 * src/incentives.ts): the operator's to set, and off unless they turn them on. GET /rules gives
 * the offer as the settings have it, so a creator knows which network to give an address of,
 * and what there is to earn: never a score, which only admins read.
 *
 * GET /rules gives all eleven to anyone, with a key or without, so a client can show them to
 * someone before they register. GET /tags/:tag/rules gives a hashtag's the same way.
 *
 * GET /rules also says how large the server is: how many posts it has (`postCount`), which is
 * nobody's to set. The compactor counts them as its runs write the posts (see postCount).
 */
export function rulesRoutes(app: FastifyInstance, deps: AppDeps) {
  const { db, config, now = Date.now } = deps;

  async function asAdmin(req: FastifyRequest, body: Credentials): Promise<AuthUser> {
    const user = await authenticate(db, req, body);
    if (!user.admin) throw forbidden(msg('moderation.admin_only'));
    return user;
  }

  /** For a hashtag's rules: one of its moderators, or a server moderator or an admin, who moderate every hashtag. */
  async function asModerator(req: FastifyRequest, tag: string, body: Credentials): Promise<AuthUser> {
    const user = await authenticate(db, req, body);
    if (!(await moderates(db, user, tag))) throw forbidden(msg('moderation.tag_moderator_only', { tag }));
    return user;
  }

  /** Notes that `user` changed a hashtag's rules, which is moderating it, and so part of what keeps a hashtag's moderator one (see recordAction). */
  const acted = (req: FastifyRequest, user: AuthUser, tag: string) => recordAction(deps, user.id, tag, req.log);

  /**
   * The rules, in their order, the minimum age, what the server says of generative AI, what it
   * does with post titles, the types of post it takes, whether it marks its ads "Sponsored",
   * what it says of privacy, the support address and the modification disclosure. For anyone: it needs no key, and reads none. The
   * minimum age is the number of years the operator set, or where they set none, the words that
   * say so, in the language the request asks for. `genAi` is the setting as it is written
   * (GEN_AI_SETTINGS in src/config.ts), the same in every language, and so is `postTitles`
   * (POST_TITLES_SETTINGS): `on_required`, `on_optional` or `off`. `postTypes` is the types that are on, as a post names its own
   * (POST_TYPES in src/posts.ts) and in that order: never empty, since a server takes one at least.
   * `sponsoredLabel` is whether the server marks its ads "Sponsored" (MONETIZATION_SPONSORED_LABEL):
   * true or false, as the setting is, whether the server shows any ad or none.
   * `incentives` is what the server offers its creators (src/incentives.ts): the network and the
   * currency it pays in, the pool of a payout interval, how many creators it pays (`top`), how
   * the pool is shared (`payout`: `even` or `laddered`) and the interval in days; null on a
   * server that offers none. It says nothing of anyone's score.
   * `postCount` is how many posts the server has (see postCount). `privacy` is what the server
   * says of privacy (see privacyRecord): null until an admin chooses. `termsOfService` is the
   * address of its terms of service (see termsRecord): null until an admin sets one.
   */
  app.get('/rules', async (req) => ({
    modificationDisclosure: { modified: config.modified, release: RELEASE, sourceUrl: config.sourceUrl },
    supportEmail: config.supportEmail,
    minimumAge: config.minimumAge ?? say(req, msg('rule.all_ages')),
    genAi: config.genAi,
    postTitles: config.postTitles,
    postTypes: takenPostTypes(config.postTypes),
    sponsoredLabel: config.monetization.sponsoredLabel,
    incentives: incentiveTerms(config),
    postCount: await postCount(db),
    privacy: privacyRecord(req, await privacyRow(db)),
    termsOfService: termsRecord(await termsRow(db)),
    rules: (await serverRules.inOrder(db)).map(record),
  }));

  /**
   * Sets what the server says of privacy, which GET /rules gives as `privacy`: `{ kind:
   * "not_shared" }` for the statement that the data stored in the instance will not be copied
   * externally, exported, or sold, or `{ kind: "policy", url }` for the address of its privacy
   * policy. Either takes the other's place. Admins only. Answers what GET /rules then gives. A
   * request for what the server already says writes nothing.
   */
  app.put('/rules/privacy', async (req) => {
    const body = PrivacyBody.parse(req.body ?? {});
    await asAdmin(req, body);
    const policyUrl = body.kind === 'policy' ? body.url : null;
    const current = await privacyRow(db);
    if (current?.kind === body.kind && current.policy_url === policyUrl) return privacyRecord(req, current);
    const change = { kind: body.kind, policy_url: policyUrl, updated_at: now() };
    await updateOnConflict(db.insertInto('server_privacy').values({ id: PRIVACY_ROW, ...change }), config.db.dialect, 'id', change).execute();
    return privacyRecord(req, change);
  });

  /**
   * Sets the address of the server's terms of service, which GET /rules gives as
   * `termsOfService`: `{ url }`, an http or https URL, or `{ url: null }` to take it away. Admins
   * only. Answers what GET /rules then gives. A request for what the server already gives writes
   * nothing.
   */
  app.put('/rules/terms', async (req) => {
    const body = TermsBody.parse(req.body ?? {});
    await asAdmin(req, body);
    if (body.url === null) {
      await db.deleteFrom('server_terms').where('id', '=', TERMS_ROW).execute();
      return null;
    }
    const current = await termsRow(db);
    if (current?.url === body.url) return termsRecord(current);
    const change = { url: body.url, updated_at: now() };
    await updateOnConflict(db.insertInto('server_terms').values({ id: TERMS_ROW, ...change }), config.db.dialect, 'id', change).execute();
    return termsRecord(change);
  });

  /**
   * Adds a rule: at the end of the list, or with `position`, at that place, which moves the rules
   * from there on down by one. A position past the end is the end. Admins only. 409 for a server
   * that already has MAX_RULES.
   */
  app.post('/rules', async (req, reply) => {
    const body = AddBody.parse(req.body ?? {});
    await asAdmin(req, body);
    return reply.status(201).send(await addRule(db, serverRules, body, now()));
  });

  /**
   * Changes a rule's text, its place in the list, or both: with `position`, the rule moves there,
   * and the rules between its old place and its new one move by one to make room. A position past
   * the end is the end. Admins only. A request that would leave the rule as it is writes nothing.
   */
  app.patch('/rules/:ruleId', async (req) => {
    const { ruleId } = RuleParams.parse(req.params);
    const body = UpdateBody.parse(req.body ?? {});
    await asAdmin(req, body);
    return changeRule(db, serverRules, ruleId, body, now());
  });

  /** Removes a rule, which moves the ones after it up by one. Admins only. One that isn't there changes nothing. */
  app.delete('/rules/:ruleId', async (req) => {
    const { ruleId } = RuleParams.parse(req.params);
    await asAdmin(req, Credentials.parse(req.body ?? {}));
    return { ruleId, wasThere: await serverRules.remove(db, ruleId) };
  });

  // A hashtag's rules, which its moderators keep as admins keep the server's.

  /** A hashtag's rules, in their order: none, for a hashtag whose moderators set none. For anyone: it needs no key, and reads none. */
  app.get('/tags/:tag/rules', async (req) => {
    const { tag } = TagParams.parse(req.params);
    return { tag, rules: (await tagRules(tag).inOrder(db)).map(record) };
  });

  /**
   * Adds a rule to a hashtag's, as POST /rules adds one to the server's. Its moderators, server
   * moderators and admins. 409 for a hashtag that already has MAX_RULES.
   */
  app.post('/tags/:tag/rules', async (req, reply) => {
    const { tag } = TagParams.parse(req.params);
    const body = AddBody.parse(req.body ?? {});
    const moderator = await asModerator(req, tag, body);
    const rule = await addRule(db, tagRules(tag), body, now());
    await acted(req, moderator, tag);
    return reply.status(201).send({ tag, ...rule });
  });

  /** Changes a rule of a hashtag's: its text, its place among the hashtag's others, or both, as PATCH /rules/:ruleId changes one of the server's. Its moderators, server moderators and admins. */
  app.patch('/tags/:tag/rules/:ruleId', async (req) => {
    const { tag, ruleId } = TagRuleParams.parse(req.params);
    const body = UpdateBody.parse(req.body ?? {});
    const moderator = await asModerator(req, tag, body);
    const rule = await changeRule(db, tagRules(tag), ruleId, body, now());
    await acted(req, moderator, tag);
    return { tag, ...rule };
  });

  /** Removes a rule of a hashtag's, which moves the ones after it up by one. Its moderators, server moderators and admins. One that isn't there changes nothing. */
  app.delete('/tags/:tag/rules/:ruleId', async (req) => {
    const { tag, ruleId } = TagRuleParams.parse(req.params);
    const moderator = await asModerator(req, tag, Credentials.parse(req.body ?? {}));
    const wasThere = await tagRules(tag).remove(db, ruleId);
    await acted(req, moderator, tag);
    return { tag, ruleId, wasThere };
  });
}
