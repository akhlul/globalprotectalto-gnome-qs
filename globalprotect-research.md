# GlobalProtect on Void Linux — research notes

Background research for a GNOME Quick Settings extension that controls the
Palo Alto Networks GlobalProtect VPN client.

Everything here was observed directly on **minorica** (Void Linux, GNOME 48,
Wayland, runit) on 2026-12-21 while getting the client working against the
portal `vpn.bps.go.id`. Items that are inference rather than observation are
marked as such.

- Client version: **6.3.3-719** (`globalprotect show --version`)
- Vendor bundle: `PanGPLinux-6.3.3-c63.tgz` / `-c76.tgz`, both containing
  `6.3.3.1-700` packages
- Install flavour: the **plain** package (no `PanGPUI`), so there is no vendor
  GUI and the shell extension is the only front end

---

## 1. Component architecture

Four moving parts. Getting this wrong is the main source of confusion.

| Component | Runs as | Lifetime | Role |
|---|---|---|---|
| `PanGPS` | root | supervised daemon | Does all real work: HTTPS to portal/gateway, tunnel, routes, iptables, DNS |
| `PanGPA` | the logged-in user | one per user session | Agent. Owns the user-facing session state and the browser handoff |
| `globalprotect` | the invoking user | one-shot per command | CLI (logs call it **GPI**). Talks to `PanGPA`, never to `PanGPS` |
| `PanGPUI` | the user | optional | Qt5 WebEngine GUI. **Not installed** in the plain package |

The call chain is strictly:

```
globalprotect (CLI)  ->  PanGPA (user agent)  ->  PanGPS (root daemon)  ->  network
```

**This matters for the extension:** there is no D-Bus interface and no socket you
can usefully talk to. The only supported entry point is the `globalprotect` CLI,
which requires `PanGPA` to be alive. If `PanGPA` is down the CLI falls back to
"direct mode" and every call fails with:

```
Error(  70): ConnectToGPA fail with error 2.
```

`error 2` is `ENOENT`.

### Who starts whom

- `PanGPS` is started by the init system (here: runit, `/etc/sv/gpd`).
- `PanGPS` starts `PanGPA` itself, via `runuser -u <user>`, in a thread called
  `StartPanGPAThread`. Observed: killing `PanGPA` gets it respawned within
  seconds, with its parent visible as
  `/sbin/runuser -u karom /opt/paloaltonetworks/globalprotect//PanGPA start`.
- `/etc/xdg/autostart/gpa.desktop` runs `PanMSInit.sh`, which starts `PanGPA`
  only if none is running for `$USER`. This is the login-time path.
- **Do not start `PanGPA` by hand.** A manually started agent that outlives its
  daemon wedges the next `PanGPS` start (see §8.1).

`PanMSInit.sh` in full:

```sh
#!/bin/bash
PANGPA=/opt/paloaltonetworks/globalprotect/PanGPA
pgrep -u $USER PanGPA > /dev/null 2>&1
if [ $? -ne 0 ]; then
  if [ -f $PANGPA ]; then
    $PANGPA start &
  fi
fi
```

---

## 2. Paths

| Path | Notes |
|---|---|
| `/opt/paloaltonetworks/globalprotect/` | Install root ("Working Directory") |
| `/usr/bin/globalprotect` | Symlink to `$GP_DIR/globalprotect` |
| `~/.GlobalProtect/` | Per-user state ("User Directory") |
| `~/.GlobalProtect/PanGPA.log` | **Agent log — the useful one for status** |
| `~/.GlobalProtect/PanGPI.log` | CLI log. One entry per CLI invocation |
| `~/.GlobalProtect/pangpa.xml` | Agent settings incl. captured session env |
| `$GP_DIR/PanGPS.log` | Daemon log, root-owned, mode 644 (world-readable) |
| `$GP_DIR/pangps.xml` | Daemon settings, incl. `<Portal>` last used |
| `$GP_DIR/pan_gp_event.log` | Event log |
| `/etc/globalprotect/.ipc_key` | 32 random bytes, 644 root:root. Required by 6.3.3 |
| `/var/run/pangps_uds.sock` | `PanGPS` IPC socket, mode `srw-rw-rw-` |
| `/var/run/PanGPS.pid` | Stale copies block startup; cleared by `pre_exec_gps.sh` |
| `~/GP_HTML/saml.html` | Generated SSO page, see §6 |
| `/usr/share/applications/gp.desktop` | `globalprotectcallback://` scheme handler |

