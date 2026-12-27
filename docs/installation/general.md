---
title: "General mail server settings: TLS, limits"
description: "The general section of yarilo.yaml: how numeric settings and unknown keys are read, hostname, TLS, PROXY protocol, XCLIENT, connection limits, startup waits."
---

# General configuration

The `general` section defines infrastructure settings shared across all listeners. Individual services can override `ssl` per-listener with their own `ssl:` block.

## How numeric settings read

The defaults in these pages are the binary's, and the Helm chart's `values.yaml` carries the same numbers. From 2.4.2:

- A key left out keeps its default, in `yarilo.yaml` and in each entry of a list (`oauth2`, `quota_warnings`, `mail_servers`).
- An explicit `0` turns a setting off (a cache, a delay, a limit, an interval that may stop), as each table says. Where off makes no sense (a timeout that must bound, a pool size, a poll interval), an explicit `0` stops the process at startup with the key's name.
- A negative value is refused, except where a page says otherwise (`lmtp_user_concurrency_limit: -1` is unlimited).

## Unknown keys

### Changed in 2.4.8

A key no setting reads stops the start, with every such key named:

```text
config: unknown key(s), read by nothing: storage.mail_drivr
```

Before 2.4.8 such a key was ignored without a word, so a misspelt setting
ran at its default. The check covers every level: sections, a service's
block, entries of `dicts` and of lists such as `auth.passdb`. The maps whose
keys are yours (`settings` of a dict, `fields` of a passdb, the Sieve
environment) take any key; a pre-2.4 spelling is still read.

One exception keeps a rolling upgrade going: when the file's
`config_schema_version` is higher than the one the binary knows, the file was
rendered by a newer chart, and its new keys are that version's. A pod still on
the older image then starts, and logs the keys it ignores.

To see these keys before a rollout, run `yarctl config check` against the
file; it refuses with the same message and exits non-zero.

---

## `hostname` (top level)

What this installation calls itself.

<!-- @settings hostname -->

Four things read it:

- the domain part of a `Message-ID` synthesised at delivery (see [LMTP](/protocols/lmtp)),
- the LMTP `LHLO` banner,
- the `Received:` header added at delivery,
- submission's banner and `Message-ID` domain - unless `protocol.submission.hostname` is set, which overrides **submission alone**.

```yaml
hostname: mail.example.com
```

**Set it on a cluster.** The default is each process's own hostname, which is
right for a single node and wrong for several: every pod would answer with a
different name, and the identifiers they write would disagree about where the
mail came from. The correct value is the name your mail is seen under, and it is
a decision that cannot be defaulted into.

Leaving it explicitly empty is possible and produces a placeholder name in those
headers. That is deliberate: a missing setting should be visible in the mail
rather than silently plausible.

---

## `chart_version` (top level, chart-managed)

Written by the Helm chart, not by an operator. It carries the chart's own
version so a process can say whether the ConfigMap beside it was rendered by the
same release it was built from - `helm upgrade --set image.tag=X` pairs a binary
with whatever chart is on disk, and a chart older than the binary silently fails
to render keys the binary reads.

<!-- @settings chart_version -->

**Do not set it.** There is no such value in `values.yaml`, so a Helm deployment
cannot reach it. A hand-written `yarilo.yaml` that carries a different value gets
a warning at start and nothing else: refusing to start over a version string
would be a worse failure than the one being reported.

---

## `general.ssl`

Shared TLS certificate. Used by every TLS-enabled listener that does not define its own `ssl:` override.

<!-- @settings general.ssl -->

**TLS ALPN matching (the reference parity).** TLS listeners advertise ALPN protocol identifiers per IANA RFC 7301: `imap` for IMAP/IMAPS, `pop3` for POP3/POP3S, `smtp` for Submission/Submissions. Clients that send ALPN must match - mismatching connections are refused. Clients without ALPN are accepted (backward-compatibility). LMTP is internal-only and does not enforce ALPN.

```yaml
general:
  ssl:
    ssl_server_cert_file: /etc/ssl/yarilo/cert.pem
    ssl_server_key_file:  /etc/ssl/yarilo/key.pem
    ssl_server_alt_cert_file: /etc/ssl/yarilo/ecdsa.pem   # optional
    ssl_server_alt_key_file:  /etc/ssl/yarilo/ecdsa.key
    ssl_min_protocol: TLS1.2
```

`${ENV_VAR}` substitution is supported in all path values - no secrets in config files.

