---
title: "IMAP server configuration (IMAP4rev2)"
description: "IMAP configuration for yarilo: IMAP4rev2 (RFC 9051) with IMAP4rev1 compatibility, supported extensions, listener ports, TLS modes and protocol settings."
---

# IMAP configuration

Yarilo implements IMAP4rev2 (RFC 9051) with backward compatibility to IMAP4rev1 (RFC 3501).

Listeners: `services.imaps_login` (implicit TLS, port 993) and `services.imap_login` (STARTTLS, port 143) on `yarilo-imap-login`; the backend behind it listens on `services.imap`.
See [Services configuration](/architecture/services) for listener-level settings (port, ssl_mode, haproxy_protocol, etc.).

---

## `protocol.imap`

Protocol-level behaviour, shared across both IMAP listeners.

<!-- @settings protocol.imap -->

### `imap_logout_format` variables

| Variable | Description |
|:---|:---|
| `%{deleted}` | Number of messages marked `\Deleted` in the session. |
| `%{expunged}` | Number of messages expunged (removed from disk). |
| `%{fetch_hdr_count}` | Number of header fetch operations. |
| `%{fetch_hdr_bytes}` | Bytes transferred for header fetches. |
| `%{fetch_body_count}` | Number of body fetch operations. |
| `%{fetch_body_bytes}` | Bytes transferred for body fetches. |

Example:

```yaml
protocol:
  imap:
    imap_logout_format: "in=%{fetch_hdr_bytes}+%{fetch_body_bytes} expunged=%{expunged}"
```

---

## Recent messages

A message is `\Recent` to the first session that selects its folder after the message arrives (RFC 3501). That session sees it in `* n RECENT`, in `FLAGS` and in `SEARCH RECENT`, `NEW` and `OLD`. Every later session sees it as old.

- `SELECT` takes the folder's recent messages. Mail that arrives while the folder is selected is recent to that session.
- `EXAMINE` and `STATUS (RECENT)` report the recent messages and leave them for the next `SELECT`.
- A virtual mailbox has recent messages of its own and is taken the same way. A folder its configuration names with `+` gives up its recent messages to that `SELECT`; see [Virtual Mailboxes](/features/virtual).
- A client cannot set `\Recent`: `STORE` and `APPEND` with it are answered `BAD`.

IMAP4rev2 removed `\Recent`. After `ENABLE IMAP4rev2` the session gets no `RECENT` response and no `\Recent` flag. Its `SELECT` still takes the recent messages, so a later IMAP4rev1 session sees them as old.

Each folder's index records which messages are no longer recent. An index written before this record existed reports every message as recent once, to the first `SELECT`.

---

## Compression

