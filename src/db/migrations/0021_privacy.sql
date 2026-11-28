-- 0021_privacy
--
-- What the server says of the privacy of the data stored in it, which GET /rules gives beside
-- the rules (`privacy`), to anyone, with or without an account. It is one of two things, and its
-- admins choose which (PUT /rules/privacy): the statement that the data stored in the instance
-- will not be copied externally, exported, or sold, or the address of the server's privacy
-- policy. They are the operator's words to the people who use the server: nothing holds the
-- server to them.
--
-- server_privacy has one row ('server'), once an admin has chosen. A server whose admins have
-- chosen neither has no row, and says nothing of privacy: no migration makes the statement for
-- them.
--
-- kind: 'not_shared' for the statement, or 'policy' for the address of a privacy policy.
-- policy_url: that address, an http or https URL. NULL unless kind is 'policy'.
-- updated_at: when an admin last changed what the row says.
CREATE TABLE server_privacy (
  id          varchar(32)   NOT NULL,
  kind        varchar(32)   NOT NULL,
  policy_url  varchar(2048),
  updated_at  bigint        NOT NULL,
  CONSTRAINT server_privacy_pk PRIMARY KEY (id)
);