Confirm at runtime with `globalprotect show --gp-dir`:

```
GlobalProtect Working Directory: /opt/paloaltonetworks/globalprotect/
GlobalProtect User Directory:    /home/karom/.GlobalProtect
```

---

## 3. IPC

Two mechanisms, both internal — documented so you recognise them in logs, not
because you should use them.

**Unix domain socket**, `PanGPS` side:

```
[SecureIPC-UDS-Server] Starting UDS server on /var/run/pangps_uds.sock
[SecureIPC-UDS-Server] Server started successfully
[SecureIPC-UDS-Server] Using 8-byte header format (secured by peer validation + code signing)
```

Messages are XML wrapped in an 8-byte header, e.g.
`<request><type>status</type></request>`. Peer validation plus code signing
means a third-party client is not going to be accepted. **Inference:** attempting
to speak this protocol directly is not viable for an extension.

**SysV message queue**, agent side. `ipcs -q` shows key `0x000003e9` (1001)
owned by the session user, perms 600. Recreated by each new `PanGPA`. The
vendor's own `gpa.service` carries a long comment warning that a queue left
behind by `gdm-greeter` (UID 60578) blocks the real user, which is why that unit
has `ConditionUser=!gdm-greeter` and a `UID >= 1000` guard. Worth knowing if the
extension ever sees a permanently broken agent.

`/etc/globalprotect/.ipc_key` keys this channel. It is generated by the `.deb`
postinst only — a hand-extracted install without it gives a daemon that starts
and then never talks to its agent.

---

## 4. CLI reference

From `man globalprotect` (February 2025) and `globalprotect --help`.

Two modes: **single command** when a command is given, **interactive prompt**
when not. The extension should always use single-command mode.

### Commands

| Command | Options | Notes |
|---|---|---|
| `connect` | `-p\|--portal <HOST>[:<PORT>]`, `-g\|--gateway <HOST>[:<PORT>]`, `-u\|--username <USER>` | See §8.2 on the host format |
| `disconnect` | `--reason <R>`, `--passcode <P>`, `--ticket <T>` | Also *disables* the app |
| `show` | see below | Read-only queries |
| `rediscover-network` | | Reconnect to best gateway. User-logon mode only |
| `resubmit-hip` | | Resend host info |
| `set-preferred-gateway` | `--name <GATEWAY>` | |
| `set-config` | `[--ssl-only]` | Absent flag clears the mode |
| `set-log` | `-l\|--level debug\|dump` | |
| `remove-user` | | Clears saved credentials, disconnects |
| `import-certificate` | `--location <PATH>` | |
| `collect-log` | | Writes a bundle into `~/.GlobalProtect` |
| `report-issue` | `[--diag]` | |
| `launch-ui` | `[--recover]` | **GUI mode only — unavailable in the plain package** |
| `quit` | | Interactive mode only |

### `show` options

| Option | Returns |
|---|---|
| `--status` | `Connected`, `Disconnected`, `Internal`, `Retrieving configuration...` |
| `--details` | IPs, protocol, uptime |
| `--statistics` | Byte/packet counters in and out, packet errors |
| `--error` | Warnings and errors; `No error.` when clean |
| `--notification` | Notifications |
| `--host-state [hip-interval\|generate-time\|host-info\|antivirus]` | HIP data |
| `--manual-gateway` | On-demand gateway list |
| `--preferred-gateway`, `--ssl-only`, `--welcome-page`, `--gp-dir`, `--version` | |

`show --help` prints `There is no help file.` — use the man page.

### Output format warning

Output is **human-readable text padded with large runs of spaces**, not
machine-readable. Actual captures:

```
                                                                       GlobalProtect status: Disconnected
                                                                       No error.
GlobalProtect: 6.3.3-719
```

So parsing needs `trim()` plus a prefix match, and should tolerate the padding
changing between versions.

---

## 5. Status values and the real state source

`show --status` is the documented surface, but the agent's internal reply is far
richer. `PanGPA.log` logs every reply verbatim at debug level 5:

