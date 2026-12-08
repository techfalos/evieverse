-- 0025_terms
--
-- The address of the server's terms of service, which GET /rules gives beside the rules
-- (`termsOfService`), to anyone, with or without an account. Its admins set it, change it and
-- take it away (PUT /rules/terms), as they choose what the server says of privacy
-- (0021_privacy). The server doesn't fetch it, and holds nobody to what it says.
--
-- server_terms has one row ('server'), once an admin has set the address. A server whose admins
-- have set none, or took it away, has no row, and gives no terms of service.
--
-- url: the address, an http or https URL.
-- updated_at: when an admin last changed it.
CREATE TABLE server_terms (
  id          varchar(32)   NOT NULL,
  url         varchar(2048) NOT NULL,
  updated_at  bigint        NOT NULL,
  CONSTRAINT server_terms_pk PRIMARY KEY (id)
);
