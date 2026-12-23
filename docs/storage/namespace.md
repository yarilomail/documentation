---
title: "IMAP namespaces: personal, shared, other users"
description: "How yarilo implements IMAP NAMESPACE (RFC 2342, RFC 9051): personal, other users' and shared namespaces, hierarchy separators, prefixes and config keys."
---

# Namespaces

yarilo supports the three RFC 9051 namespace classes:

| Class | Typical prefix | Purpose |
|:---|:---|:---|
| **Personal** | `""` | The user's own mailboxes (INBOX + everything created via CREATE). |
| **Other Users** | `user/` | Read/write access to another user's mailboxes, gated by ACL. |
| **Shared** | `Shared/` | Folders shared between groups of users (or all users), gated by ACL. |
| **Public** (a variant of Shared) | `Public/` | Folders accessible to every authenticated user. |

Personal, shared and public namespaces carry their own storage. Other
users' mailboxes are reached through an **owner-templated** namespace
(`prefix: "user/%u/"`, see [below](#owner-templated-namespaces)), which
resolves each owner's storage on demand. A `type: other` namespace with a
fixed prefix has no owner to resolve: `SELECT` under it answers `NO`.

Access control (RFC 4314) is implemented and enforced on every path, and
it is **off by default** (`acl.enabled: false`). A shared, public or other
users namespace needs it: with ACL off every authenticated user would read,
write and expunge everything under it, so a configuration that declares one
with `acl.enabled: false` is refused at startup, naming the namespace and the
key. A folder everyone may read is a grant of `anyone lrs`, not ACL turned
off.

With `acl.enabled: true`, rights are checked on `SELECT`, on every read
and write, and on `LIST` - a user without the lookup right does not learn
the mailbox exists. Some enforcement gaps remain for cross-user delivery, so treat that
issue as the list of what is not yet covered rather than as a statement
that nothing is.

---

## YAML schema

```yaml
namespaces:
  - type: personal              # required: personal | other | shared
    prefix: ""                  # mailbox name prefix; "" reserved for personal
    separator: "/"              # one character; different per-namespace allowed
    list: "yes"                 # LIST exposure: yes | children | no - quote it
    subscriptions: true         # track SUBSCRIBE state for this namespace
    inbox: true                 # owns the magic "INBOX" mailbox (set on exactly one)
    location: "maildir:%h"      # storage URL; varexpand %u/%h/%n/%d/%i
    hidden: false               # keep out of the NAMESPACE response
    mailboxes:                  # made for every user; see "Configured mailboxes"
      Sent:  { auto: subscribe, special_use: "\\Sent" }
      Junk:  { auto: create,    special_use: "\\Junk" }
```

`list` takes exactly `yes`, `children` or `no`. A boolean - `true`, `false`,
or an unquoted `yes`/`no` where the YAML reader treats it as one - is
refused at startup with `unknown list mode`. Left out, it is `children` for
an owner-templated prefix and `yes` for any other.

`location:` may be written as the pair `mail_driver:` and `mail_path:`, the
spelling a 2.4 configuration already has. Giving both forms for one namespace
is refused at startup rather than resolved by precedence.

`mail_index_path:` says where this namespace writes its indexes, the split
spelling of the location's `INDEX=` option. It is what lets one definition
directory be shared, read-only, by every user: the mailboxes are read from
`mail_path` and the indexes written under the user. Set without a store to
put an index in, it is refused at startup.

`hidden: true` takes the namespace out of the `NAMESPACE` response and does
nothing else: `LIST`, `SELECT` and everything under the prefix answer exactly
as before. It is for a namespace a client should not be told to go looking in
on its own, while anything that knows the name may still use it.

`hidden:` and `list:` are often set together but are not the same setting,
and neither reaches into the other's reply:

| | `NAMESPACE` | `LIST "" "*"` | `LIST "" "Virtual/*"` |
|---|---|---|---|
| default | advertised | listed | listed |
| `hidden: true` | not advertised | listed | listed |
| `list: "no"` | advertised | not listed | listed |

A `list: "no"` namespace at the root prefix (`""`) answers only a pattern
with no wildcard in it.

## Configured mailboxes (`mailboxes`)

A namespace can name mailboxes that every user has. A client that does not
set up its own folders (Outlook, older mobile clients, JMAP clients that need a
Sent mailbox to send) then finds Sent, Drafts and Trash on its first login,
instead of picking places for them on its own.

### The default set

Without a `mailboxes` block, the namespace that owns INBOX makes Sent, Drafts,
Trash and Junk for every user, each subscribed and marked with its special use.
A server with no `namespaces` at all does the same. This is the block it
stands for:

```yaml
    mailboxes:
      Sent:   { auto: subscribe, special_use: "\\Sent" }
      Drafts: { auto: subscribe, special_use: "\\Drafts" }
      Trash:  { auto: subscribe, special_use: "\\Trash" }
      Junk:   { auto: subscribe, special_use: "\\Junk" }
```

- A `mailboxes` block of your own replaces the whole set. To keep the four and
  add a fifth, list all five.
- `mailboxes: {}` makes none.
- Other namespaces, a personal view such as a virtual namespace included, get
  no default set.
- A default mailbox the user deletes is made again the next time it is listed
  or opened.

Name the mailboxes yourself, with their own `auto` modes:

```yaml
namespaces:
  - type: personal
    prefix: ""
    separator: "/"
    inbox: true
    mailboxes:
      Sent:   { auto: subscribe, special_use: "\\Sent" }
      Drafts: { auto: subscribe, special_use: "\\Drafts" }
      Trash:  { auto: subscribe, special_use: "\\Trash" }
      Junk:   { auto: create,    special_use: "\\Junk" }
      Archive: { auto: create,   special_use: "\\Archive" }
```

<!-- @settings namespaces[].mailboxes.* -->

**When a mailbox is made.** The storage layer makes it the first time a mailbox
is opened or listed for the user, whichever server does it: IMAP `LIST`,
`SELECT` or `STATUS`, JMAP `Mailbox/get`, or an LMTP delivery to it. A
JMAP-only client on a fresh account sees the mailboxes without any IMAP
session first.

**Subscriptions.** `subscribe` writes the subscription once, when the mailbox
is made, and never again. A user who unsubscribes stays unsubscribed. A
mailbox the user created on their own before the server made it is left as it
is: no subscription is added, and its `special_use` still applies. The
subscription file keeps its format: sorted full names, one per line, no
header. If the file in that place belongs to another implementation (a
version-2 file with its header), the server does not convert it to add a
subscription of its own. The mailbox is still made.

**Where `auto` is allowed.** In the personal namespace, in a personal namespace
with its own `location`, and in a shared namespace with a fixed `location`.
Startup refuses it in an owner-templated namespace (its store belongs to
each owner) and in a virtual one (a virtual mailbox is made by its
configuration file).

**`special_use` and `imap_special_use_defaults`.** At startup the two become one
map. A name that both give the same attribute appears once. A name they give
different attributes refuses startup, and the message names the mailbox and
both values. `special_use` outside the personal namespace refuses startup.

**Admin API.** `folder/list` shows configured mailboxes that do not exist yet
as present, with their special use, and makes nothing. It is a read. See
[BACKEND-API](/architecture/backend_api).

### Expunge rules

A folder can remove its own old mail: Trash after 30 days, Junk after two
weeks, or a folder that keeps only its newest thousand messages.

```yaml
    mailboxes:
      Trash: { auto: subscribe, special_use: "\\Trash", autoexpunge: 30d }
      Junk:  { auto: subscribe, special_use: "\\Junk",  autoexpunge: 2w }
      Alerts: { auto: create, autoexpunge_max_mails: 1000 }
      "Archive/*": { auto: "no", autoexpunge: 52w }
```

- **Age** (`autoexpunge`): a message goes once its save date is older than the
  rule. In a folder renamed later, the rename time counts when it is newer, so
  mail moved into Trash by renaming its folder gets the full period.
- **Count** (`autoexpunge_max_mails`): above the count, the oldest messages go,
  whatever their age.
- With both, the count rule goes first and the age rule then takes what is
  left. Either way the oldest messages go first, in batches of
  [`storage.autoexpunge_batch`](#storage.autoexpunge_batch).
- **Masks.** A name with `*` or `?` applies the rule to every folder it
  matches; it must have `auto: "no"`, since no folder can be made from a mask.
- **Where a rule is allowed.** In the personal namespace, and in a namespace
  with a store of its own. Startup refuses a rule in a virtual namespace and
  in a namespace that shares the personal store.
- Access rights do not apply: a rule removes messages that the user's own
  rights would not let them remove.
- What goes is expunged as a client's `EXPUNGE` would be: quota and the full
  text index follow, and open sessions on the folder are told.

**When the rules run.** For one user, after an IMAP or POP3 session ends (the
client is disconnected first and does not wait) and after an LMTP delivery to
the user. A run first reads only the folder's message count and its oldest
save date, and takes the user's lock only when something is due. If another
process holds that lock, the run skips the user; the next session or delivery
runs the rules again. Nothing runs while the server is shutting down.

Mailboxes no one logs in to and nothing is delivered to are left as they are.
For those, run the rules from a schedule:
[`yarctl backend autoexpunge run`](/operations/yarilo_admin#backend-autoexpunge),
or in Kubernetes the chart's CronJob,
[`components.backendAPI.autoexpungeJob.schedule`](#components.backendAPI.autoexpungeJob.schedule).
On a single host, a cron line does the same:

```
17 3 * * * yarctl backend autoexpunge run --all
```

Each run that removes something logs one line per user with the count by
folder, and the counter `yarilo_autoexpunge_messages_total` counts the
messages by `trigger` (`imap`, `pop3`, `lmtp`, `command`) and `rule` (`age`,
`count`).

A folder deleted while a rule works on it is not a warning: there is nothing
left to expunge. The run logs it at Debug, and the counter
`yarilo_mailbox_folder_gone_total` counts it by `site`: `autoexpunge` and
`autoexpunge-check` for the rule, `expunge-hold` and `expunge-read` for the
expunge, `align-uid-space` and `reconcile` for the open of the folder.

<!-- @settings storage.autoexpunge_batch storage.autoexpunge_rename_stamp_skew components.backendAPI.autoexpungeJob.schedule components.backendAPI.autoexpungeJob.timeZone components.backendAPI.autoexpungeJob.startingDeadlineSeconds components.backendAPI.autoexpungeJob.activeDeadlineSeconds components.backendAPI.autoexpungeJob.backoffLimit components.backendAPI.autoexpungeJob.successfulJobsHistoryLimit components.backendAPI.autoexpungeJob.failedJobsHistoryLimit -->

> **Behaviour change.** Earlier versions subscribed every folder a client
> selected. They no longer do: a subscription comes only from `SUBSCRIBE`, or
> from a `subscribe` mailbox when the server makes it. A client that relied on
> `SELECT` to subscribe a folder now has to subscribe it.

### Default (when `namespaces:` is omitted)

```yaml
namespaces:
  - type: personal
    prefix: ""
    separator: "/"
    list: "yes"
```

Equivalent to pre-v1.20 behaviour - the IMAP `NAMESPACE` response is
`* NAMESPACE (("" "/")) NIL NIL`.

### Personal + Shared + Other Users (reference-style)

```yaml
namespaces:
  - type: personal
    prefix: ""
    separator: "/"
    list: "yes"
    inbox: true
    location: "maildir:%h"

  - type: shared
    prefix: "Shared/"
    separator: "/"
    list: "yes"
    location: "maildir:/var/yarilo/shared"

  - type: other                # the reference's "Other Users" namespace
    prefix: "user/%u/"         # %u ⇒ owner-templated (client sees "user/alice/INBOX")
    separator: "/"
    list: children             # the default for an owner-templated prefix
    location: "maildir:%h"     # %h/%u/%n/%d expand against the OWNER (alice)
```

### Owner-templated namespaces

When a namespace `prefix` contains the owner variable `%u` (e.g. `user/%u/`),
the namespace is **owner-templated** - `%n` and `%d` are not owner variables
in a prefix: the `%u/%n/%d/%h` variables
in its `location` expand against the **owner** whose name fills the prefix slot,
not the logged-in user. Accessing `user/alice/Sent` extracts `owner = alice`,
looks alice up in the userdb, and resolves `location` against alice's storage.
The owner's own session has implicit full rights; a peer is gated by the
owner's ACL. Fixed prefixes (no variable, e.g. `Shared/`, `Public/`) are
unaffected and resolve to one path for everyone.

The owner is resolved when its mailbox carries the same farm tag (same PV)
as the session's - standalone and single-farm deployments. An owner on a
**different farm tag** is not reachable yet. `LIST ""
"user/%"` lists the owners who granted the caller something when
`acl_sharing_map` names a dict for the owner registry; without it, an owner is
reached only by naming it. See [Owner-templated shared namespaces + dynamic per-owner resolution](/storage/owner_shared_ns) for
the design.

Wire shape (post-AUTHENTICATE):

```
C: A1 NAMESPACE
S: * NAMESPACE (("" "/")) (("user/" "/")) (("Shared/" "/"))
S: A1 OK NAMESPACE completed
```

---

## Per-namespace separator

yarilo follows the reference: each namespace MAY use a different separator.

| Field | Constraint |
|:---|:---|
| `separator` | exactly one character. Missing, or more than one character, → `.`, with a warning at startup for the latter. The chart also defaults it to `.`. Only when `namespaces:` is omitted altogether is the single default namespace `/`. |

Useful when migrating from a legacy the reference deployment that used `.` for
personal mailboxes (mbox legacy) and `/` for shared:

```yaml
namespaces:
  - type: personal
    prefix: ""
    separator: "."
    list: "yes"
  - type: shared
    prefix: "Shared/"
    separator: "/"
    list: "yes"
```

---

## Storage layout

Each namespace's storage is rooted at its `location:`. The operator
mounts (or pre-creates) the path; yarilo creates the per-folder
maildir tree on the first `CREATE` / `APPEND`.

```
/var/mail/vhosts/<domain>/<user>/          ← personal (per-user, existing layout)
  Maildir/
    .index
    cur/  new/  tmp/
    .Sent/...

/var/yarilo/shared/                        ← shared (one root per install)
  marketing/
    announcements/
      .index
      cur/  new/

/var/yarilo/public/                        ← public (one root per install)
  announcements/...
```

For multi-pod backend deployments the namespace roots must be on
shared storage (NFS/CephFS RWX) so all replicas see the same shared
folder tree. The standalone helm chart leaves shared roots **empty by
default** - operators opt in by populating `cfg.Namespaces` and
mounting a PV at the chosen `location:`.

## Quota interaction

A save is checked against the quota of the **session's** user, whichever
namespace it lands in: an `APPEND` to `user/alice/INBOX` by bob counts against
bob's limit, while the message itself is stored, and later counted, in alice's
mailbox. Owner-paid quota is not implemented, and shared or public namespaces
have no quota root of their own - `quota:` has no per-namespace setting. See
[Quota](/storage/quota).

---

## Current limits

| Behaviour | Status |
|:---|:---|
| `RENAME` across namespaces (`foo` → `Shared/foo`) | refused with `NO` |
| An owner whose mailbox is on another farm tag | not reachable |
| A `type: other` namespace with a fixed prefix | `NO`: there is no owner to resolve; use an owner-templated prefix |
| Owner variables other than `%u` in a prefix | not supported |

Everything else - `SELECT`, `APPEND`, `FETCH`, `STORE`, `EXPUNGE`, `SEARCH`,
`COPY`/`MOVE` between namespaces, `RENAME` within one, metadata, `LIST`
across every configured namespace, and per-namespace subscriptions
(`subscriptions-<prefix>` beside the personal `subscriptions`) - works on
shared, public and owner-templated namespaces, gated by ACL.

## Virtual mailboxes

A namespace with `location: "virtual:%h/virtual"` holds virtual mailboxes:
each is defined by a configuration file listing other folders and the `SEARCH`
rules that pick messages from them. See [Virtual Mailboxes](/features/virtual).

One definition can serve every user. The definitions live in a directory of
their own, read-only, and `mail_index_path` sends the indexes under each
user's home:

```yaml
namespaces:
  - type: personal
    prefix: "Virtual/"
    separator: "/"
    hidden: true
    list: "no"
    mail_driver: virtual
    mail_path: /etc/yarilo/virtual
    mail_index_path: "%h/index/virtual"
```

The type is `personal` even though the definitions are shared: what the
mailboxes show is the user's own mail, which is what RFC 2342 calls personal.
Only the definition files are common to everyone.

In the chart, `virtual_definitions:` carries those files, one key per
mailbox, and mounts them at `/etc/yarilo/virtual` in every backend container.

## Mixed storage drivers across namespaces

The `location:` URL's driver prefix is honoured per-namespace.
When a namespace declares a `location:` whose driver differs from
the globally-configured `storage.mail_driver`, yarilo constructs a
separate `MailboxBackend` instance of the requested driver and
routes that namespace's ops through it. Namespaces using the same
non-default driver share their backend instance.

Examples that work out of the box:

```yaml
storage:
  mail_driver: maildir              # personal default (existing layout)

namespaces:
  - type: personal
    prefix: ""
    separator: "/"
    list: "yes"
    # personal inherits maildir from storage.mail_driver
  - type: shared
    prefix: "Shared/"
    separator: "/"
    list: "yes"
    location: "mdbox:/var/yarilo/shared"   # shared uses mdbox
  - type: shared
    prefix: "Public/"
    separator: "/"
    list: "yes"
    location: "dbox:/var/yarilo/public"    # public uses dbox
```

What it gives you: each namespace gets the storage format best
suited for its access pattern (e.g. mdbox's coalesced storage for
high-volume shared folders, maildir's per-message files for
per-user personal mailboxes that backup tools handle file-by-file).

Constraints:
- `IndexBackend` is uniform (fileindex) across all namespaces;
  yarilo does not switch index implementations per namespace.
- The configured driver in `location:` must be one of
  `maildir`, `sdbox` (or `dbox`), `mdbox`, `virtual`. Mismatched / unknown driver names
  fail at backend startup so a typo does not silently fall back
  to maildir.

## Helm

The chart renders `namespaces:` from the values of the same name. From 2.4.2
it renders `list` only when it is set, so an omitted one keeps the default
above, and it turns an unquoted `yes`/`no` (a YAML boolean to Helm) back into
`yes`/`no`. **In 2.4.1** quote `list` and set it on every entry: that chart
renders an omitted `list` as `false` and an unquoted `yes` as `true`, and the
pods then refuse to start.

```yaml
namespaces:
  - type: personal
    prefix: ""
    separator: "/"
    list: "yes"
    inbox: true
```