After login the server advertises `COMPRESS=DEFLATE` (RFC 4978) while [`compress_deflate`](#protocol.imap.compress_deflate) is on, which is the default. A client that sends `COMPRESS DEFLATE` gets everything after the tagged `OK` compressed in both directions. Compression pays on slow or metered links; on a fast one it mostly costs CPU.

The work is done by `yarilo-imap-login`, not by the backend. The backend checks the command and passes it on, and the login pod answers it, compresses what it sends and decompresses what it reads:

- each reply is compressed with its own earlier part as the dictionary, and the dictionary is dropped after every tagged response and whenever the backend goes quiet, so a session waiting in `IDLE` holds no compression memory;
- decompressing the client's side holds a 32 KiB window for as long as the session is compressed;
- a second `COMPRESS` is answered `NO [COMPRESSIONACTIVE]`, and a mechanism other than `DEFLATE` `NO`.

Size `yarilo-imap-login` for the compressed sessions it carries. When its memory runs short, [`compress_memory_guard`](#protocol.imap.compress_memory_guard) answers `COMPRESS` with `NO [LIMIT]`: the session goes on uncompressed and the client may ask again later.

The login pod and the backend agree on compression when the session opens. A backend from an older release does not take part, and `COMPRESS=DEFLATE` is then not advertised, so the login pods and backends of a rolling upgrade can run different versions.

The login pod exports `yarilo_login_compress_sessions` (compressed sessions now), `yarilo_login_compress_refused_total` (refusals, by `reason`: `memory` or `active`) and `yarilo_login_compress_bytes_total` (bytes into the compressor and out of it to clients, by `direction`).

---

## Session resume after a backend restart

When a backend pod stops, `yarilo-imap-login` keeps the client's IMAP sessions. It opens each session again on the backend that the director names, and the client stays connected. A backend restart, a rolling upgrade or a node loss then does not close the IMAP clients.

The backend sends the login pod the state of each session when the state changes: the selected folder, the messages and flags the client knows, the saved search result (RFC 5182), the enabled extensions and the NOTIFY settings. The new backend opens the session from this state. It sends the client the flag changes and new messages that the client did not see, as on a `NOOP`. It sends `EXPUNGE` responses only at the points where RFC 9051 §7.5.1 permits them.

Commands that were in progress when the connection broke:

- `IDLE` continues. The client gets no new `+`.
- A `FETCH` that was sending message data continues from the byte where it stopped, if the message did not change.
- `FETCH`, `SEARCH`, `STATUS`, `NOOP`, `LIST`, `LSUB`, `NAMESPACE`, `CAPABILITY`, `ID`, `GETQUOTA`, `GETQUOTAROOT`, `GETMETADATA` and `CHECK` are sent again to the new backend.
- Other commands get `NO [UNAVAILABLE]`. The client can send them again.

Commands that the client sends during the resume wait in the login pod, at most [`resume_held_commands`](#login.resume_held_commands). The login pod tries the backend at the pace of [`readiness_touch_interval`](/installation/deployment#backend_register.readiness_touch_interval) until [`backend_resume_window`](#login.backend_resume_window) ends. [`backend_user_timeout`](#login.backend_user_timeout) sets how fast the login pod finds a backend that stopped without closing its connections.

When the director removes a backend, the login pod moves each session off that backend. A session moves when no command other than `IDLE` is in progress. If a command is in progress, the session waits for its reply for at most [`backend_leave_wait`](#login.backend_leave_wait) from the removal. After this time, the login pod closes the connection to the backend and resumes the session as after a break. The commands in progress are sent again or get `NO [UNAVAILABLE]`, as in the list above. The login pod counts these connections in `yarilo_login_leave_wait_closed_total`, by `protocol`.

A session that is not resumed gets `* BYE [UNAVAILABLE]` and the client must log in again. This occurs when:

| Reason (`reason` label) | Cause |
|:---|:---|
| `password` | the user's mail is encrypted with a key from the password (`user_key: password`): the new backend cannot open it without the password |
| `not_resumable` | the backend is from an older release, which does not resume |
| `no_snapshot` | the session state was not received, or it is larger than [`imap_resume_state_max_size`](#protocol.imap.imap_resume_state_max_size) |
| `view_open` | the connection broke while the backend changed the client's view of the folder |
| `mid_line` | the connection broke in a response that cannot continue, other than `FETCH` data |
| `held_full` | the client sent more commands than `resume_held_commands` during the resume |
| `window` | no backend took the session before `backend_resume_window` ended |
| `credential` | the auth service refused the resume: the user is unknown or disabled, the login is not permitted from the client's network, or the session is no longer live |
| `refused` | the new backend cannot open the session from its state: for example, the folder's `UIDVALIDITY` changed, or the backend cannot rebuild the client's view of the folder |

A session that the client ends with `LOGOUT`, or that an administrator kicks, is not resumed.

Resume needs the key [`resume_ticket_key`](#auth_service.resume_ticket_key) on the auth service. The Helm chart generates it. An install without the chart (a single host, the FreeBSD port) must set the key itself, for example from `openssl rand -base64 36`. Without the key, the auth service writes a warning at start, the login pod asks the backend for no session state, and a backend restart closes the IMAP sessions, as in releases before 2.4.11. These sessions are not counted in `yarilo_login_sessions_dropped_total`.

The login pod exports `yarilo_login_sessions_resumed_total` and `yarilo_login_sessions_dropped_total` (by `reason`), both by `protocol`, and `yarilo_login_resume_seconds` (the time from the break to the session on the new backend). Two more counters, both by `protocol` and `reason`, show the sessions that leave no other trace of a resume:

- `yarilo_login_sessions_unresumable_total`: sessions that started outside resume although resume is on. `no_ticket`: the auth answer had no resume ticket. `no_mux`: the connection to the backend is not multiplexed.
- `yarilo_login_resume_skipped_total`: broken backend connections of a resumable session that the login pod did not try to resume. `ended`: the client is gone. `kicked`: the session was closed on purpose. `bye`: the backend sent `BYE`. `logout`: a `LOGOUT` was in progress.

<!-- @settings protocol.imap.session_survival.enabled login.backend_resume_window login.backend_leave_wait login.backend_user_timeout login.resume_held_commands auth_service.resume_ticket_key -->

---

## Message preview

After login the server advertises `PREVIEW` (RFC 8970). `FETCH … PREVIEW` returns up to 200 characters of plain text from the message's first text part, the same text JMAP gives as [`preview`](/protocols/jmap#preview):

- in `multipart/alternative`, `text/plain` is taken before `text/html`; HTML is reduced to its text, so an HTML-only message has a preview too;
- whitespace is collapsed, and quoted lines are used only when the message has nothing else;
- a message with no text part gets an empty string, not `NIL`.

The first `FETCH PREVIEW` of a message reads the message and stores the preview in the folder's index cache. Later ones, from IMAP or JMAP, answer from the cache.

`PREVIEW (LAZY)` never reads the message. A preview that is not in the cache yet is answered `NIL`, and the client asks again without `LAZY` when it wants the text.

---

## Supported IMAP extensions

[Feature coverage](/architecture/parity#imap-extensions) is the exhaustive list of what the server advertises. This table explains the ones that need it.

`IMAP4rev2` also brings `ENABLE`, `SASL-IR`, `LITERAL+`, `SEARCHRES` and `STATUS=SIZE`; `LIST-EXTENDED`, `LIST-STATUS`, `CREATE-SPECIAL-USE` and `SORT` (RFC 5256, without `SORT=DISPLAY`) are advertised too.

| Extension | RFC | Notes |
|:---|:---|:---|
| IDLE | RFC 2177 | Server-push new-mail notifications. |
| MOVE | RFC 6851 | Atomic move (no COPY + STORE + EXPUNGE round-trip). |
| CONDSTORE | RFC 7162 | `MODSEQ` flag, conditional STORE. |
| QRESYNC | RFC 7162 | Fast mailbox resync after reconnect. |
| UIDPLUS | RFC 4315 | `APPENDUID` / `COPYUID` response codes. |
| UNSELECT | RFC 3691 | Close mailbox without expunge. |
| NAMESPACE | RFC 2342 | Shared / Other Users namespaces. |
| QUOTA | RFC 9208 | Per-user storage quota. Advertised while `imap_quota` is on (the default). |
| ACL | RFC 4314 | Per-mailbox access control lists. Advertised only with `acl.enabled`. A body `FETCH` sets `\Seen` only for a reader holding `s`; with `r` alone the body is served and the flag left as it is. `SELECT` answers `[READ-ONLY]` when the reader holds none of `i`, `e`, `w`, `t`, `s`. |
| BINARY | RFC 3516 | Binary content transfer. |
| THREAD | RFC 5256 | Threading of the searched messages, both algorithms: `THREAD=REFERENCES` (ancestry from `References` / `In-Reply-To`, then joining by base subject) and `THREAD=ORDEREDSUBJECT` (base subject alone). Computed per command from message headers. |
| ESEARCH | RFC 4731 | Extended SEARCH with MIN/MAX/COUNT. |
| NOTIFY | RFC 5465 | Event-based notifications. `NOTIFY SET`/`NONE` parsed with all mailbox filters; the **selected** mailbox honours `SELECTED` / `SELECTED-DELAYED` (MessageNew / MessageExpunge / FlagChange), suppressing the unsolicited responses the client did not request (RFC 5465 §5). **Non-selected** mailbox filters (PERSONAL / INBOXES / SUBSCRIBED / SUBTREE / MAILBOXES) are watched via the `pkg/locks` event bus and their MessageNew / MessageExpunge / FlagChange activity is reported as untagged `* STATUS` (RFC 5465 §6), delivered during IDLE and before the next command's tagged response. The watched set is re-evaluated dynamically: mailboxes created, renamed or subscribed after `NOTIFY SET` join or leave the set live (via the per-user `mlist:` event key). Mailbox-level events - **MailboxName** (create / delete / rename, the last with `OLDNAME`) and **SubscriptionChange** (subscribe / unsubscribe) - are reported as untagged `* LIST` responses (RFC 5465 §5) when requested. `AnnotationChange` / metadata events are not yet reported. |
| SPECIAL-USE | RFC 6154 | `\Sent`, `\Drafts`, `\Trash` folder flags. |
| COMPRESS=DEFLATE | RFC 4978 | Compression after login, done by the login pod. See [Compression](#compression). |
| PREVIEW | RFC 8970 | `FETCH PREVIEW` and `PREVIEW (LAZY)`, from the index cache once the message has been read. See [Message preview](#message-preview). |
| ID | RFC 2971 | Server identity advertisement. Always offered before login; after login only while `imap_id_send` is non-empty. |
| OBJECTID | RFC 8474 | Stable object identifiers: `MAILBOXID` (SELECT/EXAMINE response code + STATUS item, from the folder GUID), `EMAILID` (FETCH, from the message GUID), `THREADID` (FETCH, the conversation a message belongs to; `NIL` for accounts whose threading data has not been built yet). IDs are 32 lowercase hex chars of the 128-bit GUID; they survive RENAME. |
| METADATA | RFC 5464 | Advertised only when a `metadata` dict is configured, and only to [the client networks METADATA is offered to](#protocol.imap.imap_metadata_networks) when that list names any. Server and per-mailbox annotations (GETMETADATA / SETMETADATA). A folder's `/private/specialuse` is its SPECIAL-USE attribute as `LIST` shows it, from the configured defaults or `CREATE (USE …)`; every client can read it, and `SETMETADATA` on it is `NO`. State lives in `cfg.Dicts["metadata"]` (`pkg/dict`). Keys: `priv/box/<folder_guid>/<entry>` and `shared/box/<folder_guid>/<entry>`; server-scope entries live under INBOX's GUID with a `vendor/yarilo/pvt/server/` prefix so they cannot collide with INBOX mailbox attributes. That subtree is the server's: no folder lists it at any depth, reads it by name, or writes it (`NO`). A scope root, `/private` or `/shared`, with `DEPTH 1` or `infinity` returns that scope's entries on a folder or on the server; the root holds no value, and `SETMETADATA` on it is `BAD`. |
