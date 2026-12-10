---
title: "Encrypting mail at rest on an IMAP server"
description: "Mail encryption at rest in yarilo: global or per-folder age keys, user keys under a server key or the login password, rotation, re-encryption and limits."
---

# Mail encryption at rest

yarilo can store message bodies encrypted on disk with [age](https://age-encryption.org)
keys, for maildir, sdbox and mdbox stores, and re-encrypt mail that is already
stored: to a new key, or back to plaintext.

Bodies are sealed either to one set of global keys or, with
[folder keys](#folder-and-user-keys), to a key of each folder, wrapped to a key
of its owner; that user key can be held under a server key, kept in the
METADATA dict, or wrapped with the user's login password.

## What is encrypted, what is not

| Encrypted | Stays in clear |
|:---|:---|
| message bodies in maildir, sdbox and mdbox files | mail indexes (flags, UIDs, sizes, cached headers and envelopes) |
| JMAP uploads while they wait to be used | the full-text search index |
| | folder names, the uid list, the mdbox map |

Indexes and search stay in clear, so FETCH of headers, SEARCH and SORT cost what
they cost without encryption. A body is decrypted when a client reads it, and
only the 64 KiB chunks a partial FETCH touches are decrypted.

Sizes do not change for a client: RFC822.SIZE, quota and the sizes in maildir
names (`S=`, `W=`) and dbox metadata count the plaintext.

A store taken over from another IMAP server that wrote the common elliptic-curve
encrypted stream (P-256 keys in PEM, AES-256-GCM) is read as it is: list its
global keys in `reference_keys`, or, when it used folder keys, take them in with
[`yarilo-migrate --reference-keys`](#a-store-with-folder-keys-from-another-server).
New mail is always written in age.

Encryption protects mail against reading the volume, not against writing to
it: a message sealed to a public key that someone replaced on the volume does
not open.

## Global keys

With `keys: global`, the default, every body is sealed to the same keys:

- **Public key** (`public_key`): the age recipients new mail is encrypted to.
  X25519 (`age1...`) or hybrid post-quantum (`age1pq1...`); one type per file.
- **Private keys** (`private_keys`): the age identities that open mail, one per
  line. During a rotation the file holds the old key and the new one.
- **Reference keys** (`reference_keys`): PEM private keys of a store taken over
  from another server.

To generate a pair, run yarctl with the key type; the private key goes only
into the file, created with mode 0600, and the public key is printed:

```sh
yarctl backend crypt keygen --type x25519 --out mail-crypt.key
yarctl backend crypt keygen --type hybrid --out mail-crypt.key
```

`yarctl backend crypt keys` shows the keys a running backend loaded, by their
public halves only: which one new mail is sealed to, a public key no private key
opens, and fingerprints of the reference keys.

## Turning it on

The keys live in a Kubernetes Secret mounted read-only at `/etc/yarilo/mail-crypt`
in every container that opens mail. To create it from Vault with the External
Secrets Operator, apply:

```yaml
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: yarilo-mail-crypt
spec:
  secretStoreRef: { kind: ClusterSecretStore, name: vault }
  target: { name: yarilo-mail-crypt }
  data:
    - secretKey: public
      remoteRef: { key: mail/yarilo/mail-crypt, property: public }
    - secretKey: private
      remoteRef: { key: mail/yarilo/mail-crypt, property: private }
```

To turn it on, name the Secret and set the write mode in the Helm values:

```yaml
mailCrypt:
  secretName: yarilo-mail-crypt
storage:
  mail_crypt:
    write: age
```

`yarctl config check` reports an unreadable key before a rollout.

<!-- @settings mailCrypt.secretName storage.mail_crypt storage.mail_temp_dir -->

From the rollout on, new mail is encrypted. Mail already on disk stays as it was
until it is re-encrypted.

## Folder and user keys

With `keys: folder`, each folder seals its mail to a key of its own. The
folder's private keys are wrapped to its owner's **user key**, and the user key
is protected the way `user_key` says. A folder's first key is made at its first
save, a user's at their first folder key, upload or login; two saves at once
make one key.

```yaml
storage:
  mail_crypt:
    write: age
    keys: folder
    key_type: hybrid      # or x25519; the type of the folder and user keys made
    user_key: server      # server, none or password
```

`public_key` is refused together with `keys: folder`; `private_keys` stays
allowed, so mail sealed to the global keys before the move keeps opening.

A body opens with the global private keys, then with every key of its folder,
old ones included, then, in another user's folder, with the reader's copy.

### Where the keys live

- **A folder's keys** are in `yarilo-crypt-keys` in the folder's own directory,
  beside its mail (on maildir, in `.<folder>/`; INBOX, the maildir root): the
  public key, the private keys wrapped to the owner's user key, which one is
  active, and the readers' copies. A rename moves the file with the folder, a
  delete removes it; an index rebuild, a repair or a lost index does not touch
  it.
- **A user's keys** are in `yarilo-crypt-user` in the account's store root, or,
  with `user_key: none`, in the METADATA dict. The file keeps every key the
  user has had, each with its own protection, and names the active one.
- Each key file is written aside, flushed to disk and renamed into place before
  the first message sealed with a new key is stored and acknowledged.

**The key files are as precious as the mail. A backup without them cannot be
read.**

**With `user_key: none`, the METADATA store holds the user keys. A Valkey or
Redis without persistence must not be that store.**

A key whose public half does not match its private half is repaired from the
private half when it is next unwrapped, with an Error line (user, folder, key
id) and `mailbox_crypt_key_unwrap_total{result="public_mismatch"}`; where it
cannot be rewritten, the operation is refused and a delivery is deferred.

### Protecting the user key

| `user_key` | The user key is | Who can open the mail |
|:---|:---|:---|
| `server` (default) | wrapped to the server key pair | the server, at any time |
| `none` | kept unwrapped in the METADATA dict, off the mail volume | the server, at any time |
| `password` | wrapped with a key derived from the user's login password (scrypt, 32 MiB) | a session the user logged into with the password |

A key is read by the protection its own file names, whatever `user_key` says:
`user_key` decides what a new key gets, so mail keeps opening across a change
of mode.

**`server`.** The server key pair comes from a second Secret, mounted read-only
at `/etc/yarilo/mail-crypt-server` in the same containers as the global keys,
with the same keys `public` and `private` (several identities while rotating):

```yaml
mailCrypt:
  secretName: yarilo-mail-crypt
  userKeySecretName: yarilo-mail-crypt-server
```

To rotate it, add the new identity to `private`, switch `public`, roll out,
and run `yarctl backend crypt user-key rewrap --all`.

**`none`.** The keys go into the METADATA dict (`dicts.metadata`), which must be
a `redis` or `sql` dict, or a `file` dict outside the mail root; the loader
refuses one under it.

**`password`.** The login pods pass the password to the backend over internal
TLS, at login only. The backend derives the key, keeps the unwrapped user key
for the session's life and drops the password at once; another login with the
same password within 60 s reuses the derivation. A process runs at most
`password_derivations` derivations at once (0, the default, sizes it from the
container's memory limit), and logins beyond that wait.

What `password` changes. These hold while `user_key: password`, whatever
`keys` is: the password is what opens the folder keys a store already has.

- Logins that carry no password cannot read encrypted mail: a master login,
  for one. Such a session opens and writes; reading a body answers
  `NO [UNAVAILABLE] message key locked: log in with your password`. The loader
  refuses `password` together with SCRAM or OAuth 2.0 mechanisms, and with
  internal TLS disabled.
- **A delivery to a user who has never logged in is deferred with
  `451 4.2.0`. The message is never written in clear; the sender retries.** The
  log line says "user has no mail key yet: first login creates it"; the reply
  carries that text only with `lmtp_verbose_replies`.
- No full-text index is built from sealed mail. A text search scans the folder
  in the session with the user's key: complete, and slower on a large folder.
- The backend API's message fetch answers 409, and so does an ACL grant made
  through it: grants go through IMAP `SETACL` in the owner's session.
- Every re-encryption that opens a sealed body is refused; sealing plaintext
  (`--from plain`) runs.
- `yarilo-migrate` writes for a user who has a key, and refuses one who has
  none, as a delivery does.

**Delivery working does not mean reading works.** Delivery seals to the user's
public key, which needs no password.

### Changing a password under `password`

A password change must go through the route that re-wraps the key,
`POST /api/backend/crypt/user-key/password`, or the command that calls it:

```sh
printf '%s\n%s\n' "$OLD" "$NEW" | yarctl backend crypt user-key password alice@example.com
```

An operator's panel that changes users' passwords calls the same route, before
or with the change in the password database. The passwords travel only in the
request body:

```http
POST /api/backend/crypt/user-key/password
Content-Type: application/json

{"user": "alice@example.com", "old": "old password", "new": "new password"}
```

| Answer | Meaning |
|:---|:---|
| `200` | done: the key opens with the new password |
| `403` | the old password does not open the key; nothing changed |
| `409` | the user has no key wrapped by a password, or the key is busy with a job or a re-wrap |

After a failed call the key still opens with the old password.

**Changing the password any other way than this route locks reading: every
login with the new password answers `message key locked` until the route runs
with the old password.** Such logins are counted by
`mail_crypt_user_key_locked_total`, with one log line naming the user.

**A reset without the old password loses all mail sealed before it.** Nobody
else holds the key; that is the point of the mode.

### Moving between modes

The same route has two more forms, which touch no mail:

| Form | Body | `yarctl backend crypt user-key password` | Does |
|:---|:---|:---|:---|
| clear | `{"user", "old", "clear": true}` | `--clear` (old password on stdin) | the key, opened with the old password, goes under the server key, or into the dict when none is mounted |
| protect | `{"user", "new"}` | `--protect` (new password on stdin) | a `server` or `none` key goes under the new password |

From `server` (or `none`) to `password`:

1. `yarctl backend crypt shares sync --all`, under the old mode (see
   [Shared folders](#shared-folders)).
2. Set `user_key: password`, the server key still mounted; roll out.
3. Protect each user through the route; a panel calls it as it does a password
   change.
4. Remove the server key once `yarctl backend crypt user-key list --all` shows
   no user left on it. It stays while there is a public namespace.

From `password` to `server`:

1. Mount the server key.
2. Clear each user through the route.
3. Set `user_key: server` once the list shows no user left on a password.

Then the limits of `password` (no SCRAM, no OAuth 2.0, internal TLS, search by
scanning) are gone. To go further, back to global keys, run the re-encryption
of [Moving between global and folder keys](#moving-between-global-and-folder-keys)
after this.

Clear and protect change the wrapping only, so the keys stay the same: a copy
of the volume taken while a key was under the server key, together with the
server key, keeps opening that user's mail, later mail included. To close
that, before protecting the user: `folder-key generate` for their folders,
re-encrypt, `folder-key drop` the old keys, `user-key generate
--rewrap-folders`, then protect.

### Shared folders

Under `server` and `none` the server opens any user key, so another user's
folder opens through its owner's key and the ACL alone decides who reads it.

Under `password`:

- A named user granted the read right gets a copy of every key of the folder,
  wrapped to their own user key; losing the right removes it. Copies follow the
  ACL that decides the right: the folder's own, an ancestor's, or the default.
- A grant of the read right to `anyone`, `authenticated`, a group, or a user who
  has no key yet is refused, and the ACL stays as it was.
- A reader with the right and no copy is answered `NO [NOPERM]`, asking the
  owner to share the folder again; sharing again makes the copy.
- A right from the global ACL gets its copy at the folder's next ACL write by
  its owner, or at its first key. A change of the global ACL makes no copies by
  itself.
- `shares sync` makes the copies for named readers before a move to
  `password`, while the server still opens the owners' keys, and prints the
  folders `anyone`, groups and users without a key will lose at the move.

**Under `password`, public folders are under the server key.** A public folder
has no owner and so no password: its keys are wrapped to the server key, which
stays mounted, and the server can open public mail; personal mail stays under
the password alone. The loader refuses `password` with a public namespace and
no server key.

### Key commands

```sh
yarctl backend crypt folder-key generate alice@example.com Work
yarctl backend crypt folder-key list     alice@example.com
yarctl backend crypt user-key   list     --all
```

A new folder key becomes active; the old ones stay and keep opening the mail
sealed to them until re-encryption moves it and `folder-key drop` removes them.
`drop` refuses while any message is still sealed to the key. `export` prints
private keys and needs `--confirm`; it writes one log line with the key ids.
Under `password` the commands that unwrap a user's key take the password on
stdin (`--password-stdin`) or are refused. The full list is in
[yarctl](/operations/yarilo_admin#backend-crypt).

### A store with folder keys from another server

A store taken over in place whose folder keys the other server kept in its
attribute dict is read after its keys are taken in, **before any session opens
the store** (the first open replaces the other server's index, which names each
folder's GUID):

```sh
yarilo-migrate --reference-keys --config /etc/yarilo/yarilo.yaml --user alice@example.com --dry-run
yarilo-migrate --reference-keys --config /etc/yarilo/yarilo.yaml
```

- Each account is opened with the driver its user database names.
- The keys are written into the folder and user key files as the other server
  wrote them, marked as such, and open only the mail sealed to them; new mail
  is sealed with new keys of yarilo's. Re-encryption moves the old mail.
- A user key the other server kept unwrapped is put under the server key, or
  into the dict under `none`.
- A user key under the user's password is taken in still protected and opens
  with the login password under `user_key: password`; it covers a set-up where
  the key password is the login password. Under any other `user_key` such a
  user's mail answers as locked; the summary counts these keys as
  `password_keys`.
- The [password route](#changing-a-password-under-password) carries these keys
  too: a change keeps them readable with the new password, clear puts them under
  the server key, protect puts them back under a password.
- Under `password` such mail stays in the other server's format: no
  re-encryption opens it there. To move it to yarilo's keys, per user: clear,
  run `reencrypt` under `user_key: server`, then protect.
- The summary counts the folders mapped and not mapped. A folder key no folder
  of the store names, or an account with keys none of whose folders were
  found, fails the run.
- Not read: an attribute dict other than the file driver's, keys of the
  older version 1 format, and X448 keys; each is refused by name.

## Re-encrypting stored mail

To see where a user's mail stands, preview a run, run it, and then do the same
for every user:

```sh
yarctl backend crypt status    alice@example.com
yarctl backend crypt reencrypt alice@example.com --dry-run
yarctl backend crypt reencrypt alice@example.com
yarctl backend crypt reencrypt --all --jobs 2 --rate 100
yarctl backend crypt status --all
```

`status` counts each folder's messages by state:

| State | Meaning |
|:---|:---|
| `plain` | stored in clear |
| `current` | age, sealed to exactly the keys of `public_key`, or under `keys: folder` to the folder's active key |
| `other_key` | age that another configured key opens, alone or beside the current one |
| `reference` | the other server's format, opened by `reference_keys` |
| `no_key` | encrypted, and no configured key opens it |

`reencrypt` rewrites every message that is not `current` (or, with
`--to plain`, every encrypted one) and leaves `no_key` messages untouched. Each
message is written to a temporary file, read back and compared with the old
plaintext by SHA-256, and only then put in place; a message that fails any step
stays as it was and is counted. Name, flags, UID, date, GUID and sizes do not
change, and the search index is not rebuilt.

- `--rate N` bounds the messages rewritten a second, shared by the jobs running
  at once (default 100); 0 is no bound.
- `--all` takes every user from the user database, `--jobs` at a time, each on
  the backend that keeps the user, then the public namespace once
  (`--public NAME`, default `public`). The summary sums every state over all of
  them and exits non-zero when anything failed. An account that has no mail
  home yet, one that never logged in or received mail, is skipped and counted
  apart; a home that exists but cannot be read is a failure.
- An mdbox store is rewritten whole, one storage file at a time, so a run on it
  names no folders.
- A job runs in yarilo-backend-api, one re-encryption per user at a time; a
  `status` reads beside it, so a rotation's progress can be asked either way.
  `crypt job <user>` shows the job started last. A restart of that
  pod loses the job; run the command again, and it continues where the mail
  shows it was: every message is classified anew.
- Run right after such a restart, the command waits up to 80 s for the lost
  job's hold to lapse, then starts. While a re-encryption for the same user
  still runs on another backend, a second one is refused: `a crypt job for <user> is already running on
  another backend`.
- Ctrl-C cancels the running jobs; a second Ctrl-C leaves at once.

`reencrypt` needs the lock service (`yarilo-locks`): without it the command is
refused at once. On maildir it also needs `flock` on the mail volume: without
it the job stops at its first message with the reason `nolock` and writes
nothing. `status` and `--dry-run` need neither.

### Moving between global and folder keys

`reencrypt` rewrites every message that is not sealed to the current key, and
the current key follows `keys`: under `global` the keys of `public_key`, under
`folder` the folder's active key. So:

- **global to folder:** set `keys: folder`, keep the global private keys in
  `private_keys`, roll out, run `reencrypt --all`; once `status --all` shows
  no `other_key`, the global keys can go.
- **folder to global:** set `keys: global` with a `public_key`, roll out, run
  `reencrypt --all`. Folder keys keep opening their mail meanwhile, and no new
  folder key is made under `keys: global`. Under `user_key: server` the server
  key stays mounted until `status --all` shows no mail left on folder keys: it
  opens the user keys that open the folder keys.
- **a new folder key:** `folder-key generate`, then `reencrypt` for that user
  re-wraps each message sealed to an older key of the folder to the active one
  without re-encrypting the body; then `folder-key drop` removes the old key,
  which it refuses while any message is still sealed to it. The run never
  removes a key by itself.

Moving a message between two folders of the same user re-wraps its header to
the destination's key; the body is not re-encrypted. Between users it is
decrypted and sealed again.

Under `user_key: password` each of these directions refuses: they open sealed
bodies. Only `reencrypt --from plain`, which seals plaintext to the folder's
public key, runs; a user who has no key yet is skipped, and the job ends in the
state `skipped`.

An mdbox message stored once for several folders is written once per folder
by a direction that seals to folder keys. A run stopped part way leaves every
folder readable and is resumed by the next run. The job's report names
two counts of its own. `left_no_folder` is an mdbox record no folder points to
whose folder is gone: it is left as it is and counted. `refcount_left` means a storage file may hold a record no folder points to:
**do not run a storage rebuild that restores unreferenced records before
purge**, or it files the old records back into their folders as duplicates.

### Back to plaintext

To store mail in clear again, decrypt it first:

```sh
yarctl backend crypt reencrypt --all --to plain
```

then set `write: off` and roll out. Keep the private keys until `status --all`
shows no encrypted message.

## Key rotation

1. Add the new private key to the `private` key of the Secret, beside the old one.
2. Switch `public` to the new recipient; roll out.
3. `yarctl backend crypt reencrypt --all`.
4. `yarctl backend crypt status --all` shows 0 `other_key` and 0 `reference`
   for every user and the public namespace. Wait `jmap_upload_ttl` after step 2,
   so that JMAP uploads sealed to the old key have expired.
5. Remove the old private key; roll out. Everything reads.

Moving from X25519 to a hybrid key, or back, is the same procedure.

## Mount requirements

maildir re-encryption locks each folder with `flock` (`storage_lock_method: flock`,
the default) shared by the sessions and exclusive by the swap. On NFS the lock
must be taken on the server: a mount with `local_lock=flock`, `local_lock=all` or
`nolock` gives a `flock` that other hosts do not see. Do not run maildir
re-encryption on such a mount. The uid list of maildir has relied on the same
lock all along.

A volume out of space or inodes still lets mail be removed and flags change; a
re-encryption there does not run.

## Metrics

| Metric | Labels | Meaning |
|:---|:---|:---|
| `mailbox_crypt_sealed_total` | driver | bodies encrypted on save |
| `mailbox_crypt_opened_total` | driver, format | bodies opened: plain, age, reference |
| `mailbox_crypt_failed_total` | driver, op, reason | bodies refused: no-key, locked (a key this caller does not hold), integrity (a body that opened and did not verify), truncated, unsupported, planted |
| `mailbox_crypt_seconds` | op, format | time to seal, or to open up to the first byte |
| `mailbox_crypt_key_cache_total` | result | file keys found in the key cache (hit) or unwrapped (miss) |
| `mailbox_crypt_cache_bytes` | | decrypted reference bodies held in `mail_temp_dir` |
| `mailbox_crypt_cache_bypass_total` | | reference bodies read as a stream because the cache was full |
| `mailbox_crypt_reencrypted_total` | driver, from | messages rewritten, by the state they were in |
| `mailbox_crypt_reencrypt_failed_total` | driver, reason | messages left as they were |
| `mailbox_crypt_reencrypt_nokey_total` | driver | messages no configured key opens |
| `mailbox_crypt_keys_generated_total` | kind, reason | folder and user keys made: `first`, `new_user_key`, `command` |
| `mailbox_crypt_key_unwrap_total` | kind, result | keys unwrapped past the caches: `ok`, `old_user_key`, `wrong_password`, `public_mismatch`, `failed` |
| `mailbox_crypt_shares_total` | op, kind | readers' copies under `password`: `grant`, `revoke`, `refused`, `missing`, `failed`, `lost` |
| `mailbox_crypt_rewrapped_total` | | key files and copies re-wrapped to a new user key |
| `mailbox_crypt_folder_keys_dropped_total` | | old folder keys removed by `folder-key drop` |
| `mailbox_crypt_locked_total` | path | bodies a path without the password could not open under `password` (`fts`, `fill`) |
| `mail_crypt_user_key_locked_total` | | logins whose password did not open the user key |
| `mailbox_crypt_password_derivation_seconds` | | time of one key derivation from a password |
| `mailbox_crypt_password_derivation_wait_seconds` | | time a login waited for a derivation slot |
| `fts_index_skipped_total` | reason | messages indexing passed over; `locked` is a message sealed to a key the indexer does not hold, counted once |
| `maildir_crypt_lock_total` | mode, waited | holds of the maildir folder lock; `waited="no-room"` is a rename that went unheld on a full volume |

Reasons a re-encryption leaves a message: `verify` (the new body did not read
back the same), `read`, `write`, `nospace` (the run stops), `vanished` (expunged
meanwhile), `changed` (renamed or moved meanwhile; a rerun takes it), `busy`
(the folder stayed busy for 2 s; a rerun takes it) and `nolock` (no `flock` on
the volume; the run stops).

## Cost

Measured on a test cluster with imaptest, the same load with encryption off and
on, X25519 and hybrid keys: logins per run fell by 16 to 21 % with encryption
on (mdbox 21 %, maildir 16 %, sdbox 20 %). Read this as an upper bound: the test
machine's CPU has no SHA extensions and ran at 91 to 95 % in every run, where a
percent of CPU costs more than a percent of throughput. Delivery over LMTP did
not slow down measurably.

On disk, an age message in mdbox takes about 1.7 KB more; in maildir and sdbox
the growth hides in the filesystem's block rounding.

## Limits

- Encryption covers maildir, sdbox and mdbox; other storage formats store
  plaintext.
- Indexes, the search index and folder names stay in clear; under
  `user_key: password` no search index is built from sealed mail.
- Under `user_key: password`: no SCRAM, no OAuth 2.0, internal TLS required,
  text search by scanning, and no re-encryption that opens a sealed body.
- A right from the global ACL gets its key copy only at the folder's next ACL
  write by its owner or its first key.
