-- 0024_private_posts
--
-- A user can keep their post history private (PATCH /users/:userId, `postsPrivate`). The list of
-- their posts (GET /users/:userId/posts) is then refused to anyone but the user themselves. Their
-- posts are otherwise as they were: each is still read by its id, and is in feeds.
--
-- posts_private: 1 for a user whose list of posts is private, else 0: public until they say so.
ALTER TABLE users ADD COLUMN posts_private smallint NOT NULL DEFAULT 0;
