---
title: "POP3 server configuration: STLS, UIDL, CAPA"
description: "POP3 configuration for yarilo: RFC 1939 with STLS, UIDL, CAPA and XCLIENT, listener ports, TLS modes and the protocol-level settings behind them."
---

# POP3 configuration

Yarilo implements POP3 (RFC 1939) with STLS (RFC 2595), UIDL, CAPA, and XCLIENT.

Listeners: `services.pop3s_login` (implicit TLS, port 995) and `services.pop3_login` (STARTTLS, port 110) on `yarilo-pop3-login`; the backend behind it listens on `services.pop3`.
See [Services configuration](/architecture/services) for listener-level settings (port, ssl_mode, haproxy_protocol, etc.).

---

## `protocol.pop3`

Protocol-level behaviour, shared across both POP3 listeners.

<!-- @settings protocol.pop3 -->

### `pop3_uidl_format` variables

| Variable | Description |
|:---|:---|
| `%u` | Message UID. |
| `%v` | Mailbox UIDValidity. |
| `%f` | Filename (Maildir only). |
| `%g` | GUID (128-bit hex, dbox/mdbox). |
| `%m` | MD5 of the filename. |

Common presets:

| Format | Result example | Compatible with |
|:---|:---|:---|
| `%u.%v` | `1234.5678` | yarilo default |
| `%08Xu%08Xv` | `000004D2000016C2` | the reference |
| `%f` | `1700000000.M123P456.host:2,S` | Courier (Maildir) |

---

## Soft-delete (flag mode)

When `pop3_delete_type: flag`, messages deleted by a POP3 client are not removed from disk. Instead the flag defined by `pop3_deleted_flag` is set, and the message remains visible in IMAP. This allows users to switch between POP3 and IMAP without losing mail.

```yaml
protocol:
  pop3:
    pop3_delete_type: flag
    pop3_deleted_flag: "$POP3Deleted"
```

---

## Migration from other servers

To migrate users from Courier, qmail, or cPanel without changing UIDL values (which would cause POP3 clients to re-download all mail):

```yaml
protocol:
  pop3:
    pop3_reuse_xuidl: true
    pop3_uidl_format: "%f"      # match the source server's format
    pop3_uidl_duplicates: rename
```

---

## UIDL stability (`pop3_save_uidl`)

By default, UIDLs are computed fresh each session from `pop3_uidl_format`. If the index is rebuilt or a backend migration changes filenames, UIDLs may change - causing POP3 clients to re-download mail they already have.

Enable `pop3_save_uidl` to persist the computed UIDL for each message:

```yaml
protocol:
  pop3:
    pop3_save_uidl: true
```

UIDLs are saved to a `pop3.uidl` file next to the folder's `yarilo.index`, in the index directory (one `uid\tuidl` pair per line) at the end of each session via atomic write. On the next session, saved values are loaded and used for existing UIDs; new messages get fresh UIDLs that are then persisted.

Priority when multiple sources exist: `pop3_reuse_xuidl` header → saved index entry → format-computed value.

---

## Session locking (`pop3_lock_session`)

In multi-replica deployments (yarilo-pop3 `replicas > 1` on a shared PVC), two pods could serve the same user simultaneously - one via POP3 and one via IMAP. Enable `pop3_lock_session` to prevent this:

```yaml
protocol:
  pop3:
    pop3_lock_session: true
```