`ssl_min_protocol` is the lowest TLS version a listener accepts: `TLS1.2`
(the default) or `TLS1.3`; `TLSv1.2` and `TLSv1.3` are read the same, in any
case. The same values apply in a listener's own `ssl:`, where an empty value
takes `general.ssl`'s.

### Changed in 2.4.8

Any other `ssl_min_protocol` stops the start and fails
`yarctl config check`, naming the key. Before 2.4.8 every value but `TLS1.3`
was read as `TLS1.2`, so `TLSv1.3` or a misspelt `TLS1.3` gave a TLS 1.2
floor. Lower versions (`TLSv1`, `TLSv1.1`) and `ANY` are refused: the floor
is TLS 1.2.

### Removed in 2.4.6

`ssl_prefer_server_ciphers`, and its older name `prefer_server_ciphers`, in
`general.ssl` or in a listener's own `ssl:`, stops the start. Go's TLS picks
the cipher suite itself and has no switch for the server's order, so the
setting cannot be honoured. Delete the line.

---

## `general.haproxy`

HAProxy PROXY protocol v1/v2. When `haproxy_protocol: true` is set on a service, the real client IP is extracted from the `PROXY` header. Connections from addresses outside `haproxy_trusted_networks` ignore the header (the TCP source IP is used instead).

<!-- @settings general.haproxy -->

```yaml
general:
  haproxy:
    timeout: 3
    haproxy_trusted_networks:
      - 127.0.0.1/32
      - 10.0.0.0/8
      - 172.16.0.0/12
```

Enable per-listener with `haproxy_protocol: true` in the service config. See [Services configuration](/architecture/services).

---

## `general.xclient`

SMTP XCLIENT command for trusted relay infrastructure. A relay behind which yarilo sits can pass the real client IP, hostname, and helo string via XCLIENT before the mail transaction begins.

Only a peer inside `trusted_nets` is believed. The same list decides who is told about XCLIENT at all: submission-login and lmtp-login list `XCLIENT` in their EHLO/LHLO reply only to such a peer. A peer outside it that sends XCLIENT anyway gets the same reply as a trusted one, and its address is not applied, so the reply does not reveal who is trusted.

**Supported XCLIENT attributes:** `ADDR`, `PORT`, `HELO`, `LOGIN`, `PROTO`, `SESSION`, `TTL`, `FORWARD`, plus the reference extensions `DESTADDR` (alias: `DESTIP`) and `DESTPORT` for the destination the client originally connected to (load-balancer awareness).

<!-- @settings general.xclient -->

Name your proxies' networks:

```yaml
general:
  xclient:
    trusted_nets:
      - 10.0.0.0/8
```

Enable per-listener with `xclient_protocol: true` in the service config. See [Services configuration](/architecture/services). A listener with `xclient_protocol: true` while `trusted_nets` is empty logs a warning at start: no forwarded address will be believed. The same applies to the JMAP backend's trust mode 2, which reads this list.

::: warning Upgrading
An installation that relied on the earlier default `127.0.0.1/32, 10.0.0.0/8` without writing it out now trusts nobody. A chart-rendered config writes the list explicitly, so it keeps what its values say.
:::

---

## `general.limits`

<!-- @settings general.limits -->

```yaml
general:
  limits:
    mail_max_userip_connections: 10
```

`yarilo-warden` counts the connections of one user from one address for each
protocol apart, as the reference does: a client may keep ten IMAP connections
and a JMAP push connection at once. A protocol's own
`mail_max_userip_connections` overrides the general one for that protocol,
and `0` lifts its limit. IMAP at 10 and JMAP at 4:

```yaml
general:
  limits:
    mail_max_userip_connections: 10
protocol:
  jmap:
    mail_max_userip_connections: 4
```

The IMAP, POP3, Submission and JMAP keys are listed with their protocols; LMTP and ManageSieve here:

<!-- @settings protocol.lmtp.mail_max_userip_connections protocol.managesieve.mail_max_userip_connections -->

### Per address and per user {#connection-limits-per-user}

Two limits hold one user's connections, both counted for each protocol apart:

| Limit | Counts | Set by | Guards against |
|:---|:---|:---|:---|
| `mail_max_userip_connections` | the user's connections from one IP | `general.limits`, `protocol.<name>`, or the user's userdb field | one client opening too many connections |
| `mail_max_user_connections` | the user's connections from every IP together | the user's userdb field only | one account used from many places at once, such as a leaked password |