```
===> response sent to UI/CLI = <response>
  <type>status</type>
  <state>Disconnected</state>
  <error>The network connection is unreachable or the portal is unresponsive. Check the network connection and reconnect.</error>
  <user-name></user-name>
  <gateway-list></gateway-list>
  <portal-status>Invalid portal</portal-status>
  <last-url>vpn.bps.go.id</last-url>
  <disable>no</disable>
  <on-demand>no</on-demand>
  <pan-fips-initialization-status>0</pan-fips-initialization-status>
</response>
```

Observed `<state>` values: `Disconnected`, `Retrieving configuration...`,
`Connected` (per the man page; not yet captured here).
Observed `<portal-status>`: `Invalid portal`.

`<type>` is `status` for polls and `portal` for a connect reply.

**Two viable designs for the extension:**

1. Call `globalprotect show --status` and parse the trimmed line. Simple,
   supported, coarse.
2. Additionally tail `~/.GlobalProtect/PanGPA.log` for
   `===> response sent to UI/CLI =` and parse the XML. Much richer — gives
   error text, username, gateway list, on-demand and disable flags in one shot
   — but depends on debug level 5 and an undocumented log format.

A hybrid looks best: CLI for actions, log tail for live state. **Note** debug
level is set per install (`<DebugLevel>5</DebugLevel>` in `pangpa.xml`, also
`set-log --level debug`); do not assume it.

---

## 6. SAML / SSO via the default browser

This portal uses SAML with browser handoff. Prelogin response from `PanGPS.log`:

```xml
<prelogin-response>
  <authentication-message>Enter login credentials</authentication-message>
  <saml-default-browser>yes</saml-default-browser>
  <saml-auth-status>0</saml-auth-status>
  <saml-auth-method>POST</saml-auth-method>
  <saml-request>…base64…</saml-request>
  <cas-embedded-browser>no</cas-embedded-browser>
  <use-default-browser>yes</use-default-browser>
  <auth-api>no</auth-api>
  <default-browser>yes</default-browser>
  <region>ID</region>
  <server-ip>10.10.10.108</server-ip>
</prelogin-response>
```

Companion debug lines:

```
Portal's saml default browser support = yes
Prelogin default-browser (val) = -10
Prelogin use-default-browser = yes
Portal's saml request id 0
Portal's saml request timeout is 600
```

### The flow

1. CLI sends `connect`; `PanGPA` forwards a `<type>portal</type>` request.
2. `PanGPS` fetches prelogin, sees `saml-default-browser=yes`.
3. `PanGPA` decodes `<saml-request>` into an HTML auto-submitting form and
   writes `~/GP_HTML/saml.html` (mode 600):
   ```
   CPanDefaultBrowserLinux::createSamlHtmlFile: Successfully created SAML HTML file
   CPanDefaultBrowserLinux::tryLaunchBrowser: Launching xdg-open with parameter: /home/karom/GP_HTML/saml.html
   CPanDefaultBrowserLinux::tryLaunchBrowser: Successfully launched xdg-open with pid 3184
   ```
4. The form POSTs to the IdP — here
   `https://accounts.bps.go.id/realms/vpn/protocol/saml` (Keycloak).
5. After login the IdP redirects to `globalprotectcallback://…`, handled by
   `/usr/share/applications/gp.desktop`:
   ```ini
   [Desktop Entry]
   Name=GlobalProtect
   Exec=/usr/bin/globalprotect defaultbrowser %u
   Type=Application
   NoDisplay=true
   MimeType=x-scheme-handler/globalprotectcallback;
   ```
   Note the undocumented `defaultbrowser` subcommand.
6. State stays `Retrieving configuration...` for up to **600 s** while waiting.

### Extension implications

- `Retrieving configuration...` is a legitimate *pending* state, not a hang. Show
  it as "connecting", with a timeout no shorter than the portal's (600 s here).
- The handoff needs a working `xdg-open` and session env. `pangpa.xml` records
  what the agent captured:
  ```xml
  <env-display>:0</env-display>
  <env-xdg-session>wayland</env-xdg-session>
  <env-wayland-display>wayland-0</env-wayland-display>
  ```
  An agent started without session env cannot open a browser. One more reason to
  let `PanGPS` spawn the agent rather than doing it yourself.