After login, the session creates `$HOME/yarilo-pop3-session.lock`. A second session for the same user on any pod that shares the filesystem will be rejected with `-ERR mailbox already in use`. The lock is released when the session ends (QUIT or disconnect). A lock older than the session idle timeout, [`pop3_idle_timeout`](#protocol.pop3.pop3_idle_timeout), is stale, and a new session takes it.

---

## Session resume after a backend restart

When a backend pod stops, `yarilo-pop3-login` keeps the client's POP3 sessions. It opens each session again on the backend that the director names, and the client stays connected. The client sees no break: the next reply comes from the new backend.

After the login, the backend sends the listing of the session to the login pod: the UIDs of the messages, in message number order. The listing stays the same for the full session, as RFC 1939 §5 specifies for the TRANSACTION state: a message that arrives after the login is not in it. Before the reply to `DELE`, `RETR` and `RSET`, the backend tells the login pod the deletion or read mark that the command sets. The new backend opens the session from the listing and these marks, so the message numbers, the `UIDL` values, the deletions and `LAST` stay the same.

Commands that were in progress when the connection broke are sent again to the new backend. This includes `DELE`, `RSET` and `QUIT`: the login pod keeps the mark of a command only after its reply, so the new backend sets the mark one time. A `QUIT` deletes the marked messages by UID. A message that is already gone counts as deleted.

A `RETR` or `TOP` that broke in the middle of the message continues on the new backend. The client gets the remaining bytes of the same reply. If the message is not in the folder on the new backend, the session ends.

A message that another session removed keeps its number in the listing. `RETR` of it gets `-ERR unable to fetch message`, as on the old backend. `LIST` and `STAT` show its size as 0.

Commands that the client sends during the resume wait in the login pod, at most [`resume_held_commands`](/protocols/imap#login.resume_held_commands). The resume uses the same settings as the IMAP resume: [`backend_resume_window`](/protocols/imap#login.backend_resume_window), [`backend_leave_wait`](/protocols/imap#login.backend_leave_wait) and [`backend_user_timeout`](/protocols/imap#login.backend_user_timeout). When the director removes a backend, a session moves at the end of the reply in progress.

With [`pop3_lock_session`](#protocol.pop3.pop3_lock_session), the lock file holds the session ID. The new backend takes the lock of the same session. When the old backend then ends its part of the session, it does not remove the lock that the new backend holds. A lock of another session stops the resume.

A session that is not resumed gets `-ERR [SYS/TEMP] Server unavailable, try again later.`, and the login pod closes the connection. If the connection broke in the middle of a reply, the login pod only closes the connection: a line in a reply would corrupt it. The `reason` label of `yarilo_login_sessions_dropped_total{protocol="pop3"}` (or `pop3s`) gives the cause:

| Reason (`reason` label) | Cause |
|:---|:---|
| `not_resumable` | the backend is from an older release, or the listing is larger than [`pop3_resume_state_max_size`](#protocol.pop3.pop3_resume_state_max_size) |
| `mid_line` | the connection broke in the middle of a reply other than `RETR` or `TOP` |
| `held_full` | the client sent more commands than `resume_held_commands` during the resume |
| `window` | no backend took the session before `backend_resume_window` ended |
| `credential` | the auth service refused the resume: the user is unknown or disabled, the login is not permitted from the client's network, or the session is no longer live |
| `lock` | another session holds the `pop3_lock_session` lock |
| `refused` | the new backend refused the session: the folder's UIDVALIDITY changed, or the message of a broken `RETR` or `TOP` is gone |

A session that is not resumed ends as a session without `QUIT`: the backend stores the read marks of its `RETR` commands, unless [`pop3_no_flag_updates`](#protocol.pop3.pop3_no_flag_updates) is `true`, and does not delete the messages that `DELE` marked. When a session moves, the old backend stores the read marks that it has at once. A `RSET` on the new backend clears the deletions, but it does not remove a `\Seen` flag that is already stored.

A session is not resumed after the client's `QUIT` has its reply, when an administrator kicks it, or when the backend ends it: after [`pop3_max_bad_commands`](#protocol.pop3.pop3_max_bad_commands) bad commands, or at the idle timeout, [`pop3_idle_timeout`](#protocol.pop3.pop3_idle_timeout). The client then gets the backend's last line, if there is one, and the close. The `reason` label of `yarilo_login_resume_skipped_total{protocol="pop3"}` is `backend_end` for these sessions. Set `protocol.pop3.session_survival.enabled` to `false` to turn POP3 resume off: the auth service then issues no resume ticket for POP3, and a backend restart closes the POP3 sessions, as in releases before 2.4.11. The resume ticket needs [`resume_ticket_key`](/protocols/imap#auth_service.resume_ticket_key), as for IMAP.

<!-- @settings protocol.pop3.session_survival.enabled -->

