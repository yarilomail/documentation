---
title: "Mail server on one host without Kubernetes"
description: "Install yarilo on one host without Kubernetes: login proxies on the mail ports, a backend per protocol on loopback, Unix sockets, users in SQLite or SQL."
---

# One host

Every process on the host reads the same file. The login proxies take the mail
ports and terminate TLS, and a session backend per protocol serves the mail
behind them on loopback. `yarilo-auth`, `yarilo-warden`, `yarilo-locks` and
`yarilo-dict` are reached over Unix sockets.

On Linux each process runs as an account that holds only what it needs. The
units, users and directories for systemd are in the repository's
[`deploy/systemd`](https://github.com/yarilomail/yarilo/tree/main/deploy/systemd).
FreeBSD runs the same processes from a port, as one account by default; see
[Running on FreeBSD](#running-on-freebsd).

::: warning
Single-host, not highly available. For HA or multi-node, use
[Kubernetes](/installation/#installing-on-kubernetes).
:::

## Processes

The accounts are those of the systemd units; on FreeBSD see
[Accounts on FreeBSD](#accounts-on-freebsd).

| Process | Account | Listens on |
|:---|:---|:---|
| `yarilo-locks` | `yarilo` | `/run/yarilo/locks/locks.sock` |
| `yarilo-auth` | `yarilo-auth` | `/run/yarilo/auth/auth-client.sock`, `/run/yarilo/auth/auth-master.sock` |
| `yarilo-warden` | `yarilo-auth` | `/run/yarilo/auth/warden.sock` |
| `yarilo-dict` | `yarilo` | `/run/yarilo/dict/dict.sock` |
| `yarilo-imap`, `-pop3`, `-submission`, `-lmtp`, `-managesieve` | `yarilo` | `127.0.0.1:10143`, `10110`, `10587`, `10024`, `14190` |
| `yarilo-imap-login` | `yarilo-login` | `993`, `143` |
| `yarilo-pop3-login` | `yarilo-login` | `995`, `110` |
| `yarilo-submission-login` | `yarilo-login` | `465`, `587` |
| `yarilo-managesieve-login` | `yarilo-login` | `4190` |
| `yarilo-lmtp-login` | `yarilo-delivery` | `127.0.0.1:24`, for the local MTA |

Start `yarilo-locks` first, then `yarilo-auth`, `yarilo-warden` and
`yarilo-dict`, then the backends, then the login proxies. Every process reads the file named by
`CONFIG`, `/etc/yarilo/yarilo.yaml` when it is unset.

Each process also serves health and metrics on `telemetry.listen`, `:8080` by
default, so on one host every process gets its own port from
`TELEMETRY_LISTEN`. The units give `yarilo-locks` `127.0.0.1:18080`,
`yarilo-auth` `127.0.0.1:18081`, and so on. The service manager sets it per
process; it is not a key in the file.

## Accounts on Linux

| Account | Groups | Holds |
|:---|:---|:---|
| `yarilo` | `yarilo-auth`, `yarilo-master` | the mail in `/var/mail/vhosts`, the state in `/var/lib/yarilo/state`, the lock and dict sockets |
| `yarilo-auth` | `yarilo-master` | the user database in `/var/lib/yarilo/auth`; owns the auth and warden sockets |
| `yarilo-login` | `yarilo-auth` | the TLS key; reaches the auth client and warden sockets only |
| `yarilo-delivery` | `yarilo-auth`, `yarilo-master` | nothing on disk; reaches the master socket to deliver |

The auth master socket answers user lookups and issues sessions without a
password, which is how `yarilo-lmtp-login` delivers. It belongs to the
`yarilo-master` group, which the client login proxies are not in. On a socket,
`yarilo-auth` also checks the peer's uid and issues a session only to the
users in
[`auth_service.master_session_users`](/architecture/services#auth_service.master_session_users).
A compromised login proxy reaches neither the mail nor a session for another
user.

The login proxies bind ports below 1024 without root: the systemd units give
them `CAP_NET_BIND_SERVICE` and nothing else, and every other unit has no
capabilities at all.

## Databases

Two databases sit behind the mail, each opened by one process:

| Database | Opened by | Default | Keys |
|:---|:---|:---|:---|
| Users and passwords | `yarilo-auth` | SQLite, `/var/lib/yarilo/auth/users.db` | [`auth.passdb`](/auth/) |
| IMAP METADATA and the Sieve metadata extensions | `yarilo-dict` | SQLite, `/var/lib/yarilo/state/metadata.db` | [`dicts.metadata`](/storage/dict), driver `sql` |

Either can be MySQL or PostgreSQL instead, on this host or another; the
drivers are built in, so this is a change to the file only. The sessions
never open the metadata database: they reach `yarilo-dict` on its socket and
name the dict.

The file is readable by every yarilo process, so a database password does not
go in it. The DSN names a variable, and the service manager sets it for that
one process from a file only root reads:

```yaml
auth:
  passdb:
    - driver: postgres
      dsn: "postgres://yarilo:${YARILO_AUTH_DB_PASSWORD}@127.0.0.1:5432/yarilo?sslmode=disable"
dicts:
  metadata:
    driver: sql
    settings:
      driver: mysql
      dsn: "yarilo:${YARILO_DICT_DB_PASSWORD}@tcp(127.0.0.1:3306)/yarilo"
      namespace: metadata
```

| Password | File | Seen by |
|:---|:---|:---|
| `YARILO_AUTH_DB_PASSWORD` | `/etc/yarilo/auth.env` | `yarilo-auth` |
| `YARILO_DICT_DB_PASSWORD` | `/etc/yarilo/dict.env` | `yarilo-dict` |

Each file holds `NAME=value` lines, owned by root with mode `0600`:

```sh
install -o root -m 0600 /dev/null /etc/yarilo/auth.env
echo 'YARILO_AUTH_DB_PASSWORD=...' >> /etc/yarilo/auth.env
```

systemd loads it with `EnvironmentFile` in that unit alone. On FreeBSD rc.d
reads `/usr/local/etc/yarilo/auth.env` and `dict.env` as root for that
component alone, and a file not owned by root with mode `0600` stops that
component's start. With SQLite there is no password and no file.

For the SQLite user database, see
[Creating the first user](/installation/docker_compose#creating-the-first-user)
for the table, and keep the file `0600` and owned by the account of
`yarilo-auth`: `yarilo-auth` on Linux, `yarilo` on FreeBSD.

## Running with systemd

`deploy/systemd` holds:

- one unit per component and `yarilo.target`, which wants the processes above;
- `sysusers.d/yarilo.conf`, the four accounts and their groups;
- `tmpfiles.d/yarilo.conf`, the socket, state and mail directories with their
  owners;
- `yarilo.yaml`, the configuration on this page.

Build a `.deb` from a checkout:

```sh
./hack/package/deb.sh
```

This builds the binaries into `dist/bin` and writes
`dist/yarilo_<version>_amd64.deb`, which installs the binaries in
`/usr/libexec/yarilo`, the units and the sample configuration. Installing it
creates the accounts and directories and starts nothing.

Install the package, put the certificate and key in `/etc/yarilo/tls`, and
start the target:

```sh
apt install ./dist/yarilo_*_amd64.deb
install -o root -g yarilo-login -m 0640 key.pem /etc/yarilo/tls/key.pem
install -o root -g root -m 0644 cert.pem /etc/yarilo/tls/cert.pem
systemctl enable --now yarilo.target
```

This starts the processes in order: each of `yarilo-locks`, `yarilo-auth`,
`yarilo-warden` and `yarilo-dict` counts as started once its socket exists, so
the units after it do not race it.

- `systemctl restart yarilo-imap` restarts one component.
- `systemctl stop yarilo.target` stops them in reverse order.
- `yarilo-jmap`, `yarilo-jmap-login`, `yarilo-quota-status`,
  `yarilo-sasl-login` and `yarilo-backend-api` join the target with
  `systemctl enable`.
- Logs go to the journal: `journalctl -u 'yarilo-*'`.

Removing the package stops and disables the units and keeps the configuration,
the data and the accounts. Purging it removes the configuration and the state
in `/var/lib/yarilo`, but never the mail or the certificates: while
`/var/mail/vhosts` or `/etc/yarilo/tls` holds anything, it stays, and so do the
accounts that own it.

## Running on FreeBSD

The FreeBSD port `mail/yarilo` runs the same processes, started by an rc.d
script and supervised by yarilo-master instead of units. By default every
component runs as one account, `yarilo`.

### Platforms

FreeBSD is fully supported. `yarilo-auth` reads the peer's uid on the master
socket, so the check against `auth_service.master_session_users` holds as it
does on Linux.

NetBSD and OpenBSD build, and the gate runs `go vet` for both, but the
service has not been run end to end on either. Neither gives the peer's
credentials on a Unix socket, so there the master socket rests on its group
alone.

### Installing from the port

The port `mail/yarilo` is in the FreeBSD ports tree
([FreshPorts](https://www.freshports.org/mail/yarilo/)). Once the package
builders have built it, the binary package installs with:

```sh
pkg install yarilo
```

To build it yourself, bring the ports tree up to date first; the port, its
`yarilo` account (uid and gid 801) and its options come with the tree.

The port builds with the Go of the ports tree and never downloads another.
That Go must be at least the version the release's `go.mod` names, or the
build stops. Only `make fetch` needs to reach `proxy.golang.org`, for the
modules.

When the installed Go is older, build the Go port from the tree first;
`make -V GO_PORT` names it:

```sh
cd /usr/ports/mail/yarilo
make -C /usr/ports/$(make -V GO_PORT) install clean
```

Build and install the port:

```sh
cd /usr/ports/mail/yarilo && make install clean
```

- `FTS`, on by default, builds `yarilo-fts` on Xapian.
- `REDIS` pulls in Redis for state shared across hosts.
- `make config` changes either before the build.

Installing creates the `yarilo` account and group and the directories, and
starts nothing.

### Starting and stopping

Start from the sample configuration, put the certificate and key in place and
enable the service:

```sh
install -o root -g yarilo -m 0640 /usr/local/etc/yarilo/yarilo.yaml.sample /usr/local/etc/yarilo/yarilo.yaml
install -o root -g yarilo -m 0640 key.pem /usr/local/etc/yarilo/tls/key.pem
install -o root -g wheel -m 0644 cert.pem /usr/local/etc/yarilo/tls/cert.pem
sysrc yarilo_enable=YES
service yarilo start
```

`service yarilo start` starts yarilo-master, and yarilo-master starts the
components. It is the one process that runs as root. Each component runs as
the account its role names in the `master` section, `yarilo` for every role
by default, and an account that is root stops the start.

- **Order.** It starts the components of `master_components` in order and
  stops them in reverse. Before it starts what follows the lock, auth,
  warden and dict services, it waits until their sockets accept a
  connection.
- **Restart.** A component that exits is started again. One that had run a
  minute or more comes back at once. One that dies sooner waits 2 seconds,
  doubling up to a minute, and keeps being tried. Every exit is a warning in
  `master.log` naming the component, its status and the wait.
- **Environment.** A component gets `PATH`, `CONFIG`, `LOG_LEVEL` (from
  `log.level`), its telemetry address, and the variables of
  `master_environment`. `GOMAXPROCS` is 2 unless `master_environment`
  names another value, and `service yarilo configtest` says which one the
  components will get. In our test on a 6-core FreeBSD virtual machine
  under a full IMAP load, 2 gave the most logins and no stalls. 3 lost
  two thirds of the logins and stalled, and 4 and 6 were worse still.
  Raise it only after measuring your own host under load: more cores is no
  reason by itself. Nothing else of root's environment reaches it, and
  `auth.env` and `dict.env` reach only their own component.
- **What stops the start.** yarilo-master starts nothing when:
  - a name in the list is unknown, or its binary is missing;
  - an account in the `master` section is root;
  - the configuration, `master_libexec_dir`, a binary, the log directory or
    an existing `master_run_dir` can be written by anyone but root;
  - its own telemetry port cannot be bound.

  `service yarilo configtest` checks the list, the accounts and the paths
  without starting; whether the telemetry port is free shows only at start.
- **Telemetry.** Each component gets a fixed telemetry port on loopback,
  from `127.0.0.1:18080` for `locks` to `18099` for `backend-api`, whatever
  the list holds. yarilo-master serves its own on `18079`, and the log
  process on `18100`.

| Command | Does |
|:---|:---|
| `service yarilo status` | one line per component: state, pid, uptime, restarts; exits 1 when one is not running |
| `service yarilo status imap` | the same for the components named |
| `service yarilo stop imap` | stops `imap` and keeps it down |
| `service yarilo start imap` | starts it again |
| `service yarilo restart imap` | stops it and starts it at once |
| `service yarilo restart` | restarts yarilo-master and every component; a changed list needs this |
| `service yarilo reopen` | reopens the log files, for newsyslog |

`/etc/rc.conf` keeps `yarilo_enable` and `yarilo_config`, the configuration
file's path. Everything else is in the `master` section of `yarilo.yaml`:

```yaml
master:
  master_components: [locks, auth, warden, dict, imap, pop3, lmtp, submission,
                      managesieve, imap-login, pop3-login, lmtp-login,
                      submission-login, managesieve-login, jmap, jmap-login]
```

The `yarilo_components`, `yarilo_log_level` and `yarilo_stop_timeout`
variables of 2.4.7 are gone. A host that still sets one does not start, and
the message names the key it moved to.

Variables exported in `/etc/rc.conf.d/yarilo` no longer reach the
components either: yarilo-master gives each one an environment of its own.
The script does not start while `GOMAXPROCS`, `GOGC`, `GOMEMLIMIT` or
`GODEBUG` is exported there. Move them to `master_environment`:

```yaml
master:
  master_environment: {GOMAXPROCS: "2"}
```

#### `master`

<!-- @settings master -->

### Accounts on FreeBSD

The port makes one account and one group, with fixed ids:

| Account | UID | GID |
|:---|:---|:---|
| `yarilo` | 801 | 801 |

Every component runs as `yarilo`, and yarilo-master as root. The files the
components need are the account's or open to its group:

| Path | Owner | Mode |
|:---|:---|:---|
| `/usr/local/etc/yarilo/yarilo.yaml` | `root:yarilo` | 0640 |
| `/usr/local/etc/yarilo/tls` | `root:yarilo` | 0750 |
| `/var/db/yarilo/auth`, `/var/db/yarilo/state`, `/var/mail/vhosts` | `yarilo:yarilo` | 0700 |
| `/var/log/yarilo` | `yarilo:wheel` | 0750 |

### A user for the login proxies

The login proxies take the connections from the network. To keep them apart
from the rest, run them as a user of their own: a login proxy that is broken
into then reaches neither the mail nor the users database. The name is
yours; `yarilo-login` here, with the primary group `yarilo`. `lmtp-login`
stays on `yarilo`.

Create the user:

```sh
pw useradd yarilo-login -g yarilo -d /nonexistent -s /usr/sbin/nologin \
  -c "yarilo login proxies"
```

In `yarilo.yaml`, keep the lock, dict and auth master sockets to `yarilo`
alone and name the new user for the login proxies:

```yaml
auth_service:
  socket_group: yarilo
  master_socket_group: yarilo
  master_socket_mode: "0600"
  master_session_users: [yarilo]
warden_service:
  socket_group: yarilo
locks_service:
  socket_group: yarilo
  socket_mode: "0600"
dict_service:
  socket_group: yarilo
  socket_mode: "0600"
master:
  master_login_user: yarilo-login
```

These keys:

- leave the auth client and warden sockets open to the group, which both
  users are in;
- close the auth master, lock and dict sockets to anyone but `yarilo`;
- let only `yarilo` ask the auth master for a session without a password;
- start every login proxy but `lmtp-login` as the new user.

Then give the login ports to the new user in the mac_portacl rule, as in
[Ports below 1024](#ports-below-1024), and restart:

```sh
service sysctl restart
service yarilo restart
```

### Paths

| | Linux | FreeBSD |
|:---|:---|:---|
| Binaries | `/usr/libexec/yarilo` | `/usr/local/libexec/yarilo` |
| Configuration | `/etc/yarilo/yarilo.yaml` | `/usr/local/etc/yarilo/yarilo.yaml` |
| Certificate and key | `/etc/yarilo/tls` | `/usr/local/etc/yarilo/tls` |
| Sockets | `/run/yarilo` | `/var/run/yarilo` |
| User database | `/var/lib/yarilo/auth` | `/var/db/yarilo/auth` |
| State, metadata database | `/var/lib/yarilo/state` | `/var/db/yarilo/state` |
| Database passwords | `/etc/yarilo/auth.env`, `dict.env` | `/usr/local/etc/yarilo/auth.env`, `dict.env` |
| Mail | `/var/mail/vhosts` | `/var/mail/vhosts` |
| Logs | the journal | `/var/log/yarilo` |

### Ports below 1024

FreeBSD has no per-process capability for low ports. The login proxies bind
them as their account through mac_portacl(4). Only yarilo-master runs as
root.

Load the module and grant the ports to `yarilo`:

```sh
sysrc -f /boot/loader.conf mac_portacl_load=YES
kldload mac_portacl
cat >> /etc/sysctl.conf <<'CONF'
net.inet.ip.portrange.reservedhigh=0
security.mac.portacl.suser_exempt=1
security.mac.portacl.rules=uid:801:tcp:24,uid:801:tcp:110,uid:801:tcp:143,uid:801:tcp:465,uid:801:tcp:587,uid:801:tcp:993,uid:801:tcp:995
CONF
service sysctl restart
```

This sequence:

- hands the decision on ports below 1024 to mac_portacl, with root still
  allowed every port;
- lets `yarilo` (801) bind 24, 110, 143, 465, 587, 993 and 995.

mac_portacl keeps every rule of the system on that one line. When other
services already have rules there, add these to them rather than replacing
the line.

With [a user for the login proxies](#a-user-for-the-login-proxies), change
the line so that 24 stays with `yarilo` and 110, 143, 465, 587, 993 and 995
go to the new user, keeping the rules of other services. With none, and
`LOGIN` the number `id -u yarilo-login` prints, it reads:

```
security.mac.portacl.rules=uid:801:tcp:24,uid:LOGIN:tcp:110,uid:LOGIN:tcp:143,uid:LOGIN:tcp:465,uid:LOGIN:tcp:587,uid:LOGIN:tcp:993,uid:LOGIN:tcp:995
```

Without the rules, yarilo-master names the missing piece in `master.log` and
does not start that login proxy. The other components start, and
`service yarilo start imap-login` tries again once the rules are in.

### Logs

Every component's output goes through a pipe that yarilo-master holds to a
log process of its own: the same binary in the role `log`, running as
`master_log_user`, `yarilo` by default. It writes
`/var/log/yarilo/<component>.log`, and yarilo-master's own lines to
`master.log`.

- **The directory** belongs to that account.
- **The log process starts first and stops last.** If it dies, no component
  sees an error: yarilo-master starts it again at once and hands it the same
  pipes.
- **A log process that cannot start** is tried with the usual backoff, and
  meanwhile yarilo-master drops the output rather than let a component block.
- **yarilo-master's own lines** that cannot reach the log process go to
  syslog under the tag `yarilo-master`, off the log disk.
- **`service yarilo stop log` and `start log`** are refused; `restart log`
  is allowed.

newsyslog rotates the files daily, and also once one passes 100 MB. It keeps
seven, from `/usr/local/etc/newsyslog.conf.d/yarilo.conf`. The rotation has
the log process reopen the files; the components are not touched.

`log.level: debug` is for a short diagnosis. Under load it writes megabytes
a second, and newsyslog checks the size once an hour, so a file can grow by
gigabytes between two rotations.

The log process takes `GOMAXPROCS` like the components, and so does
yarilo-master itself. Its counters, `yarilo_master_log_dropped_total` and
`yarilo_master_log_truncated_total`, are on its own telemetry port,
`127.0.0.1:18100` with the default `master_telemetry_port`.

With `master_log_path: syslog` the lines go to the local syslog instead,
under the tag `yarilo-<component>` and the facility `master_syslog_facility`.
Each goes at the priority of its level. A line longer than one syslog
message is cut, and its end says how many bytes went. The newsyslog entry
then has no files to rotate.

A full disk or a syslog that is gone does not stop mail. The log process
drops the lines it cannot write, counts them in
`yarilo_master_log_dropped_total`, and says in its own log when dropping
starts and when it stops. A file that could not open is tried again at the
next rotation; a syslog that came back is dialled again. A syslog datagram,
header and all, stays within 8191 bytes, the limit of FreeBSD's local
socket, and a longer line is cut and marked.

### Delivery from Postfix

`yarilo-lmtp-login` takes local delivery on `127.0.0.1:24`. Point Postfix at
it:

```sh
postconf -e virtual_transport=lmtp:inet:127.0.0.1:24
```

## The admin API on one host

`yarctl backend ...` talks to `yarilo-backend-api`, and so does every admin command: creating an account's mailbox structure, the welcome message, quota, folders. On one host there is no director, and `yarctl` goes straight to the backend API.

Turn it on with systemd by `systemctl enable --now yarilo-backend-api`. On FreeBSD, add `backend-api` to `master.master_components` and run `service yarilo restart`. It needs a token, and the auth master socket so it can ask the userdb about an account:

```yaml
backend_api:
  listen: "127.0.0.1:9105"
  token: "a secret of your own"
  allowed_nets: ["127.0.0.1/32"]
  auth_master_addr: unix:/run/yarilo/auth/auth-master.sock   # /var/run/yarilo/... on FreeBSD
```

Without `auth_master_addr` the backend API does not know the accounts, so `user create` and `user welcome` answer `503`. Give `yarctl` the same token:

```sh
export YARILO_BACKEND_API_TOKEN="a secret of your own"
yarctl --backend-url http://127.0.0.1:9105 backend user create alice@example.com
yarctl --backend-url http://127.0.0.1:9105 backend user welcome alice@example.com
```

The welcome texts are files in a directory you fill, readable by the `yarilo` account. `default.eml` is required; add `<domain>.eml` for a domain with its own:

```yaml
welcome:
  welcome_message_file: /etc/yarilo/welcome/%d.eml   # /usr/local/etc/yarilo/welcome/%d.eml on FreeBSD
```

The backend API checks `default.eml` when it starts and reads the files again at each call, so a text you change counts from the next `user welcome` without a restart. The format and the placeholders are in [`backend welcome`](/operations/yarilo_admin#backend-welcome).

## The file

The configuration the package installs as `/etc/yarilo/yarilo.yaml`, without
its Sieve extension list:

```yaml
## /etc/yarilo/yarilo.yaml for one host; every process reads this file.
general:
  ssl:
    ssl_server_cert_file: /etc/yarilo/tls/cert.pem
    ssl_server_key_file: /etc/yarilo/tls/key.pem
    ssl_min_protocol: TLS1.2
  xclient:
    trusted_nets: ["127.0.0.1/32"]

## The sockets carry no TLS: their permissions and the peer check are the boundary.
internal_tls:
  enabled: false

services:
  ## The login proxies, on the mail ports.
  imap_login:
    enabled: true
    port: 143
    ssl_mode: starttls
  imaps_login:
    enabled: true
    port: 993
    ssl_mode: ssl
  pop3_login:
    enabled: true
    port: 110
    ssl_mode: starttls
  pop3s_login:
    enabled: true
    port: 995
    ssl_mode: ssl
  submission_login:
    enabled: true
    port: 587
    ssl_mode: starttls
    auth_allow_cleartext: false
  submissions_login:
    enabled: true
    port: 465
    ssl_mode: ssl
    auth_allow_cleartext: false
  ## yarilo-lmtp-login takes mail from the local MTA without a login.
  lmtp_login:
    enabled: true
    port: 24
    address: 127.0.0.1
    ssl_mode: "no"
  managesieve_login:
    enabled: true
    port: 4190
    ssl_mode: starttls
  jmap_login:
    enabled: true
    port: 8443
    ssl_mode: ssl
    auth_allow_cleartext: false

  ## The session backends, behind the proxies; an empty address is 127.0.0.1.
  imap:
    enabled: true
    port: 10143
    ssl_mode: "no"
    xclient_protocol: true
  pop3:
    enabled: true
    port: 10110
    ssl_mode: "no"
    xclient_protocol: true
  submission:
    enabled: true
    port: 10587
    ssl_mode: "no"
    xclient_protocol: true
  lmtp:
    enabled: true
    port: 10024
    ssl_mode: "no"
    xclient_protocol: true
  managesieve:
    enabled: true
    port: 14190
    ssl_mode: "no"
    xclient_protocol: true
  jmap:
    enabled: true
    port: 10443
    ssl_mode: "no"
    xclient_protocol: true

imap_login_service:
  backend_addr: 127.0.0.1:10143
pop3_login_service:
  backend_addr: 127.0.0.1:10110
submission_login_service:
  backend_addr: 127.0.0.1:10587
lmtp_login_service:
  backend_addr: 127.0.0.1:10024
managesieve_login_service:
  backend_addr: 127.0.0.1:14190
## WebSocket push needs websocket_ticket_key, a secret of your own.
jmap_login_service:
  backend_addr: 127.0.0.1:10443
jmap_service:
  auth_master_addr: unix:/run/yarilo/auth/auth-master.sock

## IMAP session resume needs resume_ticket_key, a secret of your own (for
## example `openssl rand -base64 36`); without it a backend restart closes the
## IMAP sessions and yarilo-auth says so at start.
auth_service:
  listen: unix:/run/yarilo/auth/auth-client.sock
  addr: unix:/run/yarilo/auth/auth-client.sock
  master_listen: unix:/run/yarilo/auth/auth-master.sock
  master_addr: unix:/run/yarilo/auth/auth-master.sock
  socket_group: yarilo-auth
  ## The backends and yarilo-delivery reach it; only yarilo-delivery issues sessions.
  master_socket_group: yarilo-master
  master_session_users: [yarilo-delivery]

warden_service:
  listen: unix:/run/yarilo/auth/warden.sock
  addr: unix:/run/yarilo/auth/warden.sock
  socket_group: yarilo-auth

## One host: lock state in memory, on a socket only yarilo reaches.
locks_service:
  mode: embedded
  socket: /run/yarilo/locks/locks.sock
  socket_group: yarilo
locks_client:
  mode: embedded
  socket: /run/yarilo/locks/locks.sock

## yarilo-dict opens the dict databases; the sessions reach it over this socket.
dict_service:
  dict_listen: unix:/run/yarilo/dict/dict.sock
  dict_addr: unix:/run/yarilo/dict/dict.sock
  socket_group: yarilo

## SQLite, or MySQL or PostgreSQL with the password in /etc/yarilo/auth.env.
auth:
  passdb:
    - driver: sqlite
      dsn: /var/lib/yarilo/auth/users.db
    # - driver: mysql
    #   dsn: "yarilo:${YARILO_AUTH_DB_PASSWORD}@tcp(127.0.0.1:3306)/yarilo"
    # - driver: postgres
    #   dsn: "postgres://yarilo:${YARILO_AUTH_DB_PASSWORD}@127.0.0.1:5432/yarilo?sslmode=disable"

storage:
  mail_driver: maildir
  maildir_root: /var/mail/vhosts
  mail_home: "%d/%u"

## Submission and Sieve send through the local MTA.
protocol:
  jmap:
    jmap_base_url: "https://mail.example.org:8443"
  submission:
    relay:
      submission_relay_host: 127.0.0.1
      submission_relay_port: 25
sieve:
  sieve_enabled: true
  sieve_scripts_driver: fs
  sieve_submission_host: 127.0.0.1:25

## SQLite, or MySQL or PostgreSQL with the password in /etc/yarilo/dict.env.
dicts:
  metadata:
    driver: sql
    settings:
      driver: sqlite
      dsn: /var/lib/yarilo/state/metadata.db
      namespace: metadata
```

The shipped file lists every Sieve extension in
[`sieve.sieve_extensions`](/features/sieve#sieve.sieve_extensions) except
`vnd.yarilo.execute`, `vnd.yarilo.pipe` and `vnd.yarilo.filter`, which run
programs as the `yarilo` account. Add them only with program directories you
trust: it names
[the programs a Sieve pipe may run](/features/sieve#sieve.sieve_pipe_bin_dir)
and [the programs a Sieve filter may run](/features/sieve#sieve.sieve_filter_bin_dir),
`/usr/libexec/yarilo/sieve-pipe` and `sieve-filter`, under
`/usr/local/libexec/yarilo` on FreeBSD.

It also reads a spam score for the spamtest extension from the
`X-Spam-Score` header, out of 10:
[`sieve.sieve_spamtest_status_header`](/features/sieve#sieve.sieve_spamtest_status_header)
and
[`sieve.sieve_spamtest_max_value`](/features/sieve#sieve.sieve_spamtest_max_value).
The FreeBSD sample, `/usr/local/etc/yarilo/yarilo.yaml.sample`, holds the
same keys with the paths of [Paths](#paths) and its `master` section.

The MTA delivers to `127.0.0.1:24` (`lmtp_login`). For Postfix:

```sh
postconf -e virtual_transport=lmtp:inet:127.0.0.1:24
```

It authenticates its users, if it does, through `yarilo-sasl-login`; see
[Docker Compose](/installation/docker_compose) for the MTA side.

See [Services](/architecture/services) for the listener keys and the Unix
socket rules.