- Offering a "reopen login page" action that runs `xdg-open ~/GP_HTML/saml.html`
  is cheap and genuinely useful when the tab gets closed.

---

## 7. Service setup on Void (runit)

No systemd, so the vendor's units are unused. `PanGPS.log` confirms:
`Info ( 427): Systemd is not present`.

What the vendor ships, for reference:

- `gpd.service` — `Type=simple`, `ExecStartPre=pre_exec_gps.sh`,
  `ExecStart=PanGPS`, `WorkingDirectory=$GP_DIR`, `Restart=on-failure`
- `gpa.service` — user unit, `ExecStart=PanGPA start`, with the
  `ConditionUser=!root` / `!gdm-greeter` guards
- `gpd` — SysV init script using `start-stop-daemon --start --background`

So `PanGPS` runs in the **foreground**; both supported inits background it
externally. `IsDaemon is 0` in the log is normal.

The runit equivalent, `/etc/sv/gpd/run`:

```sh
#!/bin/sh
exec 2>&1
cd /opt/paloaltonetworks/globalprotect || exit 1
[ -x ./pre_exec_gps.sh ] && ./pre_exec_gps.sh
exec ./PanGPS
```

`pre_exec_gps.sh` only deletes a stale `/var/run/PanGPS.pid` — skipping it leaves
the daemon unable to start after an unclean shutdown.

Provisioning for this lives in `~/Personal/Void-Baskic/scripts/80-globalprotect.sh`,
which also unpacks the vendor `.deb` with `ar`+`tar` (6.3.3 ships no generic
tarball) and generates the IPC key.

---

## 8. Pitfalls

### 8.1 A stale `PanGPA` wedges `PanGPS` — restart loop

Observed: **274 consecutive `PanGPS` starts**, ~1.2 s apart, each dying
immediately after `debug thread starts`, while a manually started `PanGPA`
from a previous daemon was still alive. Killing the agent let the daemon come up
on the next retry and stay up.

Recovery:

```sh
pkill -u "$(id -u)" -f PanGPA
sudo sv restart gpd            # PanGPS respawns the agent itself
```

**For the extension:** never spawn `PanGPA`. If the agent is missing, surface
"service not running" and offer the daemon restart, letting `PanGPS` do it.

### 8.2 `--portal` takes a hostname, not a URL

Passing a URL makes `PanGPS` split on `:` and try to resolve the scheme:

```
Error( 914): getaddrinfo for fqdn https failed, 16.
Debug( 644): getaddrinfo of https failed with error -2, Name or service not known
```

Surfaced to the user as the thoroughly misleading
`Error: Cannot connect to GlobalProtect Portal.`

```sh
globalprotect connect --portal https://vpn.bps.go.id   # WRONG
globalprotect connect --portal vpn.bps.go.id           # right
```

**For the extension:** strip any scheme and trailing path before passing a
user-entered portal to the CLI. The man page's `<HOST>:<PORT>` form means a bare
`host:port` is fine but `scheme://` never is.

### 8.3 Polling the CLI races manual connects — the big one

The existing `gp-gnome@totoshko88.github.io` extension invokes the CLI every
**5 seconds** (`PanGPI.log` fills with `##### Run GPI into direct mode. #####`).
While that polling ran, every manual connect was rejected with:

```
Unable to establish a new GlobalProtect connection as a GlobalProtect connection
is already established from this Linux system by the same user or another user.
```

The message is wrong — nothing was connected. Disabling the extension made it
stop immediately and `show --status` started answering normally again.

**This is the single most important design constraint.** Each CLI invocation
appears to register as a session attempt, so an aggressive poll loop locks out
the user's own actions.

Mitigations to design in from the start:

- Poll slowly (≥ 15–30 s) and **back off hard** while any state is pending.
- Suspend polling entirely for the duration of a user-initiated
  `connect`/`disconnect`, and for a few seconds after.
- Serialise all CLI calls through a single queue — never two in flight.
- Prefer the `PanGPA.log` tail for routine state and reserve CLI calls for
  actions (§5). Reading a log file cannot race anything.
- Treat "already established" as *"a call is in flight"*, not as connected.

