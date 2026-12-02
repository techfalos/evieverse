import compress from '@fastify/compress';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import type { AppOptions } from './app.types.js';
import { createAuditLog, registerAudit } from './audit.js';
import { Challenges } from './challenge/challenges.js';
import type { Db } from './db/index.js';
import type { RouteDeps, StoreDeps } from './deps.types.js';
import { requireEdgeSecret } from './functions/edge.js';
import { GROUP_NAMES, GROUPS, type GroupName } from './functions/groups.js';
import { HttpError, registerErrorHandler } from './http/errors.js';
import { registerLanguages } from './http/language.js';
import { warnOfUncountedProxies } from './http/proxyCheck.js';
import { rateLimitStore } from './http/rateLimitStore.js';
import { loadLanguages, msg } from './language.js';
import { openTrust } from './moderation/trust.js';
import { OriginKeys } from './originKeys.js';
import { MAX_POST_IMAGES } from './posts.js';
import { loadCliRelease, requireCliBuild } from './routes/cli.js';
import { MINUTE } from './time.js';
import { contentWriter } from './write.js';

/**
 * The app serving `groups` of routes (src/functions/groups.ts): all of them for the long-running
 * server, one for a function. Only groups that use the database need `deps.db`.
 */
export async function buildApp(
  deps: StoreDeps & { db?: Db },
  { edgeSecret, cli = loadCliRelease(), trust, languages, audit = createAuditLog(deps.config.audit), keyFetcher, ...opts }: AppOptions = {},
  groups: readonly GroupName[] = GROUP_NAMES,
) {
  const { trustProxy } = deps.config;
  // Loaded before anything else: a language file that can't be read stops the app here, not at the first error it has to word.
  languages ??= loadLanguages(deps.config.defaultLanguage);
  const app = Fastify({
    logger: { level: deps.config.logLevel },
    // Fastify trusts no one when given a count, as a count can't tell a proxy from a client that
    // connects directly; behind a gateway that is the only way in, counting hops is what there is.
    trustProxy: typeof trustProxy === 'number' ? (_address: string, hop: number) => hop < trustProxy : trustProxy,
    ...opts,
  });

  // First, so that whatever refuses a request after this does it in the request's language.
  registerLanguages(app, languages);
  app.log.info({ languages: languages.list().map((language) => language.code), default: languages.default }, 'languages loaded');
  for (const { code, keys } of languages.missing()) {
    app.log.warn({ language: code, missing: keys }, `the language ${code} lacks messages, which are said in ${languages.default} instead`);
  }
  registerErrorHandler(app);
  // Said once: what a TRUST_PROXY that names too few proxies looks like from here, where every client is counted as a proxy.
  warnOfUncountedProxies(app, trustProxy);
  if (edgeSecret) requireEdgeSecret(app, edgeSecret);
  // In every group, as every group that changes something has to write it down.
  registerAudit(app, audit, deps.now);
  // In every group, so an out-of-date CLI is told so whichever function its request reaches.
  if (cli) requireCliBuild(app, cli);
  const { corsOrigins } = deps.config;
  if (corsOrigins.length > 0) {
    await app.register(cors, {
      origin: corsOrigins.includes('*') ? '*' : corsOrigins,
      // The plugin allows only GET, HEAD and POST unless told otherwise.
      methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
      exposedHeaders: ['retry-after', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'content-disposition'],
      maxAge: 600,
    });
  }
  // Only for the routes that ask for it (POST /register, and the reads that need no key and cost
  // the server most: both feeds, a post, its attestation, the lists of comments, and a hashtag's log; see
  // perMinute), each counted apart, by the client's address: an IPv4 address by itself, one written as IPv6 (::ffff:a.b.c.d) as the same,
  // and an IPv6 address with the rest of its /64, as that many are one host's to send from.
  await app.register(rateLimit, {
    global: false,
    ipv6Subnet: 64,
    store: rateLimitStore(deps.hot),
    // The plugin's own words are English only. It sets Retry-After itself.
    errorResponseBuilder: (_req, { statusCode, ttl }) => new HttpError(statusCode, msg('error.rate_limited', { count: Math.max(1, Math.ceil(ttl / MINUTE)) })),
  });
  // Responses of a kilobyte or more go out compressed to a client that says it takes gzip or Brotli
  // (Accept-Encoding), and as they are to one that doesn't. Gzip to a client that takes both, as a
  // browser does: on a page of feed records Brotli at the quality a response can afford came out no
  // smaller, and cost no less CPU (docs/APP.md, section 12).
  //
  // A feed is one of them, as its page is sent whole (see renderFeed): the plugin compresses it in
  // one write, on Node's thread pool, or where it is small (under the plugin's `syncThreshold`,
  // which it sets by the CPUs the process has) on the thread that answers the request. So a page
  // under a kilobyte, an empty one or nearly, goes out as it is.
  //
  // After the audit log, whose hook reads the response as the route sent it, and before the routes,
  // as it only applies to routes added after it. A route that streams stored bytes opts out
  // (`compress: false`). Requests are read as they are sent: a compressed one isn't unpacked.
  await app.register(compress, { encodings: ['gzip', 'br'], globalDecompression: false });
  await app.register(multipart, {
    limits: {
      fileSize: deps.config.storage.maxUploadBytes,
      // The images of an image post, and one more: the route is what refuses a request with too many, in its own words (see readMultipart).
      files: MAX_POST_IMAGES + 1,
      fields: 20,
      fieldSize: 32 * 1024 * 1024,
    },
  });

  app.get('/health', async () => ({ ok: true }));
  const { db } = deps;
  const writing: RouteDeps | undefined = db && {
    ...deps,
    db,
    cli,
    challenges: new Challenges(deps),
    writer: contentWriter({ ...deps, db }, app.log),
    // Loaded once, as the app starts: a plugin that can't be loaded stops it there, not at the first post.
    trust: trust ?? openTrust(deps.config, app.log),
    originKeys: new OriginKeys(deps.hot, keyFetcher, deps.now, app.log),
  };
  if (writing) app.log.info({ trustPlugins: writing.trust.plugins }, 'trust plugins loaded');
  // The ones opened here are closed with the app; the ones it was given are their giver's to close.
  if (writing && !trust) app.addHook('onClose', () => writing.trust.close());
  // Said once, as the app starts: what a server that matches files against the pdq plugin's list doesn't do with them, as it is set up.
  if (writing?.trust.plugins.includes('pdq')) {
    const { quarantine, video, postTypes } = deps.config;
    if (quarantine.scheme === undefined) {
      app.log.warn(
        'pdq is on and the quarantine is off: a file that matches the list is refused and no copy of it is kept, so there is nothing to send with a report of it, or to keep afterwards. Where the law has you keep what you report (in the United States, for a year), set QUARANTINE_SCHEME and QUARANTINE_OPTIONS',
      );
    }
    if (!video.processing && postTypes.video) {
      app.log.warn('pdq is on and VIDEO_PROCESSING is off: videos are published as they are sent, and none is checked against the list. Only the video worker checks them');
    }
  }
  for (const name of new Set(groups)) {
    const group = GROUPS[name];
    if (!group.database) group.register(app, deps);
    else if (writing) group.register(app, writing);
    else throw new Error(`the ${name} routes need the database`);
  }

  return app;
}
