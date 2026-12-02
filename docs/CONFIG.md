# Configuring an Evieverse server

- [How settings are read](#how-settings-are-read)
- [How to write a value](#how-to-write-a-value)
- [A. Settings](#a-settings)
- [B. Deploying a change](#b-deploying-a-change)
  - [Local](#local)
  - [Cloud](#cloud)

`[.env.example](../.env.example)` lists the same settings as a file you can copy to `.env`, and `[src/config.ts](../src/config.ts)` is where they are read and checked. The compactor is a program of its own, written in Rust, and reads the same settings from the same places ([`compactor/crates/core/src/config.rs`](../compactor/crates/core/src/config.rs)): `compactor config` prints what it resolved, without the secrets.

## Configuration settings not described here.

Please see separate documents for the languages the server answers in ([LANGUAGES.md](LANGUAGES.md)) and the trust plugins that score posts ([TRUST_PLUGINS.md](TRUST_PLUGINS.md)).

## How settings are read

Methods of supplying configuration settings:

1. Environment variables. Supplied via: `node --env-file=.env dist/server.js`, Docker Compose's `env_file:` or `environment:`, `terraform.tfvars` on the Terraform modules, or your platform's own settings.
2. JSON file of nested keys (local only), named by `EVIEVERSE_CONFIG` (`evieverse.config.json` by default, and read only if it exists). The *File key* column below gives each setting's place in it: `FEED_PAGE_SIZE` is `{ "feed": { "pageSize": 25 } }`. The container image doesn't contain such a file, so in Docker you'd mount one and set `EVIEVERSE_CONFIG`.

Only the first of the three that sets a variable counts, so an environment variable always overrides the file, even where it only repeats the default.

On a deployment made with the [Terraform modules](IAC.md) there may be overlap between variables. See [Deploying a change](#with-the-terraform-modules).

## How to write a value

Each setting in the tables has a *Format*:


| Format         | Write it as                                                                                                                            | Example                                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| **text**       | Plain text.                                                                                                                            | `LOG_LEVEL=debug`                                                |
| **number**     | A whole number. Where the description says "0: none", "0: off" or "0: no limit", 0 is allowed; otherwise a setting must be at least 1. | `PORT=8080`                                                      |
| **true/false** | `true`, `1` or `yes` for true. Anything else is false.                                                                                 | `DB_MIGRATE_ON_START=false`                                      |
| **choice**     | One of the words the description lists.                                                                                                | `TAGGING_MODE=server`                                            |
| **list**       | Items separated by commas, spaces, or both.                                                                                            | `CORS_ORIGINS=https://app.example.com,http://localhost:5173`     |
| **JSON**       | A JSON object on one line, in single quotes in a shell or `.env` file, so the shell leaves the double quotes alone.                    | `CONTENT_OPTIONS='{"bucket":"tu-content","region":"us-east-1"}'` |


`TRUST_PROXY` is the one that takes more than one format: a number, `true`, or a list of addresses (the table says which).

**Where you write it changes the quoting:**

```sh
# .env file, or a shell
CORS_ORIGINS=https://app.example.com,http://localhost:5173
CONTENT_OPTIONS='{"bucket":"tu-content","region":"us-east-1"}'
```

```yaml
# Docker Compose, in a service's environment:
CORS_ORIGINS: https://app.example.com,http://localhost:5173
CONTENT_OPTIONS: '{"bucket":"tu-content","region":"us-east-1"}'
```

```hcl
# terraform.tfvars: every value is a string, so numbers and booleans are quoted too, and the double quotes inside JSON are escaped
environment = {
  CORS_ORIGINS               = "https://app.example.com,http://localhost:5173"
  POST_RATE_LIMIT_PER_MINUTE = "5"
}
secrets = {
  SUMMARY_OPTIONS = "{\"bucket\":\"summaries\",\"access_key_id\":\"...\",\"secret_access_key\":\"...\"}"
}
```

In `evieverse.config.json` the values are real JSON types: a list is an array, and an options object is an object, not a string.

```json
{
  "corsOrigins": ["https://app.example.com", "http://localhost:5173"],
  "feed": { "pageSize": 25 },
  "storage": { "content": { "scheme": "s3", "options": { "bucket": "tu-content", "region": "us-east-1" } } }
}
```

In the file, `TRUST_PROXY` (`trustProxy`) is a number, `true` or a string, so a list of addresses is one string: `"trustProxy": "10.0.0.0/8, 127.0.0.1"`. `BOOTSTRAP_ADMIN`, `FUNCTION_GROUP`, `FUNCTION_EDGE_SECRET`, `FUNCTION_SECRETS`, `EVIEVERSE_CONFIG`, `EVIEVERSE_ADDON`, `COMPACTOR_BIN`, `VALKEY_DIR` and `VALKEY_MAXMEMORY` are environment-only and have no file key.

## A. Settings



### Server


| Variable               | File key          | Format                  | Default                 | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------- | ----------------- | ----------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOST`                 | `host`            | text                    | `0.0.0.0`               | The address the server listens on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `PORT`                 | `port`            | number                  | `3000`                  | The port it listens on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `LOG_LEVEL`            | `logLevel`        | choice                  | `info`                  | A pino level: `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `PUBLIC_BASE_URL`      | `publicBaseUrl`   | text                    | empty                   | The absolute address of the instance, such as `https://api.example.com`. Links to images, video and audio in feeds are built from it, when the feed is read. Empty: relative links.                                                                                                                                                                                                                                                                                                                           |
| `CORS_ORIGINS`         | `corsOrigins`     | list                    | empty                   | Origins whose pages may call the API from a browser, such as `https://app.example.com http://localhost:5173`, or `*` for any. Each must be a scheme, host and port only. Empty: none, so only pages on the API's own origin can.                                                                                                                                                                                                                                                                              |
| `TRUST_PROXY`          | `trustProxy`      | number, `true`, or list | empty                   | The proxies in front of the server whose `X-Forwarded-For` is believed, which decides the client address that per-address limits count by (registrations, feeds, and the other reads that need no key). A number is how many proxies there are (`1` behind one load balancer), `true` is any, and a list is their addresses and CIDR ranges (`10.0.0.0/8,127.0.0.1`). Empty: none, so the address is the connection's own. Give a number only where nothing can reach the server except through those proxies, or anyone connecting directly can choose their own address. A number that's too low counts every reader as a proxy, and they share one address's limits: `remoteAddress` in the request log should be the reader's own address, and the server logs a warning when requests look otherwise. |
| `DEFAULT_LANGUAGE`     | `defaultLanguage` | text                    | `en`                    | The code of the language the server answers in when a request asks for none it has, and users register in when they choose none. It must be a file of `[languages](../languages)`, or the server doesn't start ([Languages](LANGUAGES.md)).                                                                                                                                                                                                                                                                   |
| `EVIEVERSE_MODIFIED`   | `modified`        | true/false              | `false`                 | The modification disclosure: `true` if this instance runs a modified version of Evieverse, one whose source code differs from a release, as Evieverse's [additional license terms](../LICENSE.md) define it. Those terms have a modified version say so, and setting this is the supported way. `[GET /rules](API.md#get-rules)` gives it to anyone, with the release the code is based on. It's your own statement: the server checks it against nothing.                                                    |
| `EVIEVERSE_SOURCE_URL` | `sourceUrl`       | text (a URL)            | empty                   | Where the source code this instance runs can be obtained: an `http` or `https` address, which `GET /rules` gives with the disclosure. A modified version has to give one, so a server with `EVIEVERSE_MODIFIED=true` and no address doesn't start. Empty: none is given.                                                                                                                                                                                                                                      |
| `SUPPORT_EMAIL`        | `supportEmail`    | text (an email address) | `noreply@yoururl.com`   | The email address people write to for support, which `[GET /rules](API.md#get-rules)` gives to anyone who asks, beside the server's rules. The default is a placeholder: set it to an address that someone reads. The server sends it nothing, and doesn't start if it isn't an email address. Empty: the default.                                                                                                                                                                                            |
| `MINIMUM_AGE`          | `minimumAge`      | number                  | empty                   | The youngest a person may be to use the server, in whole years from 1 to 120, such as `13`, which [`GET /rules`](API.md#get-rules) gives to anyone who asks, beside the server's rules, as `minimumAge`. It's your own rule: the server asks nobody's age, and holds nobody to it. The server doesn't start if it isn't such a number. Empty or `0`: none, and `GET /rules` says "All Legal Ages Allowed" in its place.                                                                                       |
| `GEN_AI`               | `genAi`           | choice                  | `disclosure_optional`   | What the server says of content made with generative AI, which [`GET /rules`](API.md#get-rules) gives to anyone who asks, beside the server's rules, as `genAi`: `disclosure_optional` (allowed, and its author may declare it), `disclosure_required` (allowed, and its author has to declare it) or `not_allowed`. The declaration is a post's or a comment's `aiGenerated`. It's your own rule: the server doesn't hold anyone to it yet, and takes a post with the declaration or without it whatever this says. The server doesn't start if it's none of the three. Empty: the default. |
| `FIRST_ADMIN_PROFILE`  | `firstAdminProfile` | text (a path)         | unset                   | Read by the API only. The first time it starts, on a database with no admin, it creates one, named `admin`, with a new API key, and writes the account's profile for the CLI to this file, key included, for its owner alone to read. Copied to `~/.evieverse/profiles/<name>.json`, the file signs the CLI in as the admin. On a database that has an admin, nothing is created and the file is left as it is. The Docker image sets it to `/app/data/admin-profile.json` ([Docker](DOCKER.md#the-first-admin)). Unset: the server creates no account. |
| `EVIEVERSE_CONFIG`     |                   | text (a path)           | `evieverse.config.json` | The JSON file of settings. Environment only: a file can't name itself.                                                                                                                                                                                                                                                                                                                                                                                                                                        |




### Database


| Variable              | File key            | Format     | Default                   | What it does                                                                                                                                          |
| --------------------- | ------------------- | ---------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB_DIALECT`          | `db.dialect`        | choice     | `sqlite`                  | `sqlite`, `postgres` or `mysql`.                                                                                                                      |
| `DATABASE_URL`        | `db.url`            | text       | `./data/evieverse.sqlite` | A file path (or `:memory:`) for SQLite, or a connection URL for Postgres or MySQL, such as `postgres://evieverse:evieverse@localhost:5432/evieverse`. |
| `DB_POOL_SIZE`        | `db.poolSize`       | number     | `10`                      | Connections each process keeps open at most.                                                                                                          |
| `DB_IDLE_TIMEOUT_MS`  | `db.idleTimeoutMs`  | number     | the driver's              | Close connections idle this long, in milliseconds (Postgres, MySQL).                                                                                  |
| `DB_MIGRATE_ON_START` | `db.migrateOnStart` | true/false | `true`                    | Bring the schema up to date when the API starts. `false`: run `npm run migrate` when you deploy. The compactor never does: it waits for the schema. |
| `DB_REQUIRE_VOLUME`   | `db.requireVolume`  | true/false | `false`                   | `true`: don't start on a SQLite database that would be lost with the container it's in, which is one in memory, or a file that isn't on a mounted volume. It's checked on Linux alone, as in a container. The Docker image sets it, so a container without a volume at `/app/data` stops with an error instead of losing the database later. Postgres and MySQL keep their data themselves, and aren't checked. |
| `BOOTSTRAP_ADMIN`     |                     | JSON       | unset                     | Read only by `npm run migrate` and the migrate step of a deployment, not by the server. See [below](#bootstrap_admin).                                |




### Redis


| Variable           | File key          | Format | Default | What it does                                                                                                                                                                                 |
| ------------------ | ----------------- | ------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REDIS_URL`        | `redis.url`       | text   | unset   | Required: neither the API nor the compactor starts without it. A `redis://` or `rediss://` URL of any Redis-protocol server (Redis, Valkey), not in cluster mode, with a `volatile-*` eviction policy (`volatile-lru`). It holds the feed index, which the compactor writes and the API reads, so both are given the same one. The whole-server Docker image sets it to the Valkey it runs itself. |
| `REDIS_KEY_PREFIX` | `redis.keyPrefix` | text   | `ev:`   | Put in front of every key, so instances can share a Redis. The default was `tu:` in earlier versions: a deployment that never set it finds an empty index under the new one after upgrading, which a [rebuild](IAC.md#redis) fills, or keeps the index it has by setting `REDIS_KEY_PREFIX=tu:`. |




### Content and summary stores


| Variable                     | File key                           | Format | Default                     | What it does                                                                                                                                      |
| ---------------------------- | ---------------------------------- | ------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONTENT_SCHEME`             | `storage.content.scheme`           | text   | `fs`                        | Where each post's bytes and metadata file are kept: any Apache OpenDAL scheme (`fs`, `s3`, `gcs`, `azblob`, `sftp`, `webdav`, ...).               |
| `CONTENT_OPTIONS`            | `storage.content.options`          | JSON   | `{"root":"./data/content"}` | The scheme's options, such as `{"bucket":"tu-content","region":"us-east-1"}`. In the JSON file, an object.                                        |
| `CONTENT_SIGNED_URL_SECONDS` | `storage.content.signedUrlSeconds` | number | `900`                       | How long the signed links to stored bytes last, and the links `POST /uploads` gives to upload a file with.                                        |
| `SUMMARY_SCHEME`             | `storage.summaries.scheme`         | text   | unset                       | Where the Brotli-compressed summaries for the whole retention period are kept, as `CONTENT_SCHEME`. Unset: the content store, under `summaries/`. |
| `SUMMARY_OPTIONS`            | `storage.summaries.options`        | JSON   | unset                       | The same, for the summary store. It's where credentials go, so on a deployment it belongs in `secrets`.                                           |
| `SUMMARY_HOT_DAYS`           | `feed.summaryHotDays`              | number | `8`                         | Summaries of posts younger than this many days are also kept in Redis; older ones are read from the summary store.                                |
| `SUMMARY_BROTLI_QUALITY`     | `feed.summaryBrotliQuality`        | number | `11`                        | Brotli quality of stored summaries, 0 to 11.                                                                                                      |
| `SUMMARY_CACHE_SIZE`         | `feed.summaryCacheSize`            | number | `20000`                     | Summaries read from the summary store that each node keeps in memory (0: none).                                                                   |
| `SUMMARY_CACHE_SECONDS`      | `feed.summaryCacheSeconds`         | number | `60`                        | How long each is kept. A post older than `SUMMARY_HOT_DAYS` can show as it was before an update for this long (0: not kept).                      |




### Audit log

Every request that adds, updates or deletes something successfully is written to the audit log before the response is sent. Each record is one gzipped JSON object stored by UTC hour (`2026/11/14/20/<epoch ms>-<id>.json.gz`). 


| Variable        | File key        | Format | Default | What it does                                                                                                                                        |
| --------------- | --------------- | ------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUDIT_SCHEME`  | `audit.scheme`  | text   | unset   | Where the audit log is kept: any Apache OpenDAL scheme (`fs`, `s3`, `gcs`, `azblob`, ...). Unset: nothing is written. The Terraform modules set it. |
| `AUDIT_OPTIONS` | `audit.options` | JSON   | unset   | The scheme's options, such as `{"bucket":"tu-audit","region":"us-east-1"}`. It's where credentials go, so on a deployment it belongs in `secrets`.  |


The server only writes records. Moving them to cold storage is the bucket's own lifecycle rule, which the Terraform modules can set up and leave off by default ([IAC.md](IAC.md#audit-log)).

### Uploads


| Variable                  | File key                       | Format        | Default                               | What it does                                                                                                                                                  |
| ------------------------- | ------------------------------ | ------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAX_UPLOAD_BYTES`        | `storage.maxUploadBytes`       | number        | `5368709120` (5 GiB)                  | The largest image, video or audio file accepted. The Terraform modules set it lower where a request's time limit calls for it ([Uploads](IAC.md#uploads)). |
| `STORAGE_TMP_PATH`        | `storage.tmpPath`              | text (a path) | `evieverse/` in the OS temp directory | Where uploads are kept while they arrive.                                                                                                                     |
| `UPLOAD_LINKS_PER_MINUTE` | `storage.uploadLinksPerMinute` | number        | `10`                                  | Upload links (`POST /uploads`) one user can ask for in a minute, across all nodes (0: no limit).                                                              |




### Hashtags


| Variable              | File key             | Format | Default | What it does                                                                                                                                                                                   |
| --------------------- | -------------------- | ------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TAGGING_MODE`        | `tagging.mode`       | choice | `user`  | `user`: a post can have any hashtags. `server`: only those of `TAGGING_SERVER_TAGS`, and a post with another is refused.                                                                       |
| `TAGGING_SERVER_TAGS` | `tagging.serverTags` | list   | empty   | The hashtags posts can have in server mode, as many as you like, such as `news,local,sports`. Required in server mode, which doesn't start without one. `GET /tagging` lists them for clients. |
| `TAG_CLAIMS_PER_DAY` | `tagging.claimsPerDay` | number | `2` | In user mode, a user can [claim a hashtag](API.md#claiming-a-hashtag) that has no moderator, and moderates it from then on. Every admin and server moderator is told, and any of them can end it at any time. This is how many hashtags one user can claim in a day (0: no limit). |
| `TAG_MODERATOR_INACTIVE_DAYS` | `tagging.moderatorInactiveDays` | number | `365` | A hashtag's moderator who does nothing as one on the hashtag for this many days [is no longer its moderator](API.md#a-hashtags-moderators), and is told by a notice. It's counted for each hashtag by itself, from when they became its moderator, and for the moderators there were before this setting, from the first run of the compactor after the upgrade. Admins and server moderators, who moderate every hashtag, aren't counted. `0`: never. |
| `TAG_LOG_RATE_LIMIT_PER_MINUTE` | `tagging.logRateLimitPerMinute` | number | `120` | Requests to [`GET /tags/:tag/log`](API.md#a-hashtags-log) from one address in a minute, past which they get `429` (0: no limit). A hashtag's log needs no key, and a page of it reads the database. Counted as feeds are (`FEED_RATE_LIMIT_PER_MINUTE`), whichever hashtags' logs they ask for. |
| `TAG_MODERATION_RATE_LIMIT_PER_MINUTE` | `tagging.moderationRateLimitPerMinute` | number | `60` | Requests to [`GET /tags/moderation`](API.md#several-hashtags-at-once) from one address in a minute, past which they get `429` (0: no limit). It needs no key, and one request reads the moderators, the rules and the blocked words of up to 100 hashtags from the database. Counted as feeds are (`FEED_RATE_LIMIT_PER_MINUTE`), whichever hashtags they ask about. [`GET /tags/moderated`](API.md#the-hashtags-that-have-a-moderator), the list of the hashtags that have a moderator, gets as many, counted apart: it needs no key either, and a page of it reads the database. |




### Post types


Which [types of post](API.md#post-store) the server takes: all five by default. `false` turns one off, and at least one must stay on, or the server doesn't start: a server of pictures alone sets every one but `POST_TYPE_IMAGE` to `false`. A type that's off takes no new post and no update of one (`400`), and `POST /uploads` gives no link for its files. Posts of it the server already holds stay, to read, like and delete. [`GET /rules`](API.md#get-rules) gives the types that are on to anyone who asks, as `postTypes`, so a client knows which to offer before it sends a post.

| Variable          | File key          | Format     | Default | What it does                                                                                                              |
| ----------------- | ----------------- | ---------- | ------- | ------------------------------------------------------------------------------------------------------------------------- |
| `POST_TYPE_TEXT`  | `postTypes.text`  | true/false | `true`  | Whether the server takes text posts. A comment's text is no text post, so comments are written whether this is on or off. |
| `POST_TYPE_IMAGE` | `postTypes.image` | true/false | `true`  | Whether it takes image posts, and comments that come with an image.                                                       |
| `POST_TYPE_VIDEO` | `postTypes.video` | true/false | `true`  | Whether it takes video posts, and comments that come with a video.                                                        |
| `POST_TYPE_AUDIO` | `postTypes.audio` | true/false | `true`  | Whether it takes audio posts.                                                                                             |
| `POST_TYPE_LINK`  | `postTypes.link`  | true/false | `true`  | Whether it takes link posts.                                                                                              |




### Post titles


Whether a post has a [title](API.md#titles), and whether it has to: by default, every post has one. A title is one line of plain text of at most 200 characters, on every server: the length isn't a setting. [`GET /rules`](API.md#get-rules) gives the setting to anyone who asks, as `postTitles`, so a client knows whether to ask for a title before it sends a post.

| Variable      | File key     | Format | Default       | What it does |
| ------------- | ------------ | ------ | ------------- | ------------ |
| `POST_TITLES` | `postTitles` | choice | `on_required` | `on_required`: every post has a title, and `POST /store` refuses one sent without (`400`), an update too. `on_optional`: a post is stored with a title or without. `off`: no post has a title, `POST /store` refuses one sent with a title (`400`), and nothing the server answers shows one. It's read in any case, and with a hyphen or a space in place of the underscore, so `On-Required`, `On-Optional` and `Off` are the three as well. The server doesn't start if it's none of the three. Empty: the default. |

- It's read when the server starts, so changing it takes a restart, and it's checked of what's written from then on. Posts the server already holds stay as they are: turning `on_required` on leaves the posts without a title untitled, until their publishers update them, which then takes a title.
- `off` hides titles and deletes none. The titles posts were given before stay stored, are shown to nobody, are still among the words a [search](API.md#searching-posts) finds those posts by, and are back if titles are turned on again.
- A repost of a [post on another server](API.md#a-post-on-another-server) has the title that server gives it, or none, whatever this says: it isn't refused for having no title where titles are required.




### Videos


The server [processes the videos](API.md#videos) it's sent before it publishes them: a post's video, and the one a comment comes with. The work is done with ffmpeg, by the process that runs the compactor.

- That process needs `ffmpeg` and `ffprobe`, with the `libx264` and `aac` encoders. The Docker image has them. Run from source, install ffmpeg (`brew install ffmpeg`, `apt install ffmpeg`), or set `VIDEO_PROCESSING=false`. A compactor that can't find them doesn't start, and says which is missing.
- It's CPU work. Give the compactor's process at least 2 CPUs and 2 GB of memory where videos are common ([IAC.md](IAC.md#videos)).
- Every process takes the same `VIDEO_PROCESSING`. The API marks the videos to process, and the compactor's process does the work. With it on in one and off in the other, videos are either never published or published as sent.

| Variable                | File key               | Format        | Default           | What it does |
| ----------------------- | ---------------------- | ------------- | ----------------- | ------------ |
| `VIDEO_PROCESSING`      | `video.processing`     | true/false    | `true`            | Whether videos are processed: made an MP4 of H.264 and AAC that plays anywhere, without the metadata the file came with, and for a post, with a poster and an adaptive stream (HLS). The post or comment is published once that's done. `false`: videos are stored and served as they're sent, metadata included, and no ffmpeg is needed. Videos stored before it was turned on stay as they are. |
| `VIDEO_HEIGHTS`         | `video.heights`        | list          | `1080,720,480,240` | The sizes a post's video is made in, as the pixels of its shorter side: each from 144 to 2160, at most 8 of them. The ones larger than the video are left out, and a video smaller than all of them is made in its own size. The MP4 a post is read as (`/raw`) is the largest that's no more than 720. Fewer and smaller sizes take less time and less room. |
| `VIDEO_COMMENT_HEIGHT`  | `video.commentHeight`  | number        | `720`             | The most a comment's video measures on its shorter side, from 144 to 2160. It's one MP4, with no stream and no poster. |
| `VIDEO_TIMEOUT_SECONDS` | `video.timeoutSeconds` | number        | `3600`            | How long one video can take to process, all its sizes together. Past it the video is given up: its publisher gets a notice, a new post is deleted, and an update keeps the video the post had. Keep it above what the longest video the server takes needs on the compactor's machine. |
| `VIDEO_FFMPEG_PATH`     | `video.ffmpegPath`     | text (a path) | `ffmpeg`          | The ffmpeg to run: a path, or a name that's looked for on the `PATH`. |
| `VIDEO_FFPROBE_PATH`    | `video.ffprobePath`    | text (a path) | `ffprobe`         | The ffprobe to run, likewise. |




### Reposts


| Variable               | File key              | Format     | Default | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------- | --------------------- | ---------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `REPOSTS`              | `reposts.enabled`     | true/false | `true`  | Whether the server takes reposts (`POST /repost`): a user gives a post more hashtags, which puts it in those hashtags' feeds and in the following feeds of their own followers, as a new post there. The post isn't copied. `false`: `POST /repost` and `POST /repost/refresh` are refused (`400`), and what was reposted before stays as it is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `REPOSTS_REMOTE`       | `reposts.remote`      | true/false | `true`  | Whether it also takes reposts of posts on other servers. Such a repost is stored as a link to the original with the original's summary, as the original's server signed it (its [attestation](API.md#a-post-on-another-server)): the reposter's client sends that, and this server asks the other one, over `https` on port 443, for the public keys it signs with. What the original becomes later is learnt from a later attestation: one the server asks the other for itself (`REPOSTS_REFRESH_HOURS`), or one a client brings sooner (`POST /repost/refresh`). `false`: only posts on this server are reposted, and no refresh is taken from a client (`400`); the server still asks after the reposts of posts on other servers that it has, unless `REPOSTS_REFRESH_HOURS` is 0.                                                                                                                                                                         |
| `REPOSTS_SIGNING_KEYS` | `reposts.signingKeys` | list       | empty   | The keys this server signs the attestations of its own posts with, which is what lets them be reposted on other servers. Each is 32 random bytes in base64 or hex (`openssl rand -base64 32`). The first signs, and the public half of each is published (`GET /repost/keys`), so to change key, put the new one first and take the old one out later. It needs `PUBLIC_BASE_URL` too, which is where an attestation says a post is: an `https` address with no port, since other servers ask for the keys on port 443 only, and refuse the attestations of a server at any other. Empty: the server signs nothing, and its posts are reposted only here; it still takes reposts from servers that sign. They're credentials, so on a deployment they belong in `secrets`. The Terraform modules make one ([IAC.md](IAC.md#deploy)). |
| `REPOSTS_REFRESH_HOURS` | `reposts.refreshHours` | number | `24` | How often, in hours, the server asks the server of each post it holds a repost of for the post's attestation again, which is how a repost follows an edit of its original and is hidden once the original is gone. The process that runs the compactor asks, over `https` on port 443, at most 30 posts a minute, so it needs a way out to the other servers. `0`: never, so a repost changes only when a client brings a later attestation (`POST /repost/refresh`). |
| `REPOSTS_GONE_DAYS` | `reposts.goneDays` | number | `7` | Days a repost of a post on another server stays hidden after that server said it publishes no post there, before the compactor deletes it. The other server says that of a post it deleted and of one that only waits in its moderation queue, so the repost is kept this long for the post to be attested again, which brings it back with the hashtags reposts gave it. At least 1. |
| `REPOSTS_ATTESTATION_RATE_LIMIT_PER_MINUTE` | `reposts.attestationRateLimitPerMinute` | number | `60` | Requests to `GET /content/:contentId/attestation` from one address in a minute, past which they get `429` (0: no limit). It needs no key, and signs an answer for any id. Other servers ask it for the posts they hold reposts of, up to 30 times a minute each, so keep it above that. Counted as `FEED_RATE_LIMIT_PER_MINUTE` is. |




### Dislikes


Whether posts can be [disliked](API.md#post-dislike). A server has dislikes off unless it says otherwise.

- A post's dislikes are a count of their own, from 0, beside its likes. A dislike takes no like off, and no feed is ordered by dislikes.
- The setting is also what clients go by. Every record of a post has `dislikes`: `null` on a server that has them off, which tells a client to show none, and the post's count, from `0`, on one that has them on.
- Turning it off deletes nothing. The counts and each user's dislikes are kept, so turning it on again shows them as they are by then. While it's off, a user can still take back a dislike they gave before (`DELETE /dislike`).
- Only the API reads it. The compactor writes every post's dislikes to the feed indexes whatever the setting, so a change needs nothing rebuilt: it shows as soon as the API has restarted with it.
- Every API process takes the same value, or a post's `dislikes` is a number from one and `null` from another.

| Variable   | File key   | Format     | Default | What it does |
| ---------- | ---------- | ---------- | ------- | ------------ |
| `DISLIKES` | `dislikes` | true/false | `false` | Whether the server takes dislikes of posts (`POST /dislike`). `true`: `dislikes` is the post's count wherever a post is read (feeds, `GET /content/:contentId`, profiles, searches, the moderation queues, exports), 0 for a post nobody dislikes. `false`: `POST /dislike` is refused (`400`), and `dislikes` is `null` in all of those. |

Views have no setting. Every server counts them: a post's `views` goes up by one each time a user account reads it ([API.md](API.md#views)).




### Feeds


| Variable                    | File key                    | Format | Default | What it does                                                                                                                                                                    |
| --------------------------- | --------------------------- | ------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FEED_PAGE_SIZE`            | `feed.pageSize`             | number | `50`    | Posts per feed page when the request passes no `limit`. At most `FEED_MAX_PAGE_SIZE`.                                                                                           |
| `FEED_MAX_PAGE_SIZE`        | `feed.maxPageSize`          | number | `100`   | The largest `limit` a request may pass.                                                                                                                                         |
| `FEED_TAG_DAY_MAX_POSTS`    | `feed.tagDayMaxPosts`       | number | `400`   | Posts a hashtag's index keeps for today. Each older UTC day keeps half the previous day's, down to the minimum.                                                                 |
| `FEED_TAG_DAY_MIN_POSTS`    | `feed.tagDayMinPosts`       | number | `40`    | The fewest a day keeps.                                                                                                                                                         |
| `FEED_TAG_RETENTION_DAYS`   | `feed.tagRetentionDays`     | number | `90`    | UTC days a hashtag's index keeps, and summaries are stored (capped at `FEED_MAX_LOOKBACK_DAYS`).                                                                                |
| `FEED_AUTHOR_DAY_MAX_POSTS` | `feed.authorDayMaxPosts`    | number | `1000`  | Posts each publisher's own index, which following feeds read, keeps per UTC day: the newest, whatever their likes.                                                              |
| `FEED_MAX_LOOKBACK_DAYS`    | `feed.maxLookbackDays`      | number | `90`    | How far back, in days, a following feed reaches, and the longest a hashtag's index is kept. At least 7. A hashtag feed is of the window it asks for, which this doesn't change. |
| `FEED_PREVIEW_WORDS`        | `feed.previewWords`         | number | `100`   | Words of a text post or caption copied into each record's preview...                                                                                                            |
| `FEED_PREVIEW_CHARS`        | `feed.previewChars`         | number | `1000`  | ...and at most this many characters of them, which bounds text written without spaces.                                                                                          |
| `FEED_FRESH_EVERY`          | `feed.freshEvery`           | number | `4`     | In an engaged feed, one in this many picks per hashtag is new, low-like content (0: off). A popular feed has none.                                                              |
| `FEED_FRESH_MAX_LIKES`      | `feed.freshMaxLikes`        | number | `0`     | Records with at most this many likes from others than the post's publisher count as fresh: every post starts with its publisher's own like, which isn't counted.                |
| `FEED_FRESH_POOL`           | `feed.freshPool`            | number | `200`   | Fresh picks are sampled per feed session from this many of the newest eligible records per hashtag in the feed's window.                                                        |
| `FEED_RELATED_TAGS`         | `feed.relatedTags`          | number | `3`     | A feed asked to add related hashtags adds at most this many for each hashtag asked for, the most related first (0: none).                                                       |
| `FEED_RELATED_MIN_POSTS`    | `feed.relatedMinPosts`      | number | `5`     | A hashtag is related to another once at least this many posts carry both...                                                                                                     |
| `FEED_RELATED_MIN_PERCENT`  | `feed.relatedMinPercent`    | number | `20`    | ...and those are at least this percent, 0 to 100, of the posts that carry the other.                                                                                            |
| `FEED_HEAD_CACHE_MS`        | `feed.headCacheMs`          | number | `1000`  | How long each node caches a hashtag's head, its related hashtags and publisher credits (0: no cache). The index keys a compactor run replaces are kept this long and a minute.  |
| `FEED_INDEX_CACHE_SIZE`     | `feed.indexCacheSize`       | number | `500`   | Hashtags whose manifest and day indexes each node keeps in memory.                                                                                                              |
| `FEED_AUTHOR_CACHE_SIZE`    | `feed.authorIndexCacheSize` | number | `5000`  | The same for publishers' own indexes, which following feeds read: one per user followed.                                                                                        |




### Search

[`GET /search`](API.md#search) finds users by the start of their username, and posts by the words of their text and by their hashtags. It's always on. A server that had posts before it had search indexes them once, with `npm run reindex` ([IAC.md](IAC.md#upgrading-to-search)), and so does one that had posts before its compactor was the Rust program ([IAC.md](IAC.md#upgrading-to-the-rust-compactor)). The same command counts the posts that were there before the server counted its posts and each hashtag's, which [`GET /rules`](API.md#get-rules) and [`GET /tags`](API.md#get-tags) give ([IAC.md](IAC.md#upgrading-to-post-counts)). Those counts have no setting.

| Variable                       | File key                    | Format | Default | What it does |
| ------------------------------ | --------------------------- | ------ | ------- | ------------ |
| `SEARCH_RATE_LIMIT_PER_MINUTE` | `search.rateLimitPerMinute` | number | `60`    | Requests to `GET /search` from one address in a minute, past which they get `429` (0: no limit). It needs no key, and reads the database for each. Counted as `FEED_RATE_LIMIT_PER_MINUTE` is. |
| `SEARCH_MAX_KEYWORDS`          | `search.maxKeywords`        | number | `100`   | The most words of its text or caption a post is found by: the most frequent ones. At least 1. Each is a row in the database, beside one for each of the post's hashtags, which don't count towards it. The compactor reads it, and so does `npm run reindex`: a new value holds for the posts the compactor writes from then on, and for the ones already there once the reindex has run again. |

### Monetization

The server can show the ads its admins keep (`/monetization/ads`). Both ways of showing them are off by default, and each has its own setting. Admins can keep ads whichever is on: with both off, the server shows none. Whether each ad comes with the word "Sponsored" is a third setting, off by default too.


| Variable                       | File key                      | Format     | Default | What it does                                                                                                                                               |
| ------------------------------ | ----------------------------- | ---------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MONETIZATION_FEED_ADS`        | `monetization.feedAds`        | true/false | `false` | `true`: each page of a hashtag feed (`[GET /feed](API.md#get-feed)`) comes with ads to show before its 3rd, 10th and 17th post. Following feeds have none. |
| `MONETIZATION_POST_ADS`        | `monetization.postAds`        | true/false | `false` | `true`: a post (`[GET /content/:contentId](API.md#get-contentcontentid)`) comes with an ad to show at its end.                                             |
| `MONETIZATION_SPONSORED_LABEL` | `monetization.sponsoredLabel` | true/false | `false` | `true`: every ad comes with `label`, the word "Sponsored" in the language the request is answered in, for a client to show beside it, and an ad in a feed read as RSS is titled with it. `false`: ads come with no `label`. A client still tells one from a post by where it is in the response (`ads` of a feed, `ad` of a post); a feed reader can't, since an ad is then an item among the posts', titled with how its text starts. [`GET /rules`](API.md#get-rules) gives the setting to anyone who asks, as `sponsoredLabel`. Many places have law that asks for ads to be marked as ads: check what the law where you operate asks of you. |


The compactor needs the same two settings as the API, the ones that show ads: it doesn't read `MONETIZATION_SPONSORED_LABEL`, which the API alone goes by, as it answers a request. It publishes the ads to Redis, where feeds and posts read them, and only where one of the two is on. With both off it skips that, and reads nothing for it. The compose files and the Terraform modules' `environment` give the API and the compactor the same settings. Where you run the compactor yourself, set them for it too: with them on for the API alone, a new ad isn't shown, and one that was changed or deleted shows as it last was.

### Creator incentives

The server can pay its creators: a pool of a cryptocurrency, shared at the end of every payout interval among the creators with the highest engagement scores of that interval ([API.md](API.md#creator-incentives)). It's off by default.

- The server never pays anyone itself, and holds no private key, seed phrase or anything else to sign with. It keeps the public address each creator asks to be paid at, works out who is owed what, and records what its admins say they paid, from wallets of their own. None of these settings is a credential.
- A creator is paid only if they set an address. A score is read by admins only: no creator is shown their own.
- The scores are worked out, and the intervals closed, by the job runner: a program of its own beside the API and the compactor, which reads these settings as the API does. It's `npm run jobs` from source, the `jobs` service of the compose files, inside the one container of the whole-server image ([Docker](DOCKER.md)), and a scheduled task on a Terraform deployment ([IAC.md](IAC.md#scheduled-jobs)). Without one, nothing is scored and no interval closes. Like the compactor it never brings the database up to date: one that stays up waits until the schema is there, and one a schedule starts ends with an error until it is.


| Variable                                      | File key                                    | Format           | Default | What it does |
| --------------------------------------------- | ------------------------------------------- | ---------------- | ------- | ------------ |
| `MONETIZATION_INCENTIVES`                     | `monetization.incentives.enabled`           | true/false       | `false` | `true`: the server offers incentives. It then needs the network, the currency and the pool below, and doesn't start without all three. [`GET /rules`](API.md#get-rules) gives the offer to anyone who asks, as `incentives`. |
| `MONETIZATION_INCENTIVES_NETWORK`             | `monetization.incentives.network`           | choice           | unset   | The network the pool is paid on, which is the network a creator's payout address has to be of: `bitcoin`, `evm` (Ethereum and the chains that share its addresses, such as Base, Arbitrum and Polygon) or `solana`. Changing it leaves the addresses creators set for the old network where they are, and unpaid until each sets a new one. |
| `MONETIZATION_INCENTIVES_CURRENCY`            | `monetization.incentives.currency`          | text             | unset   | What the pool is in, as the server shows it: a ticker of 1 to 16 letters and digits, such as `BTC`, `ETH`, `USDC` or `SOL`. It's a name to show: the server looks nothing up by it. |
| `MONETIZATION_INCENTIVES_POOL`                | `monetization.incentives.pool`              | text (a decimal) | unset   | The pool of one payout interval, in that currency: a decimal above zero with at most 8 decimal places, such as `0.05` or `2500`. A change holds for the interval that's open. |
| `MONETIZATION_INCENTIVES_TOP`                 | `monetization.incentives.top`               | number           | `10`    | How many creators each interval pays: the ones with the highest engagement scores, 100 at most. A change holds for the interval that's open. |
| `MONETIZATION_INCENTIVES_PAYOUT`              | `monetization.incentives.payout`            | choice           | `even`  | How the pool is shared among them. `even`: each gets the pool divided by `MONETIZATION_INCENTIVES_TOP`. `laddered`: the first gets half of the pool, the second a quarter, the third an eighth, and so on, halving each time; the part past the last place isn't paid out. Either way, a place nobody can be paid for isn't paid, and its share stays with you. A change holds for the interval that's open. |
| `MONETIZATION_INCENTIVES_INTERVAL_DAYS`       | `monetization.incentives.intervalDays`      | number           | `30`    | The payout interval, in days, 3,660 at most. A change holds from the interval after the one that's open. |
| `MONETIZATION_INCENTIVES_ACCOUNTS_PER_MONTH`  | `monetization.incentives.accountsPerMonth`  | number           | `10`    | A creator's engagement score counts the users who liked their posts in the interval, each by how many likes that user's own posts have from others than themselves. Of those users, only this many of the ones who registered in the same calendar month count: the ones whose own posts are liked most. So a wave of accounts made together adds no more than this many would. |
| `MONETIZATION_INCENTIVES_FULL_WEIGHT_MONTHS`  | `monetization.incentives.fullWeightMonths`  | number           | `12`    | A like weighs more from an older account: 1 from an account in its first month, and one more for each month after that, up to this many (1,200 at most). `1`: every account's like weighs the same. |


The API and the job runner need the same nine. The compactor reads none of them. The compose files and the Terraform modules' `environment` give every process the same settings; where you run the job runner yourself, start it with the API's. With the settings on for the API alone, creators can set addresses and nothing is ever scored: [`GET /monetization/incentives`](API.md#where-things-stand) shows an admin whether the job runs.

Turning the setting off stops the scoring and closes no interval. Addresses and payouts stay, and admins can still settle what was owed. Turned on again, the interval that ended meanwhile is closed on the settings of then, so void the payouts of an interval you didn't mean to pay.

### Compactor

The compactor is the one writer of what's published, and every instance runs one beside the API: `npm run compact` from source, the command `compactor` in the Docker image, and inside the one container of the whole-server image ([Docker](DOCKER.md)). It can't run inside the API. It reads these settings, and every other one it needs, from the same environment variables and the same JSON file as the API. Unlike the API it never brings the database up to date: it waits until the schema is there.


| Variable                   | File key                  | Format     | Default | What it does                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------- | ------------------------- | ---------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMPACT_INTERVAL_SECONDS` | `compact.intervalSeconds` | number     | `5`     | A pass starts this long after the previous one started, or as soon as that one ends if it took longer. A pass is what writes posts and comments out, so it's the longest a post or an update waits to be in feeds, and a comment in its post's lists, plus the pass itself.                                                                                         |
| `COMPACT_GRACE_SECONDS`    | `compact.graceSeconds`    | number     | `30`    | Related-hashtag counts are read once they're this old, which covers clock skew between nodes.                                                                                                                                                                                                                                                                       |
| `COMPACT_CONCURRENCY`      | `compact.concurrency`     | number     | `4`     | Batches of indexes compacted in parallel. A batch is 200 hashtags' or publishers' indexes, read and written together. It's also how many posts have their writes written out at a time.                                                                                                                                                                             |
| `COMPACT_COMMENT_WRITES` | `compact.commentWrites` | number | `16` | Writes to comments a pass has under way at once, on whatever posts: a comment's own write, or one like of it. Raise it where passes lag behind many comments and the content store and Redis have room for more at once. |
| `COMPACT_LEASE_SECONDS`    | `compact.leaseSeconds`    | number     | `60`    | The lifetime of the database lease that keeps two compactors' passes from overlapping. At least 30. A pass renews it for as long as it runs, so a slow write doesn't let it lapse: keep it above the longest the compactor's process may be frozen or cut off from the database. A process that stops without releasing it delays the next pass by up to this long. |


Four more are environment-only, and say where things are. None is needed in the Docker image, or after `npm run build:native` from source:

| Variable           | Format        | Default | What it does |
| ------------------ | ------------- | ------- | ------------ |
| `COMPACTOR_BIN`    | text (a path) | unset   | The compactor's program, for `npm run compact` and `npm run reindex` to start. Unset: `native/compactor` beside the server's code, as in the image, or else the newest one built under `compactor/target`. |
| `EVIEVERSE_ADDON`  | text (a path) | unset   | The addon the API loads, which holds the trust plugins. Unset: `native/evieverse.node` beside the server's code, as in the image, or else the newest one built under `compactor/target`. An API that finds none doesn't start, and says how to build it. |
| `VALKEY_DIR`       | text (a path) | `/app/data/valkey` | In the whole-server Docker image only: where the container's own Valkey keeps its data. |
| `VALKEY_MAXMEMORY` | text          | `512mb` | In the whole-server Docker image only: the most the container's own Valkey holds, as Valkey writes a size. Past it, it evicts only keys that have a time to live, such as hot summaries. Neither is read where `REDIS_URL` names another Redis. |



### Challenges and rate limits


| Variable                        | File key                      | Format | Default | What it does                                                                                                                                                                                                                     |
| ------------------------------- | ----------------------------- | ------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHALLENGE_TTL_SECONDS`         | `challenge.ttlSeconds`        | number | `120`   | How long a challenge can be solved for.                                                                                                                                                                                          |
| `CHALLENGE_POW_BITS`            | `challenge.powBits`           | number | `18`    | Zero bits the proof of work's SHA-256 must start with, 0 to 32. Each doubles the client's work (0: none).                                                                                                                        |
| `CHALLENGE_MIN_SOLVE_MS`        | `challenge.minSolveMs`        | number | `2000`  | Answers sent sooner than this after the challenge was issued are refused.                                                                                                                                                        |
| `REGISTER_RATE_LIMIT_PER_HOUR`  | `registerRateLimitPerHour`    | number | `10`    | Registration requests from one address in an hour, every attempt counted, an admin's included. Shared by all nodes. Behind a load balancer, also set `TRUST_PROXY`, or every client counts as the proxy. |
| `FEED_RATE_LIMIT_PER_MINUTE`    | `feed.rateLimitPerMinute`     | number | `120`   | Requests to `/feed` from one address in a minute, past which they get `429` (0: no limit). An IPv6 address counts with the rest of its /64. Shared by all nodes. Behind a load balancer, also set `TRUST_PROXY`, or every reader counts as the proxy and they share one limit. |
| `FEED_FOLLOWING_RATE_LIMIT_PER_MINUTE` | `feed.followingRateLimitPerMinute` | number | `60` | The same for `/feed/following`, counted apart (0: no limit). A page of it reads the database and the index of every user followed, which a hashtag feed doesn't. |
| `CONTENT_RATE_LIMIT_PER_MINUTE` | `contentRateLimitPerMinute` | number | `300` | The same for `GET /content/:contentId`, counted apart (0: no limit). `/raw` isn't limited. A read with a user's credentials counts a [view](API.md#views) of the post each time, so this is also the most views one address can add in a minute. |
| `PROFILE_POSTS_RATE_LIMIT_PER_MINUTE` | `profilePostsRateLimitPerMinute` | number | `120` | The same for `GET /users/:userId/posts`, the list of a user's posts on their profile, counted apart (0: no limit). A page of it reads the database and the summary store, and the content store for posts older than summaries are kept. |
| `AVATAR_RATE_LIMIT_PER_MINUTE` | `avatarRateLimitPerMinute` | number | `300` | The same for `GET /users/:userId/avatar`, counted apart (0: no limit). Each reads the database and the content store. A reader keeps an avatar for a day by the address a profile or a post gives, so this is what the posts of a minute can ask for. |
| `COMMENTS_LIST_RATE_LIMIT_PER_MINUTE` | `comments.listRateLimitPerMinute` | number | `120` | The same for each of the two lists of comments (a post's comments, and the replies to a comment), each counted apart (0: no limit). A list of a post whose comments Redis doesn't hold is a listing of the content store. |
| `FEED_MAX_CONCURRENT`           | `feed.maxConcurrent`          | number | `100`   | `/feed` requests one process answers at a time. One more gets `503` with `Retry-After`, rather than waiting behind them, whatever addresses they come from (0: no limit). Each node, and each function instance, counts its own.                                                               |
| `POST_RATE_LIMIT_PER_MINUTE`    | `postRateLimitPerMinute`      | number | `3`     | A user's posts in any minute past this many get `429` (0: no limit).                                                                                                                                                             |
| `REPORTS_PER_HOUR`              | `reportsPerHour`              | number | `20`    | Posts and comments one user can report in an hour (0: no limit).                                                                                                                                                                 |
| `COMMENTS_PER_MINUTE`           | `comments.perMinute`          | number | `10`    | A user's comments in any minute past this many, on any posts, get `429` (0: no limit). Edits of comments count as comments.                                                                                                      |
| `INBOX_MESSAGES_PER_MINUTE`     | `inbox.messagesPerMinute`     | number | `10`    | Messages one user can send other users in a minute (0: no limit).                                                                                                                                                                |
| `EXPORT_PAGES_PER_MINUTE`       | `export.pagesPerMinute`       | number | `120`   | Pages of their [export](API.md#get-usersuseridexport) one user can read in a minute, past which they get `429` (0: no limit). A page is up to 1,000 records and about a megabyte, so this bounds what one account can have the database and the content store read, and still lets a large account be exported in minutes. |
| `MAX_FOLLOWING`                 | `maxFollowing`                | number | `1000`  | The most users one user can follow. A following feed reads the index of every one of them.                                                                                                                                       |




### Comments and inbox


| Variable               | File key              | Format | Default | What it does                                                                                                             |
| ---------------------- | --------------------- | ------ | ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `COMMENTS_HOT_HOURS`   | `comments.hotHours`   | number | `24`    | How long Redis keeps a post's index of its comments, and each comment, before they're read from the content store again. |
| `INBOX_RETENTION_DAYS` | `inbox.retentionDays` | number | `90`    | Days a message or notice stays in an inbox, read or not. The compactor deletes older ones once a day.                    |




### Trust score

The [trust score](API.md#moderation) of a post or comment runs from 0 to 100. The first two numbers decide where it goes, and the third setting says which optional [trust plugins](TRUST_PLUGINS.md#optional-plugins) take part in working it out.


| Variable                   | File key                | Format | Default | What it does                                                                                                                                                                       |
| -------------------------- | ----------------------- | ------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRUST_SCORE_DELETE_BELOW` | `trust.deleteBelow`     | number | `25`    | A post that scores less than this is refused (`422`) and nothing of it is kept. 0: no post is, so posts with a blocked word wait in the moderation queue instead.                  |
| `TRUST_SCORE_ALLOW_FROM`   | `trust.allowFrom`       | number | `75`    | A post that scores at least this is published. One that scores less, and isn't refused, waits in the moderation queue. 101: every post waits. At least `TRUST_SCORE_DELETE_BELOW`. |
| `TRUST_OPTIONAL_PLUGINS`   | `trust.optionalPlugins` | list   | empty   | The optional trust plugins the server runs, by the names of their folders in `compactor/crates/trust/src/plugins`, separated by commas or spaces (a list of names in the file). The server comes with three, `urlhaus`, `pdq` and `synthid`. Empty: no optional plugin runs. Plugins that aren't optional, such as `blocked_words`, run whatever this says. A name that isn't one of the plugins the server was built with stops the API from starting, and the compactor, which takes the same value. |


### Links that spread malware

These are the settings of the `urlhaus` trust plugin, which refuses posts and comments with a link on [URLhaus](https://urlhaus.abuse.ch)'s list of malware URLs ([Trust plugins](TRUST_PLUGINS.md#links-that-spread-malware)). The plugin is optional: it runs only with `TRUST_OPTIONAL_PLUGINS=urlhaus`, and the settings aren't used otherwise.


| Variable                  | File key                 | Format | Default                                                           | What it does                                                                                                                                                                                                                                                   |
| ------------------------- | ------------------------ | ------ | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `URLHAUS_AUTH_KEY`        | `urlhaus.authKey`        | text   | unset                                                             | The Auth-Key the list is downloaded with: that of an abuse.ch account, which is free ([auth.abuse.ch](https://auth.abuse.ch)). Required when `TRUST_OPTIONAL_PLUGINS` names `urlhaus`: the server doesn't start without it. It's a credential, so on a deployment it belongs in `secrets`. |
| `URLHAUS_LIST_URL`        | `urlhaus.listUrl`        | URL    | `https://urlhaus-api.abuse.ch/v2/files/exports/{key}/recent.csv` | Where the list is downloaded from, with `{key}` where the Auth-Key goes: one of URLhaus's database dumps as a CSV, or its plain list of URLs. The default has the URLs added in the last 30 days. The server must be able to reach its host.                     |
| `URLHAUS_REFRESH_MINUTES` | `urlhaus.refreshMinutes` | number | `15`                                                              | Minutes between two downloads of the list, by each process. At least 5: URLhaus writes its lists every 5 minutes and asks not to be asked more often.                                                                                                          |


### Images of known child sexual abuse material

These are the settings of the `pdq` trust plugin, which refuses posts and comments with an image whose PDQ hash is on a list of hashes of known child sexual abuse material, and tells the server's admins ([Trust plugins](TRUST_PLUGINS.md#images-of-known-child-sexual-abuse-material)). The plugin is optional: it runs only with `TRUST_OPTIONAL_PLUGINS=pdq`, and the settings aren't used otherwise.

Where the server processes videos (`VIDEO_PROCESSING=true`), the process that runs the compactor checks each video against the same list before it's published ([Trust plugins](TRUST_PLUGINS.md#videos)), so that process takes `TRUST_OPTIONAL_PLUGINS` and these settings too, with the same values as the processes that serve the API. With `VIDEO_PROCESSING=false`, no video is checked.


| Variable                      | File key              | Format | Default | What it does |
| ----------------------------- | --------------------- | ------ | ------- | ------------ |
| `PDQ_HASH_LIST`               | `pdq.hashList`        | text   | unset   | Where the list of hashes is: the path of a file, or an `http` or `https` address it's downloaded from. One PDQ hash a line, as 64 hex digits; a CSV or TSV with the hash in a column is read too, and lines that start with `#` are skipped. Required when `TRUST_OPTIONAL_PLUGINS` names `pdq`: the server doesn't start without it. The server comes with no list, and there is no public one: the operator gets it from a hash-sharing programme. Each process keeps the list in memory, about 100 bytes a hash. An address that holds a key is a credential, so on a deployment it then belongs in `secrets`. |
| `PDQ_HASH_LIST_AUTHORIZATION` | `pdq.authorization`   | text   | unset   | The Authorization header a list at an address is asked for with, such as `Bearer <token>`. Unset: none is sent. Not used for a file. It's a credential, so on a deployment it belongs in `secrets`. |
| `PDQ_MAX_DISTANCE`            | `pdq.maxDistance`     | number | `31`    | The most bits, of a hash's 256, an image's hash can differ from a listed one in and still match. 31 is what PDQ's authors match at. Lower finds fewer altered copies, and higher takes more pictures for ones they aren't. From 0, which matches only the very same hash, to 63. |
| `PDQ_MIN_QUALITY`             | `pdq.minQuality`      | number | `50`    | The least quality, from 0 to 100, an image's hash must have to be matched: how much there is in the picture to tell it by. A picture of one colour has a hash near every other such picture's, and would match by chance. 50 is what PDQ's authors use. |
| `PDQ_REFRESH_MINUTES`         | `pdq.refreshMinutes`  | number | `60`    | Minutes between two readings of the list, by each process. At least 1. A file that hasn't changed isn't read again. |

The plugin also needs `TRUST_SCORE_ALLOW_FROM` above 0: the server doesn't start with `pdq` named and a threshold that publishes every post whatever its score.


### Quarantine

The quarantine is where the server keeps the files that matched the `pdq` plugin's list: an image as the server read it, a video as it was sent ([Trust plugins](TRUST_PLUGINS.md#the-quarantine)). It's off unless `QUARANTINE_SCHEME` is set, and nothing of a matched file is kept then. Only admins read what it holds, through the [quarantine endpoints](API.md#the-quarantine), and every reading is recorded.


| Variable                    | File key                   | Format | Default | What it does |
| --------------------------- | -------------------------- | ------ | ------- | ------------ |
| `QUARANTINE_SCHEME`         | `quarantine.scheme`        | text   | unset   | Where the files are kept: any Apache OpenDAL scheme (`fs`, `s3`, `gcs`, `azblob`, ...). Unset: there is no quarantine. It must be a store of its own: the server doesn't start if this and `QUARANTINE_OPTIONS` name the same store as `CONTENT_SCHEME`, `SUMMARY_SCHEME` or `AUDIT_SCHEME` with their options. |
| `QUARANTINE_OPTIONS`        | `quarantine.options`       | JSON   | unset   | The scheme's options, such as `{"bucket":"ev-quarantine","region":"us-east-1"}`. It's where credentials go, so on a deployment it belongs in `secrets`. |
| `QUARANTINE_RETENTION_DAYS` | `quarantine.retentionDays` | number | `365`   | Days a file is kept after the report an admin recorded of it, counted from the time of that report. At least 1. The compactor deletes the files whose days are over, once a day. Raising it keeps the files there are for longer too. A file with no report recorded isn't deleted by this, however old. |


- Every process takes the same values. The processes that serve the API write the files and read them for admins. The one that runs the compactor writes a video's file, and deletes the files whose time is over.
- The server can't check that the store is locked down. That is the operator's to set up: private, encrypted, with its access logged, reached by the server's own roles alone, and with no lifecycle rule that deletes. The check on `QUARANTINE_SCHEME` only catches the very same scheme and options as another store's: a folder inside another store's, or a second name for one bucket, gets past it.
- Changing these doesn't move the files. The database goes on naming the items that were kept, and their files are then in a store the server no longer reads: move them first.
- A year is the default because that's how long United States law has a provider preserve what it reported to the CyberTipline (18 U.S.C. 2258A(h)). The law elsewhere may ask for another time: this isn't legal advice.
- A server that starts with `pdq` on and no quarantine says so in its log.


### Images made with AI

These are the settings of the `synthid` trust plugin, which has posts and comments with an image that carries a SynthID watermark wait for a moderator, or refuses them ([Trust plugins](TRUST_PLUGINS.md#images-made-with-ai)). The plugin is optional: it runs only with `TRUST_OPTIONAL_PLUGINS=synthid`, and the settings aren't used otherwise.

With the plugin on, the server sends each image it's sent to a detector outside it, as it would store the image: without its metadata, and without the name it was sent with. The default detector is OpenAI's, which finds the watermarks of images made with OpenAI's models, and of no other maker's.


| Variable                  | File key                 | Format     | Default                                               | What it does |
| ------------------------- | ------------------------ | ---------- | ----------------------------------------------------- | ------------ |
| `SYNTHID_API_KEY`         | `synthid.apiKey`         | text       | unset                                                 | The API key the detector is asked with: for the default detector, an OpenAI API key whose account has access to its Content Provenance API. Required when `TRUST_OPTIONAL_PLUGINS` names `synthid`: the server doesn't start without it, and neither does the compactor, which takes the same value. It's a credential, so on a deployment it belongs in `secrets`. |
| `SYNTHID_URL`             | `synthid.url`            | URL        | `https://api.openai.com/v1/content_provenance_checks` | The detector's address, `http` or `https`: OpenAI's [Content Provenance API](https://developers.openai.com/api/docs/guides/content-provenance) unless you name another that takes the same request and answers the same way. Each image is sent to it as the `file` of a form, with the key as a Bearer token. The server must be able to reach its host. |
| `SYNTHID_ACTION`          | `synthid.action`         | choice     | `hold`                                                | What becomes of a post or a comment with an image that carries a watermark. `hold`: it scores one less than `TRUST_SCORE_ALLOW_FROM`, so it waits in the moderation queue for a person to look at, or is refused where the two thresholds are the same. `refuse`: it scores 0, which is refused (`422`) unless `TRUST_SCORE_DELETE_BELOW` is 0. An avatar with one is refused either way, since a profile has no queue. The server doesn't start if it's neither. |
| `SYNTHID_UNCHECKED`       | `synthid.unchecked`      | choice     | `hold`                                                | What becomes of one with an image the detector couldn't check: it couldn't be reached, took more than 15 seconds, refused the key, took no more requests, or didn't read the file. `hold`: as `SYNTHID_ACTION`'s `hold`, so no image is published unchecked: while the detector is down, every image post and every comment with an image waits for a person, and no avatar can be set. `allow`: the image counts as one without a watermark. The log has each one either way. The server doesn't start if it's neither. |
| `SYNTHID_ALLOW_DISCLOSED` | `synthid.allowDisclosed` | true/false | `false`                                               | `true`: a post or a comment its sender declares as created with AI (`aiGenerated`) is left as it is. The plugin lowers no score for it, whatever its images carry, and sends none of them to the detector. What is held or refused is then an image with a watermark that comes without the declaration. An update that takes a post's declaration back is checked as a post without one; a comment's image isn't checked again when an edit takes its declaration back. An avatar comes with no declaration, and is checked either way. `false`: a watermark counts the same with the declaration and without it. |

- `GEN_AI` changes nothing of this: the plugin doesn't read it.
- OpenAI limits how often its API is asked, and strictly. A busy server will have images that couldn't be checked, which is what `SYNTHID_UNCHECKED` is for.




### Function settings

These are read by the function entry points (`[src/functions](../src/functions)`) only, and they're environment-only. The Terraform modules set them.


| Variable               | Format | Default        | What it does                                                                                                                                        |
| ---------------------- | ------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FUNCTION_GROUP`       | choice | none, required | Which route group this function is: `feed`, `content`, `store` or `api`. On AWS Lambda also `migrate`, the step a deploy runs first: it checks that the functions start with their settings, and then brings the database schema up to date. |
| `FUNCTION_EDGE_SECRET` | text   | unset          | A secret the CDN in front of the functions sends as `X-Origin-Secret`. Requests without it get `403`, except `/health`. Unset: no check.            |
| `FUNCTION_SECRETS`     | JSON   | unset          | On AWS Lambda: the secrets of AWS Secrets Manager whose settings an instance reads as it starts, as a list of `{"id": "<ARN or name>", "version": "<version id>"}`, the version optional. Each secret's value is a JSON object of settings by name; one takes the place of the same setting in the environment, and of one in a secret listed before it. A secret that can't be read stops the instance from starting. Unset: every setting is in the environment. |


A function also takes different defaults from a server where the variable isn't set: `DB_MIGRATE_ON_START=false`, `DB_POOL_SIZE=2` and `DB_IDLE_TIMEOUT_MS=10000`.

### `BOOTSTRAP_ADMIN`

Read only by `npm run migrate` and the step a deployment of functions runs first (the migrate function on AWS, the migrate job elsewhere), for deployments that set up their [first admin](API.md#moderation) without a person at a command line. It's JSON, `{ "userId", "username", "keyHash" }`: an account's id and name, and the SHA-256 (in hex) of an API key made in the server's format, `ev_<12 hex characters>_<43 base64url characters>` (`tu_` in earlier versions, which is still taken). After the migrations, that account is created if it doesn't exist, made an admin, and, if the key is new to it, given that key as its only one. Running it again with the same value changes nothing, and with another key replaces the one the account has. A key the account had and replaced since (`[POST /users/:userId/key](API.md#post-usersuseridkey)`) stays revoked. The key itself never reaches the server. The [Terraform modules](IAC.md#the-admin-account) set it, so you won't set it there yourself. A server in Docker makes its first admin another way, as it starts, with [`FIRST_ADMIN_PROFILE`](#server).

```sh
BOOTSTRAP_ADMIN='{"userId":"<a UUID>","username":"admin","keyHash":"<64 hex>"}' npm run migrate
```



### Changes that aren't environment variables

Two kinds of change are made in files, and are part of the image or the build, so deploying one is deploying new code. [Deploying a change](#b-deploying-a-change) says when each way needs a rebuild:

- Languages: the files of `[languages](../languages)` ([Languages](LANGUAGES.md)).
- Trust plugins: the folders of `compactor/crates/trust/src/plugins`, which are compiled into the API's addon and into the compactor ([Trust plugins](TRUST_PLUGINS.md)). Turning an optional plugin that's already there on or off isn't one of these: that's `TRUST_OPTIONAL_PLUGINS`, an environment variable like any other.

The Terraform modules also have variables of their own, for the infrastructure rather than the server: memory and CPU, database and Redis sizes, how many instances, and the admin account. `variables.tf` in each module ([AWS](../deploy/terraform/aws/variables.tf), [Google Cloud](../deploy/terraform/gcp/variables.tf), [Azure](../deploy/terraform/azure/variables.tf)) lists them, and [IAC.md](IAC.md) explains them.

## B. Deploying a change

Change the setting where it's kept (a `.env` file, a compose file or `terraform.tfvars`), then put it into effect the way your instance runs. [Local](#local) is for an instance on your own machine or servers, and [Cloud](#cloud) is for one on AWS, Google Cloud or Azure.

Whichever you use, a setting is read by each process on its own, so **every process that reads it needs the new value**: the API nodes or functions, the compactor, and the job runner ([Creator incentives](#creator-incentives)). The Terraform modules and the compose files give them all the same settings. Where you run them yourself, change them all.

A change to a **language or a plugin** is a change to the code: it needs a rebuild (`npm run build` for a language, `npm run build:native` for a plugin, `docker compose up --build`, or a Terraform apply, which rebuilds on its own) as well as a restart of the API and the compactor. A change to a setting never needs a rebuild.

### Local



#### From source

```sh
npm run build                                   # only if you changed a language
npm run build:native                            # only if you changed a plugin: it compiles the addon and the compactor, and needs Rust
node --env-file=.env dist/server.js             # restart the server
node --env-file=.env dist/compactor.js          # and the compactor, which is given the same settings
node --env-file=.env dist/jobs.js               # and the job runner, where the server offers creator incentives
```

With `npm run dev` there's nothing to build: stop it and start it again, which reads the changed `.env` (`tsx watch` restarts when source files change, not when the environment does). `npm run dev` is the API alone: the compactor runs beside it, and is restarted the same way, as is the job runner. A bad value stops the server as it starts, with the name of the setting, and the compactor and the job runner likewise.

Where you turned `DB_MIGRATE_ON_START` off, run the migrations first: `node --env-file=.env dist/db/migrate.js`.

#### With Docker Compose

Put the change in the file the stack reads: the `environment:` of the service (or the `x-app-env` block, which the compactor and the job runner share with the API) in `[docker-compose.yml](../docker-compose.yml)`, `[docker-compose.server.yml](../docker-compose.server.yml)` or `[testbed/docker-compose.yml](../testbed/docker-compose.yml)`, or the shell or `.env` variable that file reads, such as `CORS_ORIGINS`, `TAGGING_MODE` and `TAGGING_SERVER_TAGS` in `docker-compose.server.yml`. Then have Compose recreate the containers whose settings changed. Their data volumes stay:

```sh
docker compose -f docker-compose.server.yml up -d
docker compose -f testbed/docker-compose.yml up -d
docker compose --profile app up -d
```

Add `--build` if you also changed a language or a plugin.

#### On servers you run yourself

Where the server and the compactor run as services of your own (systemd units, supervisor, a process manager), change the environment they start with (the unit's `Environment=` or `EnvironmentFile=`, or the `.env` file their command loads), then restart them. With systemd:

```sh
sudo systemctl daemon-reload                  # only if you edited the unit file itself
sudo systemctl restart evieverse evieverse-compactor
```

The unit names are whatever you gave them. Restart the job runner's unit too, where you run one (`node dist/jobs.js`), or let the next run of a cron entry (`node dist/jobs.js --once`) read the new settings. With several API nodes, restart them one at a time if you want no gap in service. Keep the compactor to one copy: stop the old one before starting the new, or rely on [its lease](IAC.md#compactor), which makes a second copy's passes wait.

### Cloud



#### With the Terraform modules

Settings go in the module's `environment` variable, and credentials in `secrets` ([IAC.md](IAC.md#deploy)). Both are maps of strings, written [as shown above](#how-to-write-a-value), in `terraform.tfvars` (which is git-ignored, and which Terraform reads without being told):

```hcl
# deploy/terraform/<cloud>/terraform.tfvars
environment = {
  TAGGING_MODE        = "server"
  TAGGING_SERVER_TAGS = "news,local"
  CORS_ORIGINS        = "https://app.example.com"
}
```

Then deploy it, from the module's directory, with the same `-var` flags you first applied with (or put those in `terraform.tfvars` too, and leave them out here):

```sh
# AWS
cd deploy/terraform/aws
terraform plan  -var region=us-east-1
terraform apply -var region=us-east-1

# Google Cloud
cd deploy/terraform/gcp
terraform plan  -var project_id=my-project -var region=us-central1
terraform apply -var project_id=my-project -var region=us-central1

# Azure
cd deploy/terraform/azure
terraform plan  -var subscription_id=00000000-0000-0000-0000-000000000000 -var location=eastus
terraform apply -var subscription_id=00000000-0000-0000-0000-000000000000 -var location=eastus
```

`terraform plan` shows what the apply would change without changing it. For a setting, it should list only the functions, the compactor and the task that runs the scheduled jobs. To apply exactly the plan you read, in a pipeline or after a review, save it:

```sh
terraform plan -out=settings.tfplan [the same -var flags]
terraform apply settings.tfplan
```

The first time in a checkout, run `terraform init` too. The apply prints `url` again at the end, and `terraform output url` shows it later.

What the apply does depends on what you changed:


| You changed                                   | The apply                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment` or `secrets`                    | Checks the new settings, and only then updates every function and the compactor with them. If the server refuses one, the apply stops there with the old settings still in use ([below](#when-a-setting-is-refused)). It doesn't rebuild the image, and the migrations have nothing to do. Running instances are replaced by ones with the new settings: a new Lambda configuration, a new Cloud Run revision, a new Container Apps revision. The compactor stops, finishing its pass where it can, and starts again, so there's a moment with none, which the next pass makes up. The scheduled jobs' task is started with the new settings from its next run on. |
| A language, a plugin, or any file under `src` or `compactor` | Rebuilds the image and pushes it, checks the settings with the new image and runs the migrations, and only then updates the functions and the compactor. If either fails, the apply stops there with the old functions still serving.                                                                                                                                                                                                  |
| `image`                                       | The same, with the image you name instead of one it builds.                                                                                                                                                                                                                                                                                                                                                                             |


#### When a setting is refused

Updating a function doesn't start it, so a setting the server refuses wouldn't show until requests failed. The apply checks first instead. Before it updates anything, it runs one step (the migrate function on AWS, the migrate job on GCP and Azure) with the settings the functions are about to get, which starts each route group as its function would. If the server doesn't start with them, the step fails and the apply stops:

- Nothing was changed. The functions and the compactor keep the settings they had, and go on serving.
- The step's log says which setting, and why, for example "the functions would not start with these settings, so nothing was changed: TRUST_OPTIONAL_PLUGINS names urlhouse, which isn't one of the trust plugins this server was built with…". The step is named after the deployment, `<name>-migrate`: on AWS its log group is `/aws/lambda/<name>-migrate`, and on GCP and Azure it's the job's log.
- Fix the value and apply again. The step runs again on every apply until it passes.

What the check catches is what stops the server from starting: a value in the wrong format, a name that isn't one (a plugin in `TRUST_OPTIONAL_PLUGINS`, a `CONTENT_SCHEME`, a `DEFAULT_LANGUAGE` with no file), and settings that need each other (`TAGGING_MODE=server` without `TAGGING_SERVER_TAGS`, `MONETIZATION_INCENTIVES=true` without its network, currency or pool, `urlhaus` without `URLHAUS_AUTH_KEY`, `pdq` without `PDQ_HASH_LIST`, `synthid` without `SYNTHID_API_KEY`). The last three of these fail sooner, in the plan. What it doesn't catch is a value the server starts with but that is wrong: a bucket that doesn't exist, or a key a service refuses, shows when it's used.

Things to know:

- Some settings are set by the module, and `environment` replaces them. The modules set `DB_DIALECT`, `CONTENT_SCHEME`, `CONTENT_OPTIONS`, `PUBLIC_BASE_URL` and, per cloud, `STORAGE_TMP_PATH` and `MAX_UPLOAD_BYTES` ([the limits](IAC.md#uploads)). A value in `environment` takes their place, and the apply checks only that the server starts with it, not that it suits the deployment: `DB_DIALECT=mysql`, against the PostgreSQL the module made, passes the check and breaks the instance.
- `TRUST_PROXY` differs by cloud. On GCP and Azure it follows the module's `trust_proxy` variable (2), and an `environment` value replaces that. On AWS it's fixed at `1` for the functions, and an `environment` value is ignored by them. Change it on GCP and Azure with the variable ([Client addresses](IAC.md#client-addresses)).
- `DB_POOL_SIZE` on GCP and Azure is the module's `db_pool_size` variable, which an `environment` value overrides. Keep to the connection arithmetic in [Scaling and the database](IAC.md#scaling-and-the-database).
- `secrets` on AWS are read by version. They're kept in Secrets Manager, not in a function's configuration. A function reads them as an instance starts, and the compactor's task is given them as it starts, each by the version the apply wrote, not the current one. So a changed secret is a new function configuration and a new task definition, which wait for the settings check like any other change, and the compactor restarts with the new value by itself.
- `secrets` on GCP are read by version. Each value in `secrets` is a version of a secret in Secret Manager, and the services, the compactor and the jobs read the version the apply wrote, by its number, not the latest. So a changed secret is a new revision, which waits for the settings check like any other change, and the version before it is deleted once the services read the new one.
- The signing key for reposts is the module's too. Each module makes a key and gives it to the functions as `REPOSTS_SIGNING_KEYS` ([IAC.md](IAC.md#deploy)). To sign with keys of your own, put `REPOSTS_SIGNING_KEYS` in `secrets`; to sign nothing, set it to `""` in `environment`.
- Changing where data lives doesn't move it. `CONTENT_SCHEME`, `CONTENT_OPTIONS`, `SUMMARY_SCHEME`, `SUMMARY_OPTIONS`, `AUDIT_SCHEME` and `AUDIT_OPTIONS` point the server at another store, which starts empty, and so do `QUARANTINE_SCHEME` and `QUARANTINE_OPTIONS` ([Quarantine](#quarantine)). Likewise, a new `REDIS_KEY_PREFIX` points it at an empty index, which the [rebuild](IAC.md#redis) fills from the database and the content store.
- `PUBLIC_BASE_URL` for a custom domain goes in `environment` too ([Custom domains](IAC.md#custom-domains)).
- Leave `BOOTSTRAP_ADMIN`, `FUNCTION_GROUP`, `FUNCTION_EDGE_SECRET`, `AUDIT_SCHEME` and `AUDIT_OPTIONS` out of `environment`. The modules set them, and the admin account has [variables of its own](IAC.md#the-admin-account).
- Keep `terraform.tfvars` and the state where only the people who deploy can read them. The secrets are in the state in plain text.

To check a change took effect, ask the instance. `curl "$(terraform output -raw url)/health"` says it's up, and a setting with a visible effect shows itself: `GET /tagging` lists the hashtags in server mode, and a browser request from an origin shows whether `CORS_ORIGINS` allows it. For one that doesn't, the function's or compactor's log shows the settings it started with. `terraform output compactor` names the compactor, and its log group on AWS.

#### Without the Terraform modules

Where you built the cloud setup yourself ([Setting it up yourself](IAC.md#setting-it-up-yourself)), change the settings where your platform keeps them, so that each API node, function, the compactor and the job runner (or the scheduled task that runs the jobs) starts with them. Most platforms start new instances for a changed setting and retire the old, and the commands below do that:


| Platform                        | What to change                                       | How                                                                                                                                                                                               |
| ------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **AWS ECS** (API, compactor)    | The container's `environment` in the task definition | Register a new revision, then `aws ecs update-service --cluster <cluster> --service <service> --task-definition <family> --force-new-deployment`                                                  |
| **AWS Lambda**                  | The function's configuration                         | `aws lambda update-function-configuration --function-name <name> --environment 'Variables={KEY=value,...}'`. This replaces all the function's variables, so list every one, not only the changed. |
| **Google Cloud Run** (services) | The service's environment variables                  | `gcloud run services update <service> --region <region> --update-env-vars KEY=value`. It starts a new revision. Update a worker pool's environment too, if the compactor runs in one.             |
| **Azure Container Apps**        | The app's environment variables                      | `az containerapp update --name <app> --resource-group <group> --set-env-vars KEY=value`. A secret is `KEY=secretref:<secret>`, set first with `az containerapp secret set`.                       |
| **Kubernetes** (GKE, AKS, EKS)  | The ConfigMap or Secret the pods read                | `kubectl apply -f <file>`, then `kubectl rollout restart deployment/<name>`. Pods don't take a changed ConfigMap into their environment until they restart.                                       |


A function isn't started by updating it, so a setting the server refuses shows only when requests fail. Check the settings first, as the modules do: run `node dist/functions/migrate.js` (on Lambda, the function whose `FUNCTION_GROUP` is `migrate`) with the settings the functions are about to get, and update them only if it succeeds ([Setting it up yourself](IAC.md#setting-it-up-yourself)).

Keep the compactor to one copy while you do it. Where the platform starts the new one before it stops the old (Cloud Run and Container Apps can), the two overlap for a moment, and [the compactor's lease](IAC.md#compactor) makes a second copy's passes wait, so nothing is corrupted. On ECS, set `deployment_minimum_healthy_percent` to 0 and `deployment_maximum_percent` to 100, as the module does, so the old task stops first.