---
title: "yarctl: the mail server administration CLI"
description: "yarctl, the unified operator CLI for yarilo: user and mailbox management, mailbox index tools, quota, director inspection and other admin commands."
---

# yarctl

Unified operator CLI for yarilo. Four top-level planes:

| Plane | Talks to | What |
|:---|:---|:---|
| `director` | `yarilo-director` `:9103` | ring, backends, per-user routing |
| `backend` | `yarilo-backend-api` `:9105` | per-account storage state: dict, acl, quota, folder, user, index, mdbox, subscriptions, specialuse, sieve, metadata, mailbox, who, sessions, fts, warden |
| `auth` | `yarilo-backend-api` `:9105`, which passes the request to `yarilo-auth` | password tests, passdb lookup, auth cache status and flush; SCRAM verifiers are derived locally |
| `policyd` | `yarilo-policyd` admin port `:12342` | limits, use and state of a mailbox, counter reset, counters of the service |

The `director` and `backend` planes speak JSON over HTTP with Bearer-token auth; an IP allow-list can be added on top. The director API is always plain HTTP. The backend API serves HTTPS when internal TLS is on; the chart then sets `YARILO_ADMIN_TLS_*` for `yarctl`, and the `--tls-*` flags do the same by hand. See [Director API](/architecture/director_api) and [Backend API](/architecture/backend_api) for the wire references.

---

## Quick start

```sh
# exec into the director pod
kubectl exec -it <director-pod> -- yarctl director status

# or from outside the cluster (set URL + token explicitly)
yarctl --url http://10.0.0.1:9103 --token <token> director status
```

---

## Configuration

The chart sets the environment in every pod that carries `yarctl`, so no flags are needed there. What a pod can reach depends on its type:

- The director pod has no `YARILO_ADMIN_TYPE`, so every plane is available.
- Backend, `yarilo-backend-api` and login pods set `YARILO_ADMIN_TYPE=backend`. There the `backend` prefix is implicit, and `yarctl director …` is refused.
- `yarctl policyd …` is accepted in every pod. The chart sets its URL and token in the `yarilo-backend-api` container only, from `components.backendAPI.policyd` (see [`policyd`](#policyd)).

The variables:

| Variable | Default | Description |
|:---|:---|:---|
| `YARILO_ADMIN_URL` | `http://localhost:9103` | Director API base URL (used by `director` subcommand) |
| `YARILO_ADMIN_TOKEN` | - | Director Bearer token (fallback: `DIRECTOR_API_TOKEN`) |
| `YARILO_BACKEND_API_URL` | `http://localhost:9105` | Backend API base URL (used by `backend <service>` subcommands) |
| `YARILO_BACKEND_API_TOKEN` | - | Backend API Bearer token (fallback: `BACKEND_API_TOKEN`) |
| `YARILO_BACKEND_API_PORT` | `9105` | Backend API port on the pod a per-user operation is routed to |
| `YARILO_ADMIN_ROUTE_BY_USER` | `auto` | Route per-user backend operations to the user's pod through a director `LOOKUP` |
| `YARILO_POLICYD_URL` | `https://localhost:12342` | `yarilo-policyd` admin port base URL (used by `policyd` subcommands) |
| `YARILO_POLICYD_TOKEN` | - | `yarilo-policyd` admin Bearer token |
| `YARILO_ADMIN_TYPE` | - | `backend`, `director`, `auth` or `policyd`: the plane this container serves; the plane word becomes optional |
| `YARILO_API_URL`, `YARILO_API_TOKEN` | - | URL and token for the plane named by `YARILO_ADMIN_TYPE`; override the plane-specific variables |
| `YARILO_ADMIN_TLS_CERT`, `_KEY`, `_CA`, `_SERVER_NAME` | - | Client certificate, key, CA and server name for HTTPS to the backend API |

With `YARILO_ADMIN_ROUTE_BY_USER=auto`, routing is on when a director URL is configured, through `YARILO_ADMIN_URL` or `--url`. Each per-user backend command then goes to the pod that owns the user, so it never becomes a second writer of that user's index. With no director URL, every command goes to `--backend-url`.

To read the auto-generated tokens from outside the pod:

```sh
kubectl get secret yarilo-director-api-token -o jsonpath='{.data.token}' | base64 -d
kubectl get secret yarilo-backend-api-token   -o jsonpath='{.data.token}' | base64 -d
```

---

## Global flags

```
yarctl [--url URL] [--token TOKEN] \
             [--backend-url URL] [--backend-token TOKEN] \
             <resource> <action> [args...]
```

Global flags (`-O`, `--url`, `--token`, `--backend-url`, `--backend-token`, …)
are **position-independent** - they may appear before the plane, between the
plane and the command, or trailing. All of these are equivalent:

```sh
yarctl -O json director ring status
yarctl director ring status -O json
yarctl director -O json ring status
```

| Flag | Default | Used by | Description |
|:---|:---|:---|:---|
| `--url` | `$YARILO_ADMIN_URL` or `http://localhost:9103` | `director` | Director API base URL |
| `--token` | `$YARILO_ADMIN_TOKEN` or `$DIRECTOR_API_TOKEN` | `director` | Director Bearer token |
| `--backend-url` | `$YARILO_BACKEND_API_URL` or `http://localhost:9105` | `backend <service>`, `auth cache` | Backend API base URL |
| `--backend-token` | `$YARILO_BACKEND_API_TOKEN` or `$BACKEND_API_TOKEN` | `backend <service>`, `auth cache` | Backend API Bearer token |
| `--backend-port` | `$YARILO_BACKEND_API_PORT` or `9105` | `backend <service>` | Backend API port when routing by user |
| `--route-by-user` | `$YARILO_ADMIN_ROUTE_BY_USER` or `auto` | `backend <service>` | `auto`, `on` or `off` |
| `--policyd-url` | `$YARILO_POLICYD_URL` or `https://localhost:12342` | `policyd` | `yarilo-policyd` admin port base URL |
| `--policyd-token` | `$YARILO_POLICYD_TOKEN` | `policyd` | `yarilo-policyd` admin Bearer token; give it with the variable, because an argument shows in the process list and the shell history |
| `--tls-cert`, `--tls-key`, `--tls-ca`, `--tls-server-name` | `$YARILO_ADMIN_TLS_*` | `backend <service>`, `auth cache`, `policyd` | HTTPS to the backend API and to the `yarilo-policyd` admin port |
| `-O` | `human` | all | `human` or `json`; see [Output](#output) |

The two URLs are separate by design: director-plane ops (ring,
backends, users, peers) live on `yarilo-director:9103`; backend-plane
ops (dict / acl / quota / folder / user / mailbox) live on
`yarilo-backend-api:9105`. Each binary holds the state its plane
exposes - director state lives in director's process; backend state
(NFS + dicts) lives on backend pods.

---

## Command index

Every family the tool exposes, and where each is documented. The tool's own
usage text is checked against its dispatcher by a test in the repository, and
this index is written from that usage - so a family the tool announces is a
family this page can list. Nothing checks the page itself: a row missing here
is a gap, not a build failure. `yarctl` is
organised as **planes** - `director`, `backend`, `auth` - with a few shorthands
that skip the prefix.

| Family | What it manages | Documented |
|:---|:---|:---|
| `director` | ring, backends, per-user routing | [below](#director-status) |
| `backend dict` | key-value store operations | [below](#backend-dict) |
| `backend acl` | RFC 4314 access control | [below](#backend-acl) |
| `backend quota` | RFC 9208 counters and clones | [below](#backend-quota) |
| `backend folder` | listing, GUIDs, repair, create/rename/delete | [below](#backend-folder) |
| `backend autoexpunge` | the folders' expunge rules, run for named users or all | [below](#backend-autoexpunge) |
| `backend user` | userdb queries, per-folder usage, enumeration | [below](#backend-user) |
| `backend index` | index dump, rebuild, fold, cache purge | [below](#backend-index) |
| `backend mdbox` | map purge, alt-storage moves | [below](#backend-mdbox) |
| `backend subscriptions` | IMAP SUBSCRIBE state | [below](#backend-subscriptions) |
| `backend specialuse` | RFC 6154 special-use attributes | [below](#backend-specialuse) |
| `backend sieve` | a user's Sieve scripts: list, read, write, delete, activate | [below](#backend-sieve) |
| `backend metadata` | RFC 5464 annotations | [below](#backend-metadata) |
| `backend mailbox` | message retrieval - the content of a stored message | [below](#backend-mailbox) |
| `backend who` | active sessions | [below](#backend-who) |
| `backend sessions` | kick a session by id | [below](#backend-sessions) |
| `backend fts` | search index status, rescan, optimize, lookup | [below](#backend-fts) |
| `backend crypt` | mail encryption at rest: status, re-encryption, keys | [below](#backend-crypt) |
| `auth` | auth-cache flush, SCRAM verifier generation | [below](#auth) |
| `backend warden` | connection accounting dump | [below](#warden) |
| `policyd` | send and receive limits of a mailbox, counter reset, counters | [below](#policyd) |
| `wait` | block until endpoints answer | [below](#wait) |
| `config` | the configuration a process receives; a check without a start | [below](#config) |

Four families answer without the plane prefix: `user` and `warden` are shorthands for their `backend` equivalents, and `wait` and `config` belong to no plane. `subs` is an alias for `subscriptions` inside the `backend` plane. With `YARILO_ADMIN_TYPE=backend`, every backend family answers without the prefix.

Run any family with no command to get its usage; the text there is the same one
this page documents.

## Commands

### `director status`

Every backend in the ring, with its tag, state, weight and session count. Ring membership is under [`director ring status`](#director-ring-status).

```sh
yarctl director status
```

---

### `director dump`

Full state as JSON: backends, user→backend assignments, ring members and session records. See [Director API](/architecture/director_api#get-api-director-dump) for the fields.

```sh
yarctl director dump
```

---

### `director map`

Show user→backend assignments. Without `--user` it lists every assignment. With `--user` it reads that user's stored assignment, or reports `"pinned": false`, and changes nothing.

```sh
yarctl director map
yarctl director map --user alice@example.com
```

---

### `director backends list`

List all backends in the ring.

```sh
yarctl director backends list
```

---

### `director backends add`

Add a backend to the ring.

```sh
yarctl director backends add <ip> --port <port> [--tag <tag>] [--vhosts <n>]
```

```sh
yarctl director backends add 10.0.0.3 --port 993 --tag ssd
yarctl director backends add 10.0.0.4 --port 993 --tag ssd --vhosts 200
```

---

### `director backends remove`

Remove a backend from the ring.

```sh
yarctl director backends remove <ip>
```

```sh
yarctl director backends remove 10.0.0.3
```

---

### `director backends update`

Update the virtual node weight of a backend.

```sh
yarctl director backends update <ip> --vhosts <n>
```

```sh
yarctl director backends update 10.0.0.3 --vhosts 200
```

---

### `director backends up`

Mark a backend as up (resumes routing to it).

```sh
yarctl director backends up <ip>
```

---

### `director backends down`

Mark a backend as down: new logins stop routing to it, existing sessions continue.

```sh
yarctl director backends down <ip>
```

---

### `director backends flush`

Evacuate a backend, or every backend with `all`: its users are kicked and re-route to the surviving backends.

```sh
yarctl director backends flush <ip|all> [--force] [--max-parallel N]
```

By default this is a graceful drain that moves at most `max_parallel_moves` users at a time. `--force` kicks every session at once. `--max-parallel` sets the window for this run.

```sh
yarctl director backends flush 10.0.0.3
yarctl director backends flush all --force
```

---

### `director users move`

Assign a user to a specific backend and kick the user's sessions on the old one. The assignment is a sticky pin that expires after `user_expire` like any other.

```sh
yarctl director users move <user> --backend <ip:port>
yarctl director users move <user> --ip <ip> --port <port>
```

```sh
yarctl director users move alice@example.com --backend 10.0.0.1:993
```

---

### `director users kick`

Kick a user: the sticky assignment is cleared and every session of the user ends, after `user_kick_delay` (default 2 s).

```sh
yarctl director users kick <user>
```

```sh
yarctl director users kick alice@example.com
```

---

### `director domains list`

With `assignment_policy: domain`, show the domain placements one director holds: each domain, its backend, the seconds left before it lapses, and the director that made the placement with its sequence number. Every director keeps its own copy, so the output starts with the name and ring address of the director that answered. To compare the copies, run it against each director.

```sh
yarctl director domains list
```

```text
director yarilo-director-7d56c59ff8-2bl8b (10.1.114.30:9090)
DOMAIN                           BACKEND                  EXPIRES    PLACED BY
example.com                      10.0.0.2:0               871s       10.1.114.31:9090 #42
```

A domain in use is kept on every director: sessions keep their domain's placement, and lookups that open no session, such as LMTP deliveries and JMAP requests, spread it again around the ring every half of `director_domain_expire`. A domain lapses one `director_domain_expire` after its last use.

---

### `director domains move`

With `assignment_policy: domain`, move a domain to another backend of its tag and kick the domain's sessions on the old one. The backend is named by its IP. Users of the domain without a live session follow at their next login: their sticky entries are not trusted once they no longer name the domain's backend.

```sh
yarctl director domains move <domain> <backend-ip>
```

```sh
yarctl director domains move example.com 10.0.0.2
```

---

### `director ring status`

Show the ring topology **as the queried replica sees it** (ring membership is
per-replica, so this is one replica's own view). For every member it prints the
computed left/right neighbors in `(ip,port)` order, and for this replica's
direct neighbors the live edge - role (`left`/`right`, or `both` at N=2 where a
single connection serves both directions), state (`connected`/`reconnecting`)
and uptime. It also prints each member's dedup watermark (highest `seq`
processed from that origin; `-` when none has been heard) and any tombstones
(members known dead on this replica, with the tombstone age).

```sh
yarctl director ring status
```

```
ring status: 3 directors (self 10.0.0.2:9102, backend-set 1a2b3c4d)
IDX  ADDR              LEFT | RIGHT                       LINK                  SEQ
0    10.0.0.1:9102     10.0.0.3:9102 | 10.0.0.2:9102      left connected 4m12s  41
1  * 10.0.0.2:9102     10.0.0.1:9102 | 10.0.0.3:9102      (self)                42
2    10.0.0.3:9102     10.0.0.2:9102 | 10.0.0.1:9102      right connected 4m12s 40
```

`backend-set` is a hash of this replica's routing backend set; replicas that agree on routing print the same value.

Use `-O json` for the structured object (`schemaVersion`, `self`, `size`,
`members[]`, `tombstones[]`, `backendSetHash`) - suitable for programmatic topology assertions.

#### Cross-replica view

Because ring membership is per-replica, `--all` makes the queried director
aggregate every replica's own view server-side (one authorized fan-out to
peers' admin APIs) and returns a matrix plus a `healthy` verdict:

```sh
yarctl director ring status --all
```

```
ring topology: UNHEALTHY (3 replicas, 1 issue)
REPLICA           REACHABLE  SIZE  BACKEND-SET  SELF-NEIGHBORS (L | R)
10.0.0.1:9102     yes        3     1a2b3c4d     10.0.0.3:9102 | 10.0.0.2:9102
10.0.0.2:9102     yes        3     1a2b3c4d     10.0.0.1:9102 | 10.0.0.3:9102
10.0.0.3:9102     no         -     -            -
issues:
  [error] peer-unreachable: 10.0.0.3:9102 is in membership but its view could not be collected
assumptions:
  - peer API endpoints derived as <ring-ip>:9103 - assumes uniform api.listen across replicas
  - admin API is plain HTTP guarded by Bearer token + api.allowed_nets; fan-out source is a director pod IP
```

The verdict flips to `UNHEALTHY` on `error`-severity issues - `peer-unreachable`
(a member whose view could not be collected - never reported as healthy),
`view-size-mismatch`, `backend-set-divergence` (replicas hashing their routing
backend set differently), `asymmetric-edge` (A.right=B but B does not see A as its
left), and `tombstone-divergence`. `seq-lag` is `warn`-only and does **not**
fail the verdict (watermarks legitimately differ during activity). `-O json`
returns `{schemaVersion, healthy, issues[], replicas[], assumptions[]}`.

**Precondition:** the fan-out derives each peer's API endpoint from its ring IP
plus this replica's `api.listen` port, so all directors must share the same
`api.listen` (true for a Helm release sharing one ConfigMap), and `api.allowed_nets`
(if set) must include the director pod CIDR.

---

### `director ring add` and `director ring remove`

Both fail with `410 Gone` and print why: ring membership is self-organizing. A director joins through its `director_service.peers` seed, and a dead member is removed by its neighbors. See [Ring formation](/architecture/director#ring-formation).


---

## Backend plane

Everything under `yarctl backend <service>` talks to `yarilo-backend-api`
(default `http://localhost:9105`, or `$YARILO_BACKEND_API_URL`). Override per
invocation with `--backend-url` and `--backend-token`.

Commands that name a mailbox take `--namespace NS` (default `personal`). A
command that writes says so in its **Effect** line; the rest only read.

### `backend dict`

Direct access to the key-value stores the server keeps its non-mail state in -
quota counters, metadata annotations, ACL indexes. An escape hatch for
inspection and repair, not a routine tool: writing here bypasses the code that
normally maintains these rows.

```
yarctl backend dict drivers
yarctl backend dict exists NAME
yarctl backend dict lookup [op-flags] NAME KEY
yarctl backend dict iterate [--recurse] [--no-value] [--exact] [--sort-key] [--sort-value] NAME PATH
yarctl backend dict set [--value-stdin] [op-flags] NAME KEY [VALUE]
yarctl backend dict unset [op-flags] NAME KEY
yarctl backend dict atomic-inc [op-flags] NAME KEY DELTA
yarctl backend dict expire-scan NAME
yarctl backend dict commit-batch [op-flags] NAME
```

`NAME` is a configured dict (`metadata`, `quota`, …); `exists` answers whether
it resolves. Op-flags carry the identity a dict operation runs under:
`--user USER`, `--home DIR`, `--expire-secs N` (default TTL for writes).

`iterate` streams NDJSON, so it is safe over a large prefix.
`commit-batch` reads a TAB-delimited script from stdin -
`set\tKEY\tBASE64`, `unset\tKEY`, `atomic-inc\tKEY\tDELTA` - and applies it
as one batch.

```sh
yarctl backend dict lookup metadata priv/box/abc123/comment
yarctl backend dict iterate --recurse --sort-key metadata priv/
yarctl backend dict atomic-inc quota priv/quota/storage 1024
```

**Effect:** `set`, `unset`, `atomic-inc`, `expire-scan` and `commit-batch`
write; `expire-scan` drops rows whose TTL has passed. The rest read.

### `backend acl`

Access control on mailboxes (RFC 4314), including the namespace-wide index that
lists every entry a user has.

```
yarctl backend acl list   <user>
yarctl backend acl get    <user> <mailbox>
yarctl backend acl get    --root <user>
yarctl backend acl set    <user> <mailbox> <identifier> <rights>
yarctl backend acl set    --root <user> <identifier> <rights>
yarctl backend acl delete <user> <mailbox> [<identifier>]        # alias: rm
yarctl backend acl delete --root <user> [<identifier>]
yarctl backend acl rebuild     <user> [<folder> ...] [--all] [--dry-run]
yarctl backend acl materialise <user> <folder> [<folder> ...] [--apply]   # alias: materialize
yarctl backend acl registry list    <user>
yarctl backend acl registry rebuild <user> --namespace NS
```

`--root` targets the namespace root rather than a mailbox. An identifier
prefixed with `-` is a **negative** entry (rights subtracted). `set` upserts one
entry, replacing any existing line for the same identifier; `delete` without an
identifier drops the whole file.

```sh
yarctl backend acl set alice@example.com Shared/Team bob@example.com lrsw
yarctl backend acl get alice@example.com Shared/Team
```

`rebuild` reseeds the per-user ACL index from the ACL files: a folder list merges into the index, `--all` replaces it. `materialise` and the `registry` commands are covered in [Owner and shared namespaces](/storage/owner_shared_ns) and [Backend API](/architecture/backend_api).

**Effect:** `set` and `delete` rewrite the mailbox's ACL file and the index. `rebuild` without `--dry-run`, `materialise --apply` and `registry rebuild` write.

### `backend quota`

Quota counters (RFC 9208) as the server computes them from the index.

```
yarctl backend quota show   <user>
yarctl backend quota recalc <user> [--namespace NS]
yarctl backend quota clone list
yarctl backend quota clone get <backend> <user>
```

`show` reports usage and limits: storage in KiB and message count, each with a percentage. Limits come from the user's `quota_rule` in userdb when `backend_api.auth_master_addr` is configured; an unlimited value prints as `-1` with a percentage of `0`.
`recalc` rescans every folder and rewrites the counters, which is the repair for
a counter that has drifted. `clone` inspects a configured mirror; the mirror is
advisory and `show` remains authoritative.

```sh
yarctl backend quota show alice@example.com
yarctl backend quota recalc alice@example.com
```

**Effect:** `recalc` rewrites the stored counters. The rest read.

### `backend folder`

Mailbox-level operations: listing, identity, sizes, repair, and the create /
rename / delete trio.

```
yarctl backend folder list    <user> [--namespace NS]
yarctl backend folder info    <user> <folder> [--namespace NS]
yarctl backend folder guid    <user> <folder> [--namespace NS]
yarctl backend folder stats   <user> <folder> [--namespace NS]
yarctl backend folder repair  <user> <folder> [--namespace NS]
yarctl backend folder create  <user> <folder> [--namespace NS] [--special-use ATTR]
yarctl backend folder delete  <user> <folder> [--namespace NS]   # alias: rm
yarctl backend folder rename  <user> <old> <new> [--namespace NS] # alias: mv
yarctl backend folder expunge <user> <folder> [--namespace NS] [--uids 1,2,3]
```

`guid` prints the rename-stable identifier - the one `MAILBOXID` reports and
the one a Sieve script targets with `fileinto :mailboxid`. `stats` is `info`
plus on-disk totals. `repair` rebuilds the folder's index from what is on disk
and compacts its log.

`--special-use` on `create` is personal-namespace only (RFC 6154). `rename`
does not support INBOX. `expunge` without `--uids` drops every message flagged
`\Deleted` in the folder.

```sh
yarctl backend folder list alice@example.com
yarctl backend folder guid alice@example.com Archive
yarctl backend folder expunge alice@example.com Trash
```

**Effect:** `repair`, `create`, `delete`, `rename` and `expunge` write; `delete`
also removes the folder's ACL state. The rest read.

### `backend autoexpunge`

Runs the folders' [expunge rules](/storage/namespace#expunge-rules) for the
users named, every user a mask matches, or every user the userdb lists.

```
yarctl backend autoexpunge run <user|mask>...
yarctl backend autoexpunge run --all
```

A session's end and a delivery already run the rules for their user. This
command is for mailboxes that nobody logs in to and nothing is delivered to,
run from cron or from the chart's CronJob. A mask and `--all` need a userdb
that lists its users.

It prints one line per user:

```
alice@example.com: 12 expunged: Trash 9 (count 0, age 9), Junk 3 (count 0, age 3)
bob@example.com: nothing to expunge
carol@example.com: no folder has an expunge rule
dave@example.com: no mail home yet, nothing to expunge
erin@example.com: another process is running the rules for this user
```

A folder outside the personal namespace is named with its namespace before
a colon, `<namespace>:<folder>`. With `-O json`, each user's answer is printed as the API
returns it. The exit status is `1` when any user failed, a folder's error
included, and the last line says how many: `2 of 40 users failed`.

**Effect:** removes messages, as the rules say.

### `backend user`

What the server knows about an account, the creation of its mailbox structure, and its welcome message.

```
yarctl backend user info    <user|mask> ... [--field F]
yarctl backend user create  <user>
yarctl backend user welcome <user>
yarctl backend user usage   <user>
yarctl backend user iterate                                       # alias: list
```

`info` prints the username, the resolved home, the effective mail and INBOX paths, the configured namespaces and - when `backend_api.auth_master_addr` points at `yarilo-auth` - the userdb block. An account userdb does not know prints `user not found`; a userdb that cannot be reached fails the command with `503`. That distinction is the useful part when an account behaves as though it does not exist. A name with `*` or `?` is a mask over the users `iterate` lists, and `info` answers each that matches. `--field home` prints only that value, one line per user, from the answer or from its userdb block.

`create` makes the mailbox structure of an account the userdb knows, before its first login or delivery: the storage tree and the INBOX index entry. It fails with `409` when INBOX is already there, `404` for an account the userdb does not know (nothing is written), and `503` when the userdb or the lock does not answer. Two runs at once make the structure once; the other is told it is there. It holds a lock on the account for `backend_api.user_lock_ttl` and a second run waits `backend_api.user_lock_wait` for it. A login or a delivery makes the same structure on its own, so the command is needed only to have it ready in advance.

`welcome` puts the welcome message into the account's INBOX, once. The account needs its structure first: without it the command fails with `409` and names `user create`. It answers the UID the message got. A second run fails with `409` (`already welcomed`), `404` is an account the userdb does not know, and `412` means no welcome text is configured. A message the quota refuses fails with `507` and can be sent again once there is room. The text is the account's domain's, else `default`; see [`backend welcome`](#backend-welcome). Whom the server welcomed is kept in the account's metadata store, so a run that failed halfway is safe to repeat: it finds a message an earlier run saved, by its Message-ID, and does not save a second one. It holds the same account lock as `create`.

`usage` gives per-folder message and byte totals across every namespace.
`iterate` enumerates every username the userdb backend can list, and answers
`503` when no auth address is configured - enumeration is a userdb capability,
not a local one.

```sh
yarctl backend user info alice@example.com
yarctl backend user create alice@example.com
yarctl backend user welcome alice@example.com
yarctl backend user usage alice@example.com
```

**Effect:** `create` and `welcome` write; `info`, `usage` and `iterate` read.

### `backend welcome`

The texts `backend user welcome` sends, as the server reads them.

```
yarctl backend welcome template list
yarctl backend welcome template get <domain|default>
```

`list` names the texts there are: `default` and each domain with its own. `get` prints one as stored, with `%u`, `%n` and `%d` not yet filled. It fails with `404` for a name that has no text, and with `412` when the welcome is not configured.

A text is a whole message, headers, a blank line and the body. `From` and `Subject` are yours. The server adds its own `Date` and `Message-ID` and drops any you wrote. In the text, `%u` becomes the account (`alice@example.com`), `%n` the part before `@` and `%d` the domain; `%%` is one `%`. Any other `%` stays as written, so a link escaped as `%d0%bf` is written `%%d0%bf`.

The texts are files that [`welcome.welcome_message_file`](#welcome.welcome_message_file) points at. `%d` in that path picks the domain's file, and `default` stands in for every domain that has none. Only `yarilo-backend-api` reads them, at each call, so a changed file counts from the next call with no restart. In Kubernetes the chart renders [`components.welcome.messages`](#components.welcome.messages) into a ConfigMap mounted in the backend API container. After `helm upgrade` the new text reaches the pod once the kubelet has synced the ConfigMap, which takes up to a minute or so. A text that is too large for a ConfigMap goes in a volume of your own, [`components.welcome.existingVolume`](#components.welcome.existingVolume). At start the backend API checks that `default` is there and is a message, and does not start otherwise. A domain's file that is broken when a call reads it fails that call with `500`, naming the file, and nothing is written. On a single host the same key points at a directory you fill; see [Single host](/installation/single_host#the-admin-api-on-one-host).

```yaml
components:
  welcome:
    messages:
      default: |
        From: Postmaster <postmaster@%d>
        Subject: Welcome to your new mailbox

        Hello %u, your mailbox is ready.
      example.org: |
        From: Support <support@example.org>
        Subject: Welcome to example.org

        Hello %n.
```

Writing a text through the API is not available: a text changes in the values, or in the directory on a single host.

<!-- @settings welcome.welcome_message_file components.welcome.messages components.welcome.existingVolume -->

**Effect:** reads only.

### `backend index`

The per-folder index: what it holds, and how to rebuild it when it stops
matching the storage underneath.

```
yarctl backend index dump            <user> <folder> [--namespace NS] [--limit N]
yarctl backend index rebuild         <user> <folder> [--namespace NS]
yarctl backend index rebuild-storage <user> [--namespace NS] [--restore-orphans]
yarctl backend index optimize        <user> <folder> [--namespace NS]
yarctl backend index optimize        <user> --all [--namespace NS]
yarctl backend index cache-purge     <user> <folder> [--namespace NS]
yarctl backend index check           <user> [--namespace NS] [--fix]
yarctl backend index rebuild-guid-store <user> [--namespace NS]
```

`dump` prints every record - UID, flags, modseq, size, GUID.

`rebuild` regenerates **one folder's** index from the storage on disk, keeping
the UIDs of filenames the index already knows. It is for maildir and sdbox and
answers `501` for mdbox, whose storage is folder-agnostic.

`rebuild-storage` is the mdbox equivalent, and it is the heavier tool:
reconcile the shared map against the physical `m.<N>` files, reset every folder
index to the surviving messages, recompute reference counts, and drop map
records whose message is gone. It refuses to run on an incomplete scan or an
unmounted alt tier. **Run it with delivery to that account quiesced.**
`--restore-orphans` re-files unreferenced messages carrying an `ORIG_MAILBOX`
tag back into their folder; off by default, because the tag proves the message
was once there, not that it is lost now.

`optimize` folds the index log into the base index - no semantic change, safe
while nothing is reading the folder. With `--all` it folds every folder of the
account, and the per-user map where the driver keeps one.

`check` reads every folder of the account and reports index records whose size reads back as their own storage key, the trace of a record tail written at a width the index did not announce. It is read-only without `--fix`. With `--fix`, each such record's storage key, size and GUID are rebuilt from the message in storage. It prints the counts checked, shifted and repaired.

`rebuild-guid-store` writes the per-account GUID store from the folder indexes: one record per copy of a message, which is what a JMAP id resolves through. The store is derived; run this when it is missing, behind, or written by an older build.

`cache-purge` rewrites the message cache as a new generation holding only what
live messages point at. The cache is append-only and never shrinks by itself;
there is no automatic trigger, so this is an operator action.

```sh
yarctl backend index dump alice@example.com INBOX --limit 20
yarctl backend index optimize alice@example.com --all
```

**Effect:** everything except `dump` and `check` without `--fix` rewrites index state.

### `backend mdbox`

The two mdbox-specific storage operations.

```
yarctl backend mdbox purge   <user> | --all | --user-file PATH [--jobs N] [--namespace NS]
yarctl backend mdbox altmove <user> [--namespace NS] [--before RFC3339] [--reverse]
```

`purge` compacts the storage tree: every `m.<N>` file holding at least one
zero-reference record is rewritten without those records, or unlinked when all
of them are dead. The map is rewritten atomically, and folder indexes pointing
at live records keep working without per-folder I/O. `--all` purges every user
the userdb lists and `--user-file` the users a file lists, one a line, each on
its own backend, `--jobs` at a time; a store other than mdbox and an account
with no mail home yet are skipped, and the run ends non-zero naming the users
whose purge failed. The server never
purges on its own ([mdbox purge](/storage/#mdbox-purge)).

`altmove` moves messages to the alt (cold) tier, or back with `--reverse`, and
ends with a purge. `--before` limits it to messages whose internal date
precedes an RFC 3339 timestamp. Requires `storage.mdbox_alt_storage_path`.

```sh
yarctl backend mdbox altmove alice@example.com --before 2025-01-01T00:00:00Z
yarctl backend mdbox purge --all --jobs 4
```

**Effect:** both rewrite storage. `purge` is what actually reclaims the space an
expunge released.

### `backend subscriptions`

IMAP `SUBSCRIBE` state, through the same on-disk format and lock key the IMAP
command uses - so an admin write is visible to a live session immediately.

```
yarctl backend subscriptions list    <user> [--namespace NS]
yarctl backend subscriptions add     <user> <folder> [--namespace NS]
yarctl backend subscriptions remove  <user> <folder> [--namespace NS]   # alias: rm
yarctl backend subscriptions migrate <user> --namespace NS [--apply]
```

`migrate` folds a namespace's old per-namespace subscription file into the
user's own, because subscriptions follow the subscriber rather than the
namespace. It is a **dry run unless `--apply`** is given.

**Effect:** `add`, `remove`, and `migrate --apply` write.

### `backend specialuse`

RFC 6154 attributes - which folder is Sent, which is Trash - as overrides on
top of the configured defaults.

```
yarctl backend specialuse list   <user>
yarctl backend specialuse get    <user> <folder>
yarctl backend specialuse set    <user> <folder> <attr>
yarctl backend specialuse delete <user> <folder>   # alias: del
```

`get` reports the resolved attribute **and its source**: `override`, `default`
or `none` - which is the difference between a user's own choice and the
server's configuration, and the thing to check when a client files into the
wrong folder. `delete` drops the override so the default applies again.

Only the personal namespace carries overrides; the attributes do not extend to
shared or public mailboxes.

```sh
yarctl backend specialuse set alice@example.com Sent '\Sent'
```

**Effect:** `set` and `delete` write.


### `backend sieve`

A user's Sieve scripts, in the store ManageSieve uses. A script written here is checked as ManageSieve `PUTSCRIPT` checks it.

```
yarctl backend sieve list       <user>
yarctl backend sieve get        <user> <name>
yarctl backend sieve put        <user> <name> <file|->
yarctl backend sieve delete     <user> <name> [--ignore-active]   # alias: del
yarctl backend sieve activate   <user> <name>
yarctl backend sieve deactivate <user>
```

`put` reads the script from a file, or from standard input for `-`. A script that does not compile, uses an extension the user may not use, redirects past `sieve_max_redirects` or breaks the Sieve quota is not written, and the command prints the check's text.

Replacing the active script keeps it active; a delivery runs the old text or the new one whole. `delete` refuses the active script unless `--ignore-active`, which deactivates it first.

Store a vacation script and make it the active one:

```sh
yarctl backend sieve put alice@example.com vacation ./vacation.sieve
yarctl backend sieve activate alice@example.com vacation
```

**Effect:** `put`, `delete`, `activate` and `deactivate` write.

### `backend metadata`

IMAP METADATA annotations (RFC 5464) - the same entries a client reads with
`GETMETADATA`, and the mechanism a Sieve script is bound to a mailbox through.

```
yarctl backend metadata list   <user> [<folder>] [--namespace NS] [--scope private|shared] [--as-user U]
yarctl backend metadata get    <user> [<folder>] --entry /private/comment [--namespace NS] [--as-user U]
yarctl backend metadata set    <user> [<folder>] --entry /private/comment --value 'literal' | --value-file PATH [--namespace NS] [--as-user U]
yarctl backend metadata delete <user> [<folder>] --entry /private/comment [--namespace NS] [--as-user U]   # alias: del
```

Entry names begin with `/private/` or `/shared/`. **An empty folder targets
server scope**, which is stored vendor-prefixed under INBOX's GUID.

`--as-user` defaults to the account being read and matters only for shared and
public folders under `/private/` scope, where every user has their own slice of
the annotations - so reading "the" private entry of a shared mailbox is
meaningless without saying whose.

`get` prints the value base64-encoded, because an annotation may hold bytes.
`set` takes either `--value` or `--value-file`.

```sh
yarctl backend metadata set alice@example.com INBOX \
  --entry /shared/imapsieve/script --value 'onappend'
```

**Effect:** `set` and `delete` write.

### `backend mailbox`

Reads a stored message, or saves one into a folder. The only family here that
handles mail rather than metadata about it.

```
yarctl backend mailbox message get mime <user> <folder> --uid N | --guid G [--namespace NS] [--out FILE]
yarctl backend mailbox message get raw  <user> <folder> --uid N | --guid G [--namespace NS] [--out FILE]
```

`mime` prints the headers as written and each part's headers, with the part
bodies elided - enough to see how a message is structured without reading it.
`raw` prints the message byte for byte.

A message is addressed by exactly one of `--uid` within the folder, or `--guid`, which
survives the message being moved. `--out` writes to a file instead of stdout.

**Effect:** reads only. No flag is set and no counter moves - a `get` here does
not mark a message `\Seen` the way a client's `FETCH` would, which is what
makes it safe to inspect a live mailbox.

**Every call is recorded on the backend**, because it returns the contents of
someone's mailbox. Treat it as you would any other tool that reads user mail:
reach for `mime` first, and for `raw` only when the bytes themselves are the
question.

```
yarctl backend mailbox message save <user> [--folder F] [--received T] [--guid G] [--uid N] <file|->
```

`save` stores one message, read from a file or from standard input (`-`), the
way a delivery stores it: quota is charged, and the index, full-text search and
threads see it. No Sieve script runs.

- `--folder` is `INBOX` by default. A missing `INBOX` is made together with the
  rest of the account's structure, as `backend user create` makes it. A missing
  mailbox the namespace configures with `auto`, such as Trash, is made as a
  session makes it, subscribed for `auto: subscribe`. Any other missing folder
  is an error.
- `--received` sets the arrival time (`INTERNALDATE`) in RFC 3339, for example
  `2026-03-01T09:30:00Z`; the default is now.
- `--guid` keeps a message's identity across systems: 32 hex characters. A new
  one is made when it is not given.
- `--uid` asks for a UID. It is taken when it is not below the folder's next
  UID; otherwise the next UID is given instead. An import can keep its source's
  UIDs this way only while it saves them in ascending order.

The reply names the UID and GUID the message was given.

With quota on, a message larger than `quota_mail_size` is refused before its
body is read, and one that does not fit the user's quota is refused with the
quota error. With quota off there is no size limit.

```sh
yarctl backend mailbox message save alice@example.com --folder Archive \
  --received 2026-03-01T09:30:00Z welcome.eml
```

**Effect:** writes one message.

```
yarctl backend mailbox message search <user> <query...> [--namespace NS]
yarctl backend mailbox message fetch  <user> "<fields>" <query...> [--namespace NS]
```

`search` finds messages across the user's folders and prints one line per
match: the folder's GUID and the UID. `fetch` prints the fields named, one
`field: value` line each, with a form feed between messages. Fields are one
argument, separated by spaces. Byte fields (`hdr`, `body`, `text`,
`body.<section>`, `binary.<section>`) are printed as they are.

The query is IMAP SEARCH's keys, plus the keys that choose folders and
messages across them: `MAILBOX` (with `*` and `%`), `MAILBOX-GUID`, `GUID`, the
save dates `SAVEDBEFORE`, `SAVEDON`, `SAVEDSINCE`, `OLDER`, `YOUNGER` and
`OLDESTONLY`. Dates may be typed as `2026-03-01` or as an interval such as
`30d`; sizes as `10M`. Each word of the query is one argument, so a folder
name with a space stays one name when the shell quotes it. Every key, field and
form is listed under [the keys and fields `message/search` reads](/architecture/backend_api#post-api-backend-message-search).

```sh
yarctl backend mailbox message search alice@example.com MAILBOX Trash SAVEDBEFORE 30d
yarctl backend mailbox message fetch alice@example.com "mailbox uid hdr.subject date.saved" \
  MAILBOX INBOX FROM bob@example.com
```

A folder or message that cannot be read is printed to standard error and the
rest still prints; the command then exits non-zero.

**Effect:** reads only. As with `get`, a `fetch` of a field that reads the
message's bytes is recorded on the backend.

```
yarctl backend mailbox message expunge <user> [-d] <query...> [--namespace NS]
```

Expunges every message the query matches, whatever its flags, and prints one
line per folder as it is done: `Trash: 12 expunged`. The query is the one
`search` takes. Every branch of it must name a folder (`MAILBOX` or
`MAILBOX-GUID`) and something besides the folder, so `MAILBOX Trash` alone is
refused; `ALL` takes a folder's every message.

`-d` also deletes and unsubscribes each folder the expunge left empty; the line
then ends with `, folder deleted`. `INBOX` is never deleted. A folder something
arrived in after the expunge is kept. A configured folder such as Trash is made
again, empty, by the user's next IMAP, JMAP or LMTP session, or by a `save`,
`copy` or `move` into it. The rules in full
are under [what `message/expunge` refuses and deletes](/architecture/backend_api#post-api-backend-message-expunge).

```sh
yarctl backend mailbox message expunge alice@example.com MAILBOX Trash SAVEDBEFORE 30d
yarctl backend mailbox message expunge alice@example.com -d MAILBOX "Old*" ALL
```

A folder that failed, whole or in part, is printed to standard error and the
rest still runs; the command then exits non-zero.

**Effect:** removes messages, and with `-d` folders. Not undone.

```
yarctl backend mailbox message copy <user> <destination> [--source-user U] <query...> [--namespace NS]
yarctl backend mailbox message move <user> <destination> [--source-user U] <query...> [--namespace NS]
```

`copy` and `move` take every message the query matches into the user's
destination folder and print one line per source folder as it is done:
`INBOX: 3 copied` or `INBOX: 3 moved`. The messages keep their flags, keywords,
received date and GUID. The query is the one `search` takes; a `move` is held
to the rules of `expunge`, so every branch must name a folder and something
besides it.

The destination must exist, unless it is `INBOX` or a mailbox the namespace
configures, which is made. It is never read as a source of its own user's
request. `--source-user` takes the messages from another user's folders; a
`move` then takes them out of that user's mailbox. Quota is counted once per
source folder, against the destination: a folder that does not fit is copied
or moved not at all. The rules in full are under
[what `message/copy` and `message/move` take and make](/architecture/backend_api#post-api-backend-message-copy-and-post-api-backend-message-move).

```sh
yarctl backend mailbox message copy alice@example.com Archive MAILBOX INBOX BEFORE 2026-01-01
yarctl backend mailbox message move alice@example.com INBOX --source-user old@example.com MAILBOX "*" ALL
```

A folder that failed, whole or in part, is printed to standard error and the
rest still runs; the command then exits non-zero.

**Effect:** writes messages, and a `move` removes them from their source.

```
yarctl backend mailbox message flags add|remove|replace <user> "<flags>" <query...> [--namespace NS]
```

`flags` changes the flags of every message the query matches and prints one
line per folder as it is done: `INBOX: 3 changed`. The flags are one quoted
argument, separated by spaces. A word with a backslash is a system flag
(`\Seen`, `\Answered`, `\Flagged`, `\Deleted`, `\Draft`), any other a
keyword. `replace` with an empty list clears them all. The query is the one
`search` takes. Sessions with the folder open see the change at once. The
rules in full are under
[what `message/flags` changes and refuses](/architecture/backend_api#post-api-backend-message-flags).

```sh
yarctl backend mailbox message flags add alice@example.com '\Seen' MAILBOX INBOX BEFORE 2026-01-01
yarctl backend mailbox message flags remove alice@example.com '\Flagged $Important' MAILBOX "*" ALL
```

A folder that failed is printed to standard error and the rest still runs; the
command then exits non-zero.

**Effect:** changes flags. Not undone.

```
yarctl backend mailbox message deduplicate <user> [-m] <query...> [--namespace NS]
```

`deduplicate` expunges the later copies of a message among the messages the
query matches, within each folder, and prints one line per folder:
`INBOX: 2 expunged`. A copy has the same message GUID, or with `-m` the same
`Message-ID` header; the first in UID order stays. A message with no
`Message-ID` is never a copy under `-m`. The query is the one `search` takes.
The rules in full are under
[what `message/deduplicate` counts as a copy](/architecture/backend_api#post-api-backend-message-deduplicate).

```sh
yarctl backend mailbox message deduplicate alice@example.com MAILBOX INBOX ALL
yarctl backend mailbox message deduplicate alice@example.com -m MAILBOX "*" ALL
```

A folder that failed is printed to standard error and the rest still runs; the
command then exits non-zero.

**Effect:** removes messages. Not undone.

### `backend who`

Who is connected right now. Reads the accounting `yarilo-warden` keeps, which
is fed by the login and session processes.

```
yarctl backend who [list] [--protocol IMAP] [--user U] [--all] [--output table|json]
yarctl backend who count [proto] [--user U] [--by user|protocol] [--all] [--output table|json]
```

Output is a **human-readable table by default**; `--output json` for a machine.
`count` aggregates instead of listing, grouped by user or by protocol. Both cover only this backend's sessions unless `--all` is given; on the listing, `--all` also adds a `BACKEND` column.

The session ids printed here are what `backend sessions kick` takes.

```sh
yarctl backend who --protocol IMAP
yarctl backend who count --by user
```

**Effect:** none; both read.

### `backend sessions`

```
yarctl backend sessions kick <sess-id> [--user U] [--protocols imap,pop3,...]
```

Closes one session. backend-api hands the kick to `yarilo-warden`, which emits
it on every protocol's channel, and only the owner of that id reacts - so the id
alone is enough, and it comes from `backend who`. Success means the kick was
emitted, not that the session is confirmed closed.

`--protocols` narrows the broadcast (default: all four channels). `--user` is
recorded for the audit log only; it does not select the session.

**Effect:** closes a live connection.

### `backend fts`

The search index of an account.

```
yarctl backend fts status   <user> [--folder NAME]
yarctl backend fts rescan   <user> [--folder NAME]
yarctl backend fts optimize <user>
yarctl backend fts lookup   <user> [--folder NAME] [--header NAME:VALUE] [--body TEXT] [--text TEXT]
```

`status` prints a folder's indexing checkpoint (default `INBOX`). `rescan` reconciles the index against the mailbox, every folder when `--folder` is absent. `optimize` compacts every index the account owns, which otherwise happens in the background past `fts_flatcurve_optimize_limit`. `lookup` asks the index what an IMAP `SEARCH` would, with the query built the way `SEARCH` builds it; `--header`, `--body` and `--text` may repeat and are ANDed.

All four answer `501` when `yarilo-backend-api` has no `fts_addr`. See [FTS](/features/fts) for the index itself.

**Effect:** `rescan` and `optimize` write. The rest read.

### `backend crypt`

Mail encryption at rest: where stored mail stands, re-encryption to the current
key or back to plaintext, and the keys. See
[Mail encryption at rest](/storage/mail_encryption) for keys, rotation and
limits.

```
yarctl backend crypt status    <user> [folder...] [--namespace NS] [--detach]
yarctl backend crypt status    --all [--jobs N] [--public NAME]
yarctl backend crypt reencrypt <user> [folder...] [--dry-run] [--to age|plain] [--namespace NS] [--rate N] [--detach]
yarctl backend crypt reencrypt --all [--dry-run] [--to age|plain] [--jobs N] [--rate N] [--public NAME]
yarctl backend crypt job       <user>
yarctl backend crypt cancel    <user>
yarctl backend crypt keys
yarctl backend crypt keygen    --type x25519|hybrid --out FILE
yarctl backend crypt reencrypt <user> --from plain [--dry-run] [--namespace NS] [--rate N] [--detach]
yarctl backend crypt folder-key generate <user> <folder...> [--namespace NS]
yarctl backend crypt folder-key list     <user> [folder...] [--namespace NS]
yarctl backend crypt folder-key export   <user> <folder> --confirm [--password-stdin] [--namespace NS]
yarctl backend crypt folder-key drop     <user> <folder> <key> --confirm [--password-stdin] [--namespace NS]
yarctl backend crypt user-key generate       <user> [--rewrap-folders] [--password-stdin]
yarctl backend crypt user-key list           <user>|--all
yarctl backend crypt user-key export         <user> --confirm [--password-stdin]
yarctl backend crypt user-key password       <user> [--clear|--protect]
yarctl backend crypt user-key rewrap         <user>|--all
yarctl backend crypt user-key rewrap-folders <user> [--password-stdin]
yarctl backend crypt shares sync <user> [--detach]
yarctl backend crypt shares sync --all [--jobs N]
```

The `folder-key`, `user-key` and `shares` commands work on folder keys
(`keys: folder`). `user-key password` reads the passwords from stdin, a line
each: the old and the new one; `--clear` only the old, `--protect` only the
new. `--password-stdin` reads one password line, for a key under
`user_key: password`; under that mode a command that needs the user's key and
gets no password is refused with 409. `export` prints private keys and logs
the key ids. `shares sync` runs as a job, like `status`.

`status` and `reencrypt` run as a job on the backend-api of the user's pod and
print a table per folder when it ends; `--detach` returns at once, and `job`
reads it later. A failed or cancelled job, or a message left as it was, exits
non-zero. `keygen` runs locally and prints only the public key.

To rotate to a new key once both private keys are loaded, run:

```sh
yarctl backend crypt reencrypt --all --jobs 2 --rate 100
yarctl backend crypt status --all
```

**Effect:** `reencrypt` rewrites message files; `folder-key generate`, `drop`,
`user-key generate`, `password`, `rewrap`, `rewrap-folders` and `shares sync`
rewrite key files; `status`, `keys`, `list`, `export` and `--dry-run` read only.

### `auth`

Queries and utilities against `yarilo-auth`.

```
yarctl auth test   <user> [--mech M] [--master-user U] [-x key=value ...]
yarctl auth login  <user> [--mech M] [--master-user U] [-x key=value ...]
yarctl auth lookup <user|mask> ... [--field F] [-x key=value ...]
yarctl auth cache status [--reset]
yarctl auth cache flush [<user-mask> ...]
yarctl auth scram-verifier [--mech sha256|sha1] [--iterations N] [--password X]
```

`test` tries a password the way a login does and prints the verdict and the
fields the login gets: `passdb: alice@example.com auth succeeded`, then the
fields, a secret one with an empty value. The password is read from standard
input, never from the arguments. On a terminal yarctl prompts with the echo
off, and puts the echo back after the line, an interrupt included. From a pipe
it reads one line. `--mech` is `PLAIN` (the default), `LOGIN`, `SCRAM-SHA-1`
or `SCRAM-SHA-256`. `--master-user` logs in as the user with that master
user's password. `-x` passes what a login proxy passes: `service=` (default
`imap`), `local_ip=` and `remote_ip=`. Give the client's address with
`remote_ip=` to test a rule that depends on it. The failure delay and the
penalty of `yarilo-auth` apply to the test as to a login from that address,
and without it they count against the backend pod.

`login` is the test followed by the userdb lookup a session makes after it, and
prints the userdb's fields too.

`lookup` prints what the passdb holds for each user without a password: the
password's scheme (`password={SHA512-CRYPT}`, never the hash), the extra
fields, and a secret field as `(hidden)`. A name with `*` or `?` is a mask over
the users the userdb lists. `--field password` prints that one value, one line
per user.

`cache status` prints the counters of the `yarilo-auth` pod that answered:
`pod=`, `hits=`, `misses=`, `hit_ratio_percent=`, then the positive and
negative entries, their sizes, and the used and maximum size. `--reset` zeroes
the hit and miss counters and leaves the entries. With `cache.driver: redis` it
prints the pod's own counters and says the entries are shared in Redis: no pod
counts them.

```sh
yarctl auth test alice@example.com -x service=imap -x remote_ip=192.0.2.10
yarctl auth login alice@example.com --mech SCRAM-SHA-256
yarctl auth lookup '*@example.com' --field password
yarctl auth cache status --reset
```

`test`, `login` and `lookup` exit `77` when the password is refused, `75` on a
temporary failure or when `yarilo-auth` is not reachable, and `67` for a user no
passdb (or for `login`, the userdb) knows. Each test leaves a log line on the
backend API with the user, the service, the addresses and the verdict, never
the password. The rules in full are under
[what the password tests run and answer](/architecture/backend_api#password-tests).

`cache flush` evicts auth-cache entries matching the masks, the login answers
and the user records alike, and prints how many it removed; **no mask flushes
everything**. The flush goes to the backend API
([`POST /api/backend/auth/cache/flush`](/architecture/backend_api#post-api-backend-auth-cache-flush)),
which passes it to `yarilo-auth`; it uses the same URL, token and TLS settings
as the `backend` plane. It works with either cache driver: with
`cache.driver: redis` the entries are removed from Redis, so the flush holds for
every `yarilo-auth` replica. If the flush stops part way, yarctl prints the
reason, which says how many entries were removed, and exits non-zero; run it
again.

`scram-verifier` derives the verifier blob for a SQL password column -
`{SCRAM-SHA-256}` by default. `--iterations 0` uses the library default. It
runs locally and connects to nothing.

```sh
yarctl auth scram-verifier --password 'hunter2'
```

In a chart install, run the flush in the `yarilo-backend-api` container of a
backend pod, where yarctl is already set up for the backend API:

```sh
kubectl -n <namespace> exec <release>-backend-0 -c yarilo-backend-api -- \
  yarctl auth cache flush alice@example.com
```

It prints `3 cache entries flushed matching: [alice@example.com]`. A backend
container serves the backend plane, and the `auth cache`, `auth test`,
`auth login` and `auth lookup` commands are the part of another plane it runs,
because its own API serves them.

**Who can flush:** anyone holding the backend API token, as for every other
operation of that API. The API has no separate rights per operation, so one
authenticated request can flush the whole cache.

**Effect:** `cache flush` discards cached lookups; the next authentication goes
to the userdb. `cache status --reset` zeroes two counters. `test` and `login`
count as logins for the failure delay and the penalty. The rest read.

### `warden`

```
yarctl backend warden dump [--output table|json]   # shorthand: yarctl warden dump
```

The connection accounting `yarilo-warden` holds: who is connected, from where,
and how the per-user and per-IP limits stand against them. This is the state
`backend who` is rendered from, shown raw.

Lift a penalty or a stuck connection count:

```
yarctl backend warden unblock [--ip ADDR] [--user USER] [--output table|json]   # shorthand: yarctl warden unblock
```

- `--ip` clears the address's authentication penalty, so its next login is not delayed.
- `--user` takes the user's connection counters down to the user's live sessions, for a user refused for too many connections that are no longer open. Live sessions stay open.
- The answer says what was cleared; `nothing to clear` is not an error.

**Effect:** `dump` reads. `unblock` removes a penalty and lowers counters
that count connections no longer open; it ends no session.

### `policyd`

The limits and the counters of `yarilo-policyd`, from its admin port.

```
yarctl policyd status --user <user>
yarctl policyd reset  --user <user> [--send] [--receive]
yarctl policyd stats
```

The admin port uses only HTTPS with internal mTLS. It accepts a client certificate of the internal CA with a role in `admin_tls_roles` of policyd, `admin` or `policyd` by default. In the yarilo chart, the container `yarilo-backend-api` has the certificate of the `admin` role, and `YARILO_ADMIN_TLS_*` points to it. Run the command in that container.

Set the URL and the token of the admin port in the values of the yarilo chart:

```yaml
components:
  backendAPI:
    policyd:
      url: "https://<policyd-service>.<namespace>.svc:12342"
      tokenSecret: <secret>
```

- `url` sets `YARILO_POLICYD_URL` in this container.
- `tokenSecret` names a Secret in the namespace of yarilo, with the key `token`. The chart sets `YARILO_POLICYD_TOKEN` from it. The pod starts also when the Secret is not there; then `yarctl policyd` gets `unauthorized`. The container reads the Secret only when it starts. If you create the Secret after the pod started, restart the pod: for example `kubectl -n <namespace> rollout restart statefulset/<release>-backend`, or the backend-api Deployment.
- The value of `token` is the token of the admin port: the Secret `<policyd release>-policyd-api-token`, key `token`, in the namespace of policyd. Copy it into the namespace of yarilo; a pod cannot read a Secret of another namespace.
- When a value is empty, the chart sets no variable.

Then run the command with no URL and no token argument:

```sh
kubectl exec -it <backend-api-pod> -c yarilo-backend-api -- yarctl policyd status --user alice@example.com
```

`status` shows the two directions of the user in their current windows. It only reads: it changes no counter.

Show the state of a mailbox:

```
$ yarctl policyd status --user alice@example.com
DIRECTION  MAILBOX  DOMAIN  GLOBAL  APPLIES  STATE    USED  LEFT  FREE AGAIN
send       -        300     300     domain   ok       212   88    -
receive    -        -       1000    global   limited  1000  0     15:00 UTC (in 7 min)
```

- `MAILBOX`, `DOMAIN` and `GLOBAL` are the limits of the three levels. A dash is a limit that is not set.
- `APPLIES` is the level that gives the limit.
- `STATE` is `ok`, `limited`, `exempt` (the limits are off for the mailbox), `unlimited` (the limit is 0), `blocked` (send only: sending is blocked with `policyd_send_blocked`) or `unknown` (the alias answer is not known).
- `FREE AGAIN` is the end of the window for a direction that is limited.
- When policyd gives a partial answer, a line below the table gives the cause, for example `receive: <error>`.

`reset` deletes the counter of the current window. Name one direction or both: without `--send` or `--receive`, yarctl refuses the command. The send counter is on the login. The receive counter is on the mailbox that the user resolves to.

`stats` shows the counters of the policyd pod that answers, from the start of that pod. One line shows one series and one set of labels.

With `-O json`, the three commands print the answer of policyd without a change.

**Effect:** `status` and `stats` read. `reset` deletes the counters of the current window; the next message opens a new window.

### `config`

The configuration as a process receives it, read from the file with the
servers' own loader. Local: no call to any service, so it runs in any pod and
on a workstation.

```
yarctl config [-c FILE] [-a | -d] [-h] [-P] [KEY ...]
yarctl config [-c FILE] [-r ROLE ...] check
```

The file is `-c`, else `$CONFIG`, else `/etc/yarilo/yarilo.yaml`, as the
servers find it. Flags go before or after the keys.

| Call | Output |
|:---|:---|
| `yarctl config` | the keys that differ from the defaults |
| `yarctl config -a` | every key with its effective value |
| `yarctl config -d` | the defaults; the file is not read |
| `yarctl config KEY ...` | those keys, or every key of a section, default or not, in the order named |
| `-h` | values only, one per line, for scripts |
| `-P` | show secrets |
| `yarctl config check` | nothing on success; the reason and exit code 1 on refusal |

The first line is `# yarilo <version> <file>`, written before the file is
read, so it is there when the file does not load. With `-h` it goes to
stderr, so stdout carries the values alone and `$(yarctl config -h KEY)` is
the value. The output is YAML (the
first line a comment), and `-a -P` loads back as the same configuration. A
section that is not set, such as a service without its own block, shows as
`null`. A key or section that does not exist is an error, not an empty answer.

The differences are what the file sets: an empty list or map is the same as
one that is not set, and an entry the defaults do not have (a service, a
passdb) shows only the fields it sets, without its `null` ones. `-a` shows
every entry whole.

**Secrets** (passwords, tokens, client secrets, connection strings, dict
settings and the like) are shown as `<hidden>` unless `-P` is given.

```sh
$ yarctl config storage.mail_driver director_service.ring_secret
# yarilo 2.4.8 /etc/yarilo/yarilo.yaml
storage:
  mail_driver: sdbox
director_service:
  ring_secret: <hidden>

$ driver=$(yarctl config -h storage.mail_driver)
# yarilo 2.4.8 /etc/yarilo/yarilo.yaml
$ echo "$driver"
sdbox
```

**`check`** refuses what a start would refuse: everything the loader refuses
(an [unknown key](/installation/general#unknown-keys), a value out of range,
a `ssl_min_protocol` other than TLS1.2 or TLS1.3), and the start checks of
each role whose section the file carries - a login service's backend or
director address, the API tokens, the locks client, the tokenizer, the
encryption keys of the roles that open mail. `-r ROLE` checks only that
role, and may repeat; `yarctl config -r x check` lists the role names.
Without `-r`, in a container of the chart, the role is that container's own,
from `YARILO_COMPONENT`: the shared file carries every role's section, and
each role's tokens are in its own container's environment only. An unknown
`YARILO_COMPONENT` is an error that lists the known ones.
Values written as `${VAR}` are expanded from the environment, as in the
pod, so run `check` where the process runs, or with those variables set.

```sh
$ yarctl config check
# yarilo 2.4.8 /etc/yarilo/yarilo.yaml
config: yarilo-imap-login: imap_login_service: set either backend_addr (standalone) or director_addr (director mode)
$ echo $?
1
```

**Effect:** reads the file and, for `check`, the key files it names. Writes
nothing.

### `wait`

```
yarctl wait [--timeout 2s] URL...
```

Probes every URL once, in order, and exits `0` when all answer: a `2xx` for `http://`, an open connection for `tcp://`. The first failure prints `not ready: …` to stderr and exits `1`. There is no retry loop: the caller repeats, as a Kubernetes startup probe does.

`--timeout` bounds **each probe** - DNS, dial and response - which is the difference from a shell read timeout that bounds only the read. A refused connection, an HTTP error status and a timeout are all reported the same way.

`wait` belongs to no plane, so it works in any pod regardless of `YARILO_ADMIN_TYPE`.

```sh
yarctl wait --timeout 30s http://yarilo-auth:8080/readyz tcp://redis:6379
```

**Effect:** none; it only probes.


---

## Output

`-O human` (the default) prints tables for the commands that have one: `director status`, `backends`, `ring status`, the short replies of the other director commands, `quota`, `user` and `fts`. Every other command prints pretty-printed JSON, and `-O json` forces JSON everywhere. `who` and `warden dump` have their own `--output table|json`.

Exit code `0` on success, `1` on error.
