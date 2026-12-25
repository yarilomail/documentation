---
title: "Postfix rate limits per mailbox (policyd)"
description: "policyd, a Postfix policy service, limits the mail each mailbox sends and receives in a time window: database limits, aliases, Redis counters, Helm chart."
---

# Sending and receiving limits with policyd

[policyd](https://github.com/yarilomail/policyd) is a Postfix policy service
for yarilo. It limits the number of recipients that a mailbox sends to, and
the number of messages that a mailbox receives, in one time window.

## Where it runs

policyd is a service of its own. Two relays of
[yarilo-postfix](https://github.com/yarilomail/yarilo-postfix) send their
policy requests to it:

- **relay-mta, sending.** The relay asks at `RCPT TO` and at the end of the
  message. policyd counts the recipients of the mailbox that logged in
  (`sasl_username`).
- **relay-mx, receiving.** The relay asks at `RCPT TO`, after
  `reject_unlisted_recipient`. policyd counts one message on the mailbox
  that the recipient goes to.

policyd does not count these messages:

- the mail that Sieve sends;
- on the receiving side, the mail between two mailboxes of the installation,
  because relay-mta delivers it to LMTP;
- the mail from a trusted client of relay-mx;
- the mail of a mailbox that is outside the limits.

A trusted client of relay-mx is a client in its `mynetworks`.
`permit_mynetworks` is the first item of its recipient restrictions, thus
the policy request does not occur. In yarilo-postfix, `mail.mynetworks` is
`127.0.0.0/8` by default. The XCLIENT listener and the PROXY listener of
relay-mx give the address of the real client. Thus policyd counts that mail
as mail from that client.

## Counting window

A window starts at the first message of a mailbox in one direction. It
stops `limit_window` later, 60 minutes by default. The next message after
that starts a new window from zero. The time of day has no effect: a
mailbox cannot send its full limit at 10:59 and again at 11:00.

On the sending side, policyd examines the count at `RCPT TO`. If the count
is at the limit, it refuses that recipient. At the end of the message, it
adds the number of recipients. If the new count is more than the limit, it
refuses the full message and does not keep the addition.

On the receiving side, policyd adds 1 at `RCPT TO`. If the new count is more
than the limit, it refuses that recipient. A recipient that policyd counted
at `RCPT TO` stays in the count if Postfix refuses the message later.

A refusal is a temporary error: `450 4.7.1` and the text of
`send_refused_action` or `receive_refused_action`. The client can send the
message again when the window stops.

## Limits of a mailbox

The limit of a mailbox comes from the first of these levels that has a
value:

1. the mailbox limit in the user database;
2. the domain limit in the user database;
3. the global limit: `send_limit` (300) or `receive_limit` (1000).

A value of `0` at a level means no limit. policyd uses the global limit when
it does not use a user database.

To read the limits from the user database, set `sql_driver` (`mysql`,
`postgres` or `sqlite`), `sql_dsn` and `limits_sql_query`. The query must
return one row with these columns:

| Column | Meaning |
|:---|:---|
| `policyd_enabled` | `0` puts the mailbox outside the limits |
| `policyd_send_mailbox`, `policyd_receive_mailbox` | the mailbox limits |
| `policyd_send_domain`, `policyd_receive_domain` | the domain limits |
| `policyd_send_blocked` | optional: a number that is not `0` blocks all sending of the mailbox |

In the query, `%s` is the address and `%d` is its domain. policyd sends
both as bound parameters, not as text of the query. A `NULL` value, no row,
or a query that fails gives the next level. policyd keeps the answers for
`sql_cache_ttl`. Use a database user that can only read.

## Block the sending of a mailbox

To stop all sending of one mailbox, return `policyd_send_blocked` from
`limits_sql_query`. If the column is absent, `NULL` or `0`, the mailbox can
send. Any other number blocks it. The block does not lock the mailbox: the
mailbox can log in and receive mail.

- A blocked mailbox gets `send_blocked_action` at `RCPT TO` and at the end
  of the message. The default is `554 5.7.1 Sending is disabled for this
  mailbox, contact the administrator`.
- policyd does this check first, before the limits and before Redis. Thus
  the block stays in effect when Redis does not answer. The block applies
  also when `policyd_enabled` is `0`.
- The answer comes through the same cache as the limits. A block, and the
  removal of a block, take effect on each pod in `sql_cache_ttl` at most.
  When the user database does not answer, policyd uses the last answer that
  it has.
- The block applies to all mail that goes through relay-mta, from
  Submission and from JMAP. Mail that Sieve sends (a vacation reply, a
  redirect) does not go through policyd, so the block does not stop it.

## Aliases

On the receiving side, policyd counts a recipient on its mailbox, not on the
address in `RCPT TO`. It finds the mailbox with `alias_sql_query`, the
alias query of relay-mx. Thus a message to an alias and a message to a
catch-all address count on the mailbox that gets the message.

Set the query in the same order as relay-mx:

1. the alias row of the address;
2. if there is no alias row, the mailbox of the address;
3. if there is no mailbox, the catch-all row of the domain.

policyd follows an alias to an alias for `alias_max_hops` steps. If the
alias table gives a loop, more steps than `alias_max_hops` or more than one
mailbox, the global limit applies to the address. If the alias query fails and policyd
has no earlier answer, it does not count the recipient.

`recipient_delimiter` removes the extension of a local part (`user+tag`).
Set it to the value of relay-mx.

::: warning
An installation with a catch-all row must set `alias_sql_query`. Without
it, policyd counts each address on its own, and one sender can use the
catch-all domain to send more than the limit to one mailbox.
:::

## When Redis does not answer

The counters are in Redis, under `key_prefix`. Each Redis operation stops
after `redis_op_timeout`. If an operation fails, the action of
`on_redis_error` applies:

- `dunno` (default) lets the mail through;
- `defer` refuses the mail for now with `defer_action`.

After a Redis failure, a pod does not send operations to Redis for
`redis_retry_after` (10 seconds). The requests in that time get the action
of `on_redis_error` immediately. Then one request tries Redis again. If
Redis answers, the requests use Redis again.

## Log

The log is JSON on standard output: one object for each line, with `time`,
`level` and `msg`. The lines of the Redis client library have the same
format. `log_level` sets the lowest level that policyd writes: `debug`,
`info` (default), `warn` or `error`.

- **INFO:** each refusal by a limit, each request of a blocked mailbox,
  and a new Redis master. When Redis
  answers again after a failure, policyd writes one INFO line.
- **Debug:** one line for each other decision of policyd.
- **ERROR:** a failure of Redis or of the user database, one line in
  `error_log_interval` (60 seconds) at most.

A decision line has the message `policyd: decision`. It shows the
direction, the Postfix state, the result, the counted mailbox, the
recipient, the login, the client address, the queue ID and the request ID.
If policyd knows the limit, the line shows the limit and its level. If
Redis answered, the line also shows the count, the number of messages that
are left, and the end of the window.

## Administration

The admin port (`12342`) serves [`yarctl policyd` for the limits and the
counter of a mailbox](/operations/yarilo_admin#policyd): the limits and
their level, the count, the state, and a reset of the counter. The port
uses mTLS and a bearer token. The client certificate must come from the CA
of yarilo and have a role in `admin_tls_roles`.

## Postfix configuration

yarilo-postfix adds the hooks when you set `mta.policyd.addr` and
`mx.policyd.addr` to `host:port`, for example `policyd:12341`. On
relay-mta, in `smtpd_recipient_restrictions` and
`smtpd_end_of_data_restrictions`:

```
check_policy_service { inet:policyd:12341, timeout=10s,
    default_action=DUNNO, policy_context=send }
```

On relay-mx, the last item of `smtpd_recipient_restrictions`:

```
check_policy_service { inet:policyd:12341, timeout=10s,
    default_action=DUNNO, policy_context=receive }
```

`policy_context` tells policyd the direction. `default_action=DUNNO` lets
the mail through when policyd does not answer in 10 seconds.

## Installing the chart

The chart is in the GitHub container registry, with a cosign signature.
Install the published chart, not a clone of the repository:

```sh
helm upgrade --install policyd oci://ghcr.io/yarilomail/charts/policyd \
  --version <version> -n mail -f values.yaml
```

Your `values.yaml` must set these keys:

- `config.redis_addr`, and `redis.passwordSecret` if Redis has a password;
- `admin.tls.serverName`, the name that `yarctl` expects;
- one source of the admin certificate: `admin.tls.secretName`,
  `admin.tls.certManager` or `admin.tls.caSecretName`.

The image is `docker.io/0kaba0/policyd` with the tag of the chart version.
The chart writes `policyd.yaml` from `config`. A password or a DSN comes
from a Secret: `redis.passwordSecret`, `redis.sentinelPasswordSecret` and
`sql.dsnSecret`.

Verify the signature of the chart:

```sh
cosign verify ghcr.io/yarilomail/charts/policyd:<version> \
  --certificate-identity https://github.com/yarilomail/policyd/.github/workflows/ci.yaml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

The policy protocol has no authentication. With `networkPolicy.enabled`,
`networkPolicy.policydFrom` must name the relay pods, and
`networkPolicy.adminFrom` names the clients of the admin port.

::: warning
A NetworkPolicy has an effect only with a CNI that enforces it, such as
Calico, Cilium, or the kube-router of k3s. With flannel alone, Kubernetes
accepts it and ignores it.
:::

## Settings

The chart puts these keys under `config`. A key that policyd does not know
stops the start.

| Key | Default |
|:---|:---|
| `send_limit`, `receive_limit` | `300`, `1000`; `0` is no limit |
| `limit_window` | `60m` |
| `key_prefix` | `yarilo:policyd:`; ends in `:` |
| `redis_addr` | none, required (`redis://host:port/db`) |
| `sentinel_addrs`, `sentinel_master`, `sentinel_user` | none |
| `redis_op_timeout` | `2s` |
| `redis_retry_after` | `10s` |
| `on_redis_error`, `defer_action` | `dunno`, `451 4.3.0 Rate limit service unavailable` |
| `send_refused_action`, `receive_refused_action` | `450 4.7.1` and a text |
| `send_blocked_action` | `554 5.7.1 Sending is disabled for this mailbox, contact the administrator`; a 4xx or a 5xx code, one line |
| `sql_driver`, `sql_dsn` | none; both or none |
| `limits_sql_query`, `alias_sql_query` | none |
| `sql_timeout`, `sql_cache_ttl`, `sql_max_conns` | `2s`, `60s`, `10` |
| `alias_max_hops`, `recipient_delimiter` | `5`, none |
| `request_max_bytes`, `request_max_attributes` | `65536`, `100` |
| `conn_idle_timeout`, `conn_max`, `shutdown_drain` | `330s`, `1024`, `10s` |
| `admin_tls_roles`, `admin_read_header_timeout` | `[admin, policyd]`, `10s` |
| `metrics_read_header_timeout` | `10s` |
| `error_log_interval`, `log_level` | `60s`, `info` |

## Readiness and metrics

`/readyz` answers 200 when the policy port is open. policyd does not wait
for Redis: without Redis, a request gets the action of `on_redis_error`.
`/healthz` and `/metrics` are on the same port, `8081`.

| Metric | Meaning |
|:---|:---|
| `yarilo_policyd_requests_total{direction,state,result}` | requests: `allowed`, `refused`, `blocked`, `exempt`, `unlimited`, `error`, `unauthenticated`, `misconfigured` |
| `yarilo_policyd_refusals_total{direction,level}` | refusals, by the level of the limit |
| `yarilo_policyd_backend_errors_total{backend}` | calls to `redis` or `sql` that failed |
| `yarilo_policyd_redis_skipped_total` | requests that got `on_redis_error` without a call to Redis |
| `yarilo_policyd_sql_cache_total{result}` | limit lookups: `hit` or `miss` |
| `yarilo_policyd_request_duration_seconds{direction}` | time to answer one request |
| `yarilo_policyd_conn_open`, `yarilo_policyd_conn_refused_total` | open policy connections, and connections closed at `conn_max` |