A connection is refused as soon as either is reached. With
`mail_max_userip_connections=10` and `mail_max_user_connections=15` in a
user's userdb, that user may hold at most 10 IMAP connections from one
address, and at most 15 from all addresses together, even when each address
holds fewer than 10.

A userdb `mail_max_userip_connections` replaces the configured limit for that
user; `0` lifts it. Without a `mail_max_user_connections` field the user is
not capped across addresses. See
[Userdb / passdb extra fields](/auth/#userdb-passdb-extra-fields).

::: warning Upgrading
Before 2.4.6 one limit covered every protocol together. A client may now hold
up to the limit on each protocol, so the total from one address can be
several times the number set.
:::

---

## `general.startup_dial_retries`

<!-- @settings general.startup_dial_retries -->

```yaml
general:
  startup_dial_retries: 3
```

## `general.repeat_error_log_every`

<!-- @settings general.repeat_error_log_every -->

## `login.login_proxy_timeout`

Read by the IMAP, POP3, Submission and ManageSieve login proxies.

<!-- @settings login.login_proxy_timeout -->

```yaml
login:
  login_proxy_timeout: 30
```

If the director removes a backend while a login waits for the greeting of
that backend, the login proxy does not wait for `login_proxy_timeout`. It
asks the director for a backend again and logs in on the next backend. It
does this at most [`backend_reroutes`](#login.backend_reroutes) times, in
the same `login_proxy_timeout` from the start of the login. The login proxy
counts these logins in `yarilo_login_handshakes_backend_removed_total`, by
`protocol`.

## Waiting for the auth service

A login proxy greets a client with the mechanisms the auth service announces,
so it greets only while it holds a live connection to `yarilo-auth`. When the
service is down or restarting, a new connection gets no greeting yet: it waits
up to `login_greeting_timeout`, then gets the protocol's "unavailable" reply
and is closed. Clients already greeted get a temporary failure on login, as
before.

<!-- @settings login.login_greeting_timeout login.auth_handshake_poll_ms login.pre_auth_timeout -->

The proxy notices a restarted or crashed `yarilo-auth` at once. A node that
disappears without closing its connections, after a power or network loss, is
noticed by TCP keepalive within about 75 seconds; until then the proxy greets
and logins time out.

The number of connections waiting at once is bounded per process by the lower
of a quarter of the descriptor limit and an eighth of `GOMEMLIMIT`, at least
64. A connection past the bound gets the "unavailable" reply at once.

::: tip Balancers and monitoring
A login pod stays Ready while `yarilo-auth` is down, and a TCP health check
keeps passing: the port accepts connections. A check that reads the greeting
gets the "unavailable" reply after `login_greeting_timeout`. Watch
`yarilo_login_auth_waiting` (connections waiting now) and
`yarilo_login_auth_wait_refused_total` (connections turned away, by
`protocol` and `reason`: `timeout` or `bound`).
:::

## `login` transient retries

Read by the IMAP, POP3, Submission and ManageSieve login proxies.

<!-- @settings login.transient_retries login.transient_retry_backoff_ms login.transient_relogin_cap -->

## `login` bounds and paces

The time limits of a login proxy towards the client, the backend, the director and the warden, and the read of the preamble on the backend.

<!-- @settings login.client_gone_grace login.director_lookup_timeout login.director_reconnect_backoff_min login.director_reconnect_backoff_max login.kick_reconnect_delay_ms login.preamble_read_timeout login.backend_reroutes login.compress_guard_refresh_ms login.compress_quiet_ms login.compress_memory_share -->

## Startup waits

A process that starts while a dependency rolls waits for it instead of exiting into a restart loop. The wait applies at startup only; requests do not use it.

The connection to yarilo-locks has one more limit: after the startup wait ends, the last connection can take up to `locks_client_dial_timeout`.

<!-- @settings auth_service.auth_startup_wait locks_client.locks_client_startup_wait locks_client.locks_client_dial_timeout auth_service.startup_retry_delay_ms auth_service.dial_check_timeout -->

## Connections to yarilo-auth

How every process connects to yarilo-auth and how long it waits for it. Userdb
lookups from session processes reuse pooled connections.

<!-- @settings auth_client -->

## `internal_tls` session resumption

<!-- @settings internal_tls.session_cache_size internal_tls.session_cache_ttl -->

A negative value is refused at startup for every key above.
