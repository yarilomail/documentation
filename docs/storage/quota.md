---
title: "IMAP quota (RFC 9208): storage and messages"
description: "IMAP quota in yarilo (RFC 9208): storage and message-count limits per user, where they come from, enforcement, over-quota actions and the admin API."
---

# Quota (RFC 9208)

yarilo implements per-user storage and message-count quota via the
IMAP QUOTA extension (RFC 9208) and the `pkg/quota` package.

## Architecture

**Limits** come from the userdb `quota_rule=` extra field:

```
userdb quota_rule=*:storage=5G → AuthResponse.QuotaRules → userInfo.QuotaRules
  → quota.ParseRules(...) → quota.Limits{StorageBytes: 5*1024^3}
```

**Usage is the `count` backend - derived from the index, never a stored
counter.** This mirrors the reference, which *removed* its `dict` quota backend
(the drift-prone "counter is the source of truth" model); the authoritative
value is computed from the mailbox index.

- The FileIndex carries two extensions (see the internal docs): a per-record `vsize`
  (virtual/RFC822 size) and a header `hdr-vsize` aggregate
  `{vsize, highest_uid, message_count}`.
- The aggregate is maintained incrementally on append/expunge and **self-heals**:
  on load it is trusted only while `highest_uid+1 == uidnext && message_count ==
  messages` (a cheap O(1) validity check, exactly the reference's), otherwise it is
  recomputed from the per-record vsize.
- `quota.CountUsage(idx, folders, limits)` sums each folder's `FolderVSize`
  aggregate - the authoritative usage. `ignore` folders are skipped.

**The delivery's count reads one file per account.** Since 2.4.9 an account
keeps a folder count summary, `yarilo-folder-counts` in its store root: one
row per folder, holding its vsize and message count as of its last write. A
delivery sums the rows instead of opening every folder's index. A folder
without a row is counted from its index, and the delivery then writes its row.

- A row is the folder's whole state, read from its index when written, never
  an increment. A row that missed an update is therefore right again at the
  folder's next write.
- Every change to the file is made under the account's thread lock. A delivery
  writes its rows inside the hold it already takes for the conversation
  record; EXPUNGE, MOVE and COPY take the lock once per command.
- A write into another owner's folder through a shared namespace drops that
  folder's row from the owner's summary, and the owner's next delivery writes
  it back.
- Writes outside the mail protocols drop the whole summary: the admin API's
  folder delete, rename and expunge, index rebuild and repair, quota recalc,
  and `yarilo-migrate`.
- A folder whose index holds records without a size gets no row until they are
  filled.
- **How long a write takes** is in `mailbox_folder_count_write_seconds{part,
  caller}`. `part="lock_wait"` is the wait for the account's thread lock, and
  `part="write"` is the work under it. `caller` is `flush` (the rows a command
  changed, written at its end), `drop` (another owner's folders) or
  `thread_hold` (a delivery's or APPEND's rows, inside the hold it already
  takes, so with no wait of its own).

**A row that is behind.** A backend on an earlier release writes without
updating the summary while a rollout is under way, so a folder it wrote to can
keep an old row until the folder's next write from an upgraded backend.
`yarctl backend quota recalc <user>` drops the account's summary; the next
delivery counts every folder from its index and writes every row again.

**Every enforcer counts the same way**: from the account's folder count summary, a folder without a row from its index (no dict in the enforcement path):

| Path | How usage is read |
|:---|:---|
| IMAP GETQUOTA / APPEND, COPY, MOVE enforcement | `CountUsage` over the summary (1 s display cache; enforcement fresh). A folder the session changed in the current command is counted from its index until its row is written at the command's end |
| LMTP delivery | the account's folder count summary, one file; a folder without a row is read from its index (see below) |
| JMAP `Quota/get` | `CountUsage` over the summary |
| `yarilo-quota-status` (Postfix policy) | a **full mail process**: looks the recipient up in userdb through `yarilo-auth`, opens the mailbox+index → `CountUsage` over the summary, exactly like the reference's quota-status (`mail_storage_service`). **Not** a dict reader. Needs the mail PV mounted and `quota_status.auth_master_addr` set - see [quota-status actions](#quota-status-actions). |
| `backend-api` /show, /recalc | /show: `CountUsage` over the summary; /recalc force-rebuilds each folder's aggregate, answers from the indexes, and drops the summary |
| POP3 | **nothing** - POP3 never appends, so no enforcement; DELE→expunge decrements the index aggregate automatically |

## Quota engine and IMAP QUOTA

1. **quota engine** (`quota.enabled`) - the count backend + enforcement on
   **every save**: IMAP APPEND/COPY/MOVE (OVERQUOTA), LMTP delivery (552, or 452
   with `protocol.lmtp.quota_full_tempfail`), and
   the quota-status policy service. This mirrors the reference's `quota` plugin, whose
   `quota-storage.c` hooks `mail_save` - the path shared by APPEND and delivery.

   **Sieve saves on delivery.** Since 2.4.9 the Sieve script of a delivery
   only decides what happens to the message; nothing it sends goes out while
   it runs. The saves come first. Each folder the script files the message
   into in the recipient's own mailbox is checked against that folder's quota
   rule before anything is written, with the account's usage, counted once
   for the delivery, and the copies the same delivery already planned counted
   in. A script naming several folders therefore never takes the account past
   its limit, which is stricter than the reference: there each copy is checked
   on its own and several copies of one message can cross the limit together.
   A copy into a shared or public folder is not counted in the recipient's
   quota and does not take the recipient's room.

   When one of the script's saves is refused, nothing the script saved stays
   and the message is kept in the default folder (INBOX, or the `+detail`
   folder), checked against its own rule. When that folder has no room either,
   the delivery is refused with the quota reply and the mailbox holds nothing.
   A save that fails for another reason after its check behaves the same way:
   the copies already written are removed first. A delivery is never answered
   with success while no copy was stored, and never refused while a copy stays
   behind. [Quota warnings](#quota-warnings) fire once per delivery, after its
   copies are written, for what was written.

   Only once the delivery is accepted does the script's mail go out: its
   `redirect` and pipe actions, then vacation replies, notifications and
   reports. A refused or failed delivery sends nothing, and the sender's retry
   sends it once. A full mailbox whose script only redirects stores nothing,
   so the message is forwarded and the delivery accepted. When a refused save
   falls back to the default folder, the delivery is accepted and the script's
   mail goes out; the reference cancels it there. A `redirect` without `:copy`
   that cannot be sent, with the message stored nowhere else, keeps it in the
   default folder, checked against its quota.
2. **IMAP QUOTA extension** (`protocol.imap.imap_quota`) - RFC 9208
   `GETQUOTA` / `GETQUOTAROOT` + the `QUOTA` capability. A **client-facing query
   only, no enforcement** (the reference's `imap_quota` plugin registers only the
   commands). Toggle it independently of the engine - you can enforce without
   advertising the extension, or advertise it without enforcing.
   A `QUOTA` response lists `STORAGE` and `MESSAGE` only when the user has a
   limit for them: a user without limits gets the root with an empty list,
   `* QUOTA "User quota" ()`, the accounts JMAP `Quota/get` lists nothing for.
   A limit of `0` would tell a client the mailbox is full.

In the chart the engine is off by default (`quota.enabled: false`) and the extension on
(`protocol.imap.imap_quota: true`).

## quota_clone (external mirror)

`quota_clone` mirrors the current usage into external dicts for **external**
consumers outside the mail server (provisioning DB, dashboard). It is **not**
part of enforcement - enforcement always reads the index; yarilo's own
quota-status opens the mailbox. The mirror is advisory and never the source of
truth.

The trigger matches the reference plugin: on a usage-changing event (save /
copy / expunge) the session marks the mirror dirty and, at most once per
`quota_clone_flush_delay` seconds, reads the authoritative count and writes it
out; a final flush runs on session close. Only **active** users (with an open
session) are mirrored - there is no full-user sweep.

yarilo's enhancement over the single-dict reference is a **multi-dict fan-out**:
several targets are written in parallel (e.g. SQL + Redis at once), each
best-effort - a failing target is logged and never blocks the others or the
authoritative path.

```yaml
quota:
  quota_clone_dicts: [quota_clone_sql, quota_clone_redis]  # names from dicts:
  quota_clone_flush_delay: 10
dicts:
  quota_clone_sql:   { driver: sql,   ... }
  quota_clone_redis: { driver: redis, ... }
```

Keys written per user: `priv/quota/storage` (bytes) and `priv/quota/messages`
(count) - the same layout the reference's clone uses, so existing external readers
work unchanged.

## Configuration

Two independent toggles - in the chart the engine defaults off, the extension on:

```yaml
quota:
  enabled: true                    # engine: enforce on every save (APPEND/COPY/MOVE, LMTP, quota-status)
  quota_name: "User quota"               # quota-root name in GETQUOTA / GETQUOTAROOT
  quota_exceeded_message: "Quota exceeded (mailbox for user is full)"  # over-quota rejection text
  quota_mail_size: ""                    # reject any single message larger than this ("50M"); ""/"0" = unlimited
protocol:
  imap:
    imap_quota: true   # IMAP QUOTA extension: advertise QUOTA + answer GETQUOTA (query only)
```

`quota_mail_size` is independent of the usage limit and applies even without a
per-user `quota_rule`. Over IMAP its rejection carries a distinct "exceeds max mail size"
text, so a client can tell "message too large" from "mailbox full". Over LMTP it is
offered as `SIZE` and enforced while the message is read (see LMTP). The
`quota-status` policy service additionally honours `quota_status.recipient_delimiter`
(default `+`) when deriving the target folder from the recipient detail part.

No dict is needed - usage is summed from the index. Set a per-user limit in the SQL passdb:

```sql
UPDATE yarilo_users SET quota_rule = '*:storage=5G' WHERE username = 'alice@example.com';
```

The `quota_rule` column can hold a comma-separated list of rules.

### Quota rule format

```
[<mailbox>:]<resource>=<limit>
```

| Example | Meaning |
|:--------|:--------|
| `*:storage=5G` | 5 GiB storage limit (all mailboxes) |
| `*:storage=500M` | 500 MiB limit |
| `*:messages=100000` | 100 000 message limit |
| `*:storage=0` | Unlimited storage |

Units: `K` (KiB), `M` (MiB), `G` (GiB), `T` (TiB). Plain integer
is bytes. `0` means unlimited. Multiple rules are comma-joined in
the SQL column; the last `*:storage=` rule wins.

### Site-wide policy options

These are global `quota:` config (not per-user rules) and layer on top of the
resolved per-user limits:

<!-- @settings quota.quota_storage_percentage quota.quota_message_percentage quota.quota_storage_extra quota.quota_storage_grace quota.quota_ignore_unlimited quota.quota_mailbox_count quota.quota_mailbox_message_count quota.quota_hidden -->

Effective storage limit = `rule_limit · quota_storage_percentage/100 + quota_storage_extra`.
The scaled limit is what GETQUOTA reports and what every enforcement point checks. On LMTP
delivery, and in the quota-status policy service, `quota_storage_grace` lets the delivery
that crosses this limit through. It does not raise the limit. The grace is a size
(`10M`) or a percentage of the effective limit (`10%`, from 1 to 100); with
`quota_storage_percentage: 50` on a 1 GB rule and `quota_storage_grace: 10%`, the limit is
500 MB and the delivery that crosses it is taken up to 550 MB.

### Quota warnings

`quota_warning` runs an action when a user's usage **crosses** a percentage of
their limit - the same edge-trigger as the reference `quota_warning_match`
(fires once on the transition, not repeatedly while over). The action is a
program in `quota_warning_bin_dir` (mirrors `sieve_execute_bin_dir`), run
best-effort; when no bin dir is set the crossing is only logged.

```yaml
quota:
  quota_warning_bin_dir: "/usr/lib/yarilo/quota-warning"
  quota_warning_exec_timeout: 10
  quota_warnings:
    - quota_warning_name: "storage90"
      quota_warning_resource: storage      # storage | message
      quota_warning_threshold: over        # over | under
      quota_warning_percentage: 90         # % of the user's limit
      quota_warning_execute: "warn-user"   # program name in the bin dir
```

The program is located by bare name inside the bin dir (a path separator is
rejected) and receives the crossing context via the environment: `USER`,
`HOME`, `HOST`, `QUOTA_WARNING_NAME`, `QUOTA_RESOURCE`, `QUOTA_THRESHOLD`,
`QUOTA_PERCENTAGE`, `QUOTA_USAGE`, `QUOTA_LIMIT`.

`over` crossings fire on save (IMAP APPEND/COPY/MOVE, LMTP delivery); `under`
crossings fire on the IMAP expunge that drops usage back below the threshold.

## External over-quota flag

Keeps an external "over quota" flag in sync so an MTA can reject mail to
over-quota users without querying the mail server. At **login** (IMAP) the actual
over-quota state is compared to the userdb `quota_over_flag`; on a mismatch a
program updates the external flag.

```yaml
quota:
  quota_warning_bin_dir: "/usr/lib/yarilo/quota-warning"   # shared with warnings
  quota_over_status_mask: "TRUE"          # wildcard the userdb flag is matched against
  quota_over_status_lazy_check: false     # true = defer to the first quota op
  quota_over_status_execute: "sync-flag"  # program in the bin dir
```

- `quota_over_flag` (userdb) is the stored flag. `flagged` = it is non-empty and
  matches `quota_over_status_mask` (case-insensitive `*`/`?` glob).
- `actual` = usage ≥ limit for any resource.
- On `actual != flagged` the program runs with `USER`, `HOME`, `HOST`,
  `QUOTA_OVER_FLAG` (the stale value), `QUOTA_OVER` (`yes`/`no`) in the
  environment. The check runs once per session and only while the userdb flag is
  still fresh (login within 10 s).
- Empty `quota_over_status_mask` disables it. Currently wired for IMAP logins
  (POP3 lacks the usage-count path - a separate task).

## quota-status actions

Every answer of the `yarilo-quota-status` policy service is a setting under
`components.quotaStatus` in the chart (`quota_status:` in `yarilo.yaml`). In the
over-quota and too-large actions, `%{error}` is replaced by the reason.

**The service needs `quota_status.auth_master_addr`** - the `yarilo-auth` master
listener it looks recipients up through. Without it the service answers
`quota_status_success` for every recipient: it checks no limit, applies no
`default_quota_rules` and refuses no unknown user.

From 2.4.2 the chart fills it in: with `components.quotaStatus.auth_master_addr`
empty it renders the release's auth service on `components.auth.masterListen`.
**In 2.4.1 the chart leaves it empty**, so set it there:

```yaml
components:
  quotaStatus:
    enabled: true
    auth_master_addr: "yarilo-auth:9102"   # <release>-auth, components.auth.masterListen
```

The service's other settings:

<!-- @settings quota_status.listen quota_status.recipient_delimiter quota_status.default_quota_rules quota_status.alias_dict quota_status.alias_max_hops -->

<!-- @settings quota_status.quota_status_success quota_status.quota_status_overquota quota_status.quota_status_toolarge quota_status.quota_status_nouser -->

The default refusal `554 5.2.2` is permanent: the MTA bounces the message to the
sender at once. To have the MTA keep it queued and retry instead, set for example
`quota_status_overquota: "DEFER_IF_PERMIT %{error}"` or
`"452 4.2.2 %{error}"`.

When the size is not known yet (an MTA asking at `RCPT` without a `SIZE`), the
check counts one byte, so a mailbox already at or over its limit is still refused.

A userdb lookup that fails, or a mailbox that cannot be counted, answers
`DEFER_IF_PERMIT` with the reason. The MTA retries later; it neither accepts the
message unchecked nor bounces it.

A request without a recipient, such as Postfix's end-of-message call, answers
`DUNNO`.

## IMAP wire (RFC 9208)

When `protocol.imap.imap_quota` is on the server advertises:

```
* CAPABILITY ... QUOTA
```

Client commands:

```
C: A1 GETQUOTAROOT INBOX
S: * QUOTAROOT INBOX "User quota"
S: * QUOTA "User quota" (STORAGE 1024 5242880 MESSAGE 42 0)
S: A1 OK GETQUOTAROOT completed

C: A2 GETQUOTA "User quota"
S: * QUOTA "User quota" (STORAGE 1024 5242880 MESSAGE 42 0)
S: A2 OK GETQUOTA completed

C: A3 SETQUOTA "User quota" (STORAGE 10485760)
S: A3 NO [NOPERM] Permission denied
```

`STORAGE` values are in kibibytes (1 KiB = 1024 bytes). `MESSAGE`
values are raw counts. Limit `0` means unlimited.

`SETQUOTA` is always rejected - limits are operator-managed only.

## Enforcement

When a user is over quota, `APPEND` returns (text from `quota.quota_exceeded_message`):

```
NO [OVERQUOTA] Quota exceeded (mailbox for user is full)
```

A message larger than `quota.quota_mail_size` is rejected regardless of usage with a
distinct text:

```
NO [OVERQUOTA] Requested allocation size 1200000 exceeds max mail size 1048576
```

The check reads current usage from the index. On a transient read error
it is skipped (fail-open) so an I/O blip does not block delivery.

## Admin API

```sh
# Show current usage (summed from the index)
yarctl backend quota show alice@example.com

# Force-rebuild each folder's aggregate from records, then report
yarctl backend quota recalc alice@example.com
```

These call `GET /api/backend/quota/show` and `POST /api/backend/quota/recalc`
on `yarilo-backend-api`. There is no `set` - usage is computed, not stored.

### Recalc

The index self-heals on load (the O(1) validity check), so `recalc` is only
needed to force a rebuild after suspected aggregate corruption. It reopens each
folder, recomputes `hdr-vsize` from the per-record vsize, and returns the sum.
It also drops the account's folder count summary, so the next delivery counts
every folder from its index and writes the rows afresh.

### Inspecting the quota_clone mirror

`quota_clone` mirrors the authoritative usage into one or more external dicts
(SQL + Redis fan-out). To confirm the fan-out is coherent or debug a divergent
target:

```sh
# List the configured clone backends
yarctl backend quota clone list

# Read what one backend holds for a mailbox (advisory mirror)
yarctl backend quota clone get quota_clone_mysql alice@example.com
```

These call `GET /api/backend/quota/clone/list` and
`GET /api/backend/quota/clone/get?backend=<name>&user=<user>`, which reads
`priv/quota/storage` + `priv/quota/messages` from that dict, scoped per user.
`backend` is restricted to the configured clone list - for arbitrary dicts use
`yarctl backend dict lookup` ([yarctl](/operations/yarilo_admin#backend-dict)). The returned value is an **advisory mirror**;
the authoritative usage is `quota show`, summed from the index.

## Helm

```yaml
# values.yaml
quota:
  enabled: true        # enforce
  quota_grace: "10M"   # the chart's name for quota_storage_grace
protocol:
  imap:
    imap_quota: true   # advertise the QUOTA extension
```

The chart's `quota:` block uses the `yarilo.yaml` key names with one exception:
the storage grace is `quota.quota_grace` in the values, rendered as
`quota_storage_grace`. From 2.4.2 a `quota.quota_storage_grace` in the values
fails the render and names `quota_grace`; in 2.4.1 it is dropped without a
warning.

The `yarilo-quota-status` pod mounts the mail PV read-only so it can open
recipient mailboxes; set `quota_rule` in the passdb schema.