### 8.4 Cosmetic and environment issues

- `$GP_DIR/gpa.png` does not exist in the plain package — only the UI build ships
  it. Use a themed name such as `network-vpn`.
- Harmless `not found` noise at every daemon start, from tools Void lacks:
  `realm`, `/bin/dnsdomainname`, `/usr/sbin/dmidecode`.
- iptables cleanup errors at start and stop are expected on a fresh install:
  `Couldn't load target 'PANGPDNSCHAIN'`, `PANGPSTCHAIN`. `iptables` here is
  `v1.8.13 (legacy)`.
- `PanGPS` loads OpenSSL providers from `/usr/lib64/ossl-modules` — only works
  because Void symlinks `lib64` → `lib`. Fragile Ubuntu assumption.
- No `systemd-resolved`: GlobalProtect rewrites `/etc/resolv.conf` directly and
  NetworkManager may fight it. Fix is `dns=none` under `[main]` in
  `/etc/NetworkManager/NetworkManager.conf`, then `sudo sv restart NetworkManager`.
- `PanGPUI` needs `libQt5WebEngine.so.5` and `libQt5WebEngineWidgets.so.5`.
  Void has `qt5-webengine`, so the GUI build is installable if ever needed.

---

## 9. Debugging recipes

```sh
# Daemon and agent liveness — the first thing to check
ps -eo user,pid,comm | grep -i pangp
sudo sv status gpd

# IPC socket must exist when the daemon is healthy
ls -l /var/run/pangps_uds.sock

# Live agent state, richest source
grep -oE "===> response sent to UI/CLI = .*" ~/.GlobalProtect/PanGPA.log | tail -3

# Did the daemon restart-loop?
grep -c "Start PanGPS service" /opt/paloaltonetworks/globalprotect/PanGPS.log

# Portal negotiation and auth method
grep -nE "prelogin-response|saml|default-browser|getaddrinfo" \
  /opt/paloaltonetworks/globalprotect/PanGPS.log | tail -20

# Is something polling the CLI behind your back?
tail -f ~/.GlobalProtect/PanGPI.log

# Stale agent message queue
ipcs -q

# Reopen a lost SSO tab
xdg-open ~/GP_HTML/saml.html
```

Raise verbosity with `globalprotect set-log --level debug` (or `dump`);
`collect-log` packages everything into `~/.GlobalProtect`.

---

## 10. Suggested extension shape

Drawn from the constraints above, not from any existing implementation.

**State model** — map to Quick Settings as:

| Client state | Toggle |
|---|---|
| `Connected` | on |
| `Disconnected` | off |
| `Retrieving configuration...` | busy/pending, non-interactive |
| agent or daemon down | unavailable, with a "service not running" subtitle |

**Actions:** connect to saved portal, disconnect, reopen SSO page, open logs.
Keep `disconnect` clearly labelled — it also *disables* the client.

**Saved portal** can be read from `$GP_DIR/pangps.xml`:

```xml
<PanSetup>
  <Portal>vpn.bps.go.id</Portal>
  <CurrentVersion>6.3.3-719</CurrentVersion>
</PanSetup>
```

World-readable, so no privilege needed.

**Hard rules**
1. One CLI call in flight, ever.
2. No polling while an action is pending.
3. Never spawn `PanGPA`.
4. Strip URL schemes from portal input.
5. Treat padded CLI output as unstable; `trim()` and prefix-match.

---

## 11. Open questions

Not yet verified on this host — worth settling before relying on them.

- Exact `show --details` / `--statistics` output once connected. Both were empty
  while disconnected, so the parse format is unknown.
- Whether `<state>` is literally `Connected` in the agent XML, and what
  `Internal` looks like.
- Whether the `globalprotectcallback://` round trip completes cleanly under
  Wayland with Chrome as default browser. The handler is registered and the
  browser launches; the full loop has not been confirmed end to end.
- Whether `launch-ui` errors usefully or silently in the plain package.
- Whether "already established" is purely a CLI-side guard or daemon state —
  determines how safe a short poll interval really is.
- Behaviour across suspend/resume. `PanGPS` initialises hibernation detection
  through `systemd-logind` over D-Bus (`PowerManagement: D-Bus connection
  established`), which is `elogind` here — untested.
