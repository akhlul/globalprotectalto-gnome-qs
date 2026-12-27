# PRD — GlobalProtect Quick Settings for GNOME

| | |
|---|---|
| Status | Draft v0.2 (scope: one extension; UUID `globalprotectalto-gnome-qs@cawacode.web.id`) |
| Date | 2026-12-21 |
| Target | GNOME Shell 48 (Wayland), ESM extension format |
| Reference host | minorica — Void Linux, runit, elogind, no systemd |
| Source of truth for facts | [`globalprotect-research.md`](../globalprotect-research.md) |

---

## 0. Scope decisions (v0.3, supersedes anything below that disagrees)

Confirmed by the user before implementation:

- **One extension**, UUID `globalprotectalto-gnome-qs@cawacode.web.id`.
- **Features:** connect, disconnect, and show connection **status and details**
  (gateway, description, assigned IP, gateway IP, protocol, uptime, user, portal,
  last message).
- **No automatic connect**, ever. Connect happens only on a user click.
- **Polling is minimal.** State comes from the `PanGPA.log` event stream and local
  process checks. The CLI is called on enable, on menu open (rate limited), after
  an action, and every `poll-seconds` (default 60, 0 = off) *only while connected*.
  Never while disconnected or while a connect/disconnect is pending.
- **Deferred:** notifications settings, translations scaffold, multi-portal,
  statistics, gateway switching.

Verified on the reference host while building:

- `show --status` and `show --details` output carries `\r` and long space
  padding; parsers split on `\r`/`\n` and trim.
- Observed `<state>` values: `Retrieving configuration...`, `Discovering network...`,
  `Connecting...`, `Connected`, `Disconnected`. All of the first three are "pending".
- `Disconnected` can appear for milliseconds in the middle of a connect (a gateway
  rejecting its first login), so it is debounced while connecting.
- A connect can open the browser several times (portal, then each gateway).
- The CLI hangs for minutes when the agent is not running, so the extension checks
  `/proc` first and always uses a timeout.
- After a daemon restart the agent may be absent for about 5 minutes.
- Under GJS, `communicate_utf8_async` promisified returns `[stdout, stderr]`
  without the leading boolean.
- `gnome-extensions pack` segfaults on the reference host; the Makefile zips by hand.

## 1. Summary

A GNOME Shell extension that adds a **Quick Settings toggle** for the Palo Alto
Networks GlobalProtect VPN client. It is the only front end on machines running
the plain (no `PanGPUI`) GlobalProtect package. It must be reliable first and
featureful second: the existing extension (`gp-gnome@totoshko88.github.io`)
polls the CLI every 5 s and thereby blocks the user's own connect attempts
(research §8.3). Avoiding that failure mode is the central requirement.

## 2. Problem

1. The plain GlobalProtect package ships no GUI. The CLI is the only control
   surface, and its output is padded, human-oriented text.
2. The CLI is not safe to hammer. Each invocation looks like a session attempt,
   so frequent polling makes real connects fail with a misleading "already
   established" error.
3. SSO is browser-based and can take up to 600 s. Users need to see that as
   "connecting", not as a hang, and to recover a closed login tab.
4. Service failures (daemon down, agent down, stale agent wedging the daemon) are
   opaque. The CLI reports them as `ConnectToGPA fail with error 2`.
5. No D-Bus interface or usable socket exists, so there is no clean API.

## 3. Goals

| ID | Goal |
|---|---|
| G1 | Connect and disconnect from the Quick Settings panel in one click |
| G2 | Show accurate state: connected, disconnected, connecting, unavailable |
| G3 | **Never interfere** with user-initiated connects (no poll-induced lockout) |
| G4 | Make SSO usable: show progress, allow reopening the login page |
| G5 | Surface failures with an actionable message, not raw CLI errors |
| G6 | Work with zero setup beyond installing the extension, with an optional prefs page |

## 4. Non-goals

- Replacing or reimplementing the GlobalProtect client or its protocol.
- Speaking to `pangps_uds.sock` or the SysV queue (code-signed, not viable —
  research §3).
- Starting `PanGPA` directly (research §8.1). Ever.
- Managing the daemon with root privileges, or running `sudo` from the shell.
- Credential storage. SSO is handled by the browser and IdP.
- Multi-portal profile management in v1.
- Supporting GNOME < 48 in v1.
- Packaging for distros other than a plain `gnome-extensions` zip in v1.

## 5. Users

**Primary:** a Linux desktop user at an organisation using GlobalProtect with
SAML/SSO, running the plain package, who wants to toggle the VPN from the shell.

**Secondary:** the same user on non-systemd distros (Void, Alpine, Artix) where
vendor units are unused and service troubleshooting is manual.

## 6. User stories

1. As a user, I click the VPN tile and I'm connected to my saved portal after SSO.
2. As a user, I see the tile pulse as "Connecting…" while I log in in the browser.
3. As a user, if I close the login tab, I can reopen it from the menu.
4. As a user, I click the tile again and I'm disconnected. The menu tells me
   this also disables the client until I reconnect.
5. As a user, if the VPN service isn't running, the tile is greyed out and says
   so, rather than failing silently.
6. As a user, I can set or change the portal in preferences, typing a URL without
   breaking anything.
7. As a user, I can open the GlobalProtect logs from the menu when something
   is wrong.

## 7. Functional requirements

### 7.1 Quick Settings tile

- A `QuickMenuToggle` subclass registered through `SystemIndicator`
  (`resource:///org/gnome/shell/ui/quickSettings.js`).
- Icon: themed `network-vpn-symbolic`. Do not reference `gpa.png` (research §8.4).
- Subtitle shows current state, and the portal host when known.
- Indicator in the top bar is visible only when connected or connecting.

State mapping:

| Client state | Tile | Interactive | Subtitle |
|---|---|---|---|
| `Connected` | checked | yes | "Connected · `<portal>`" |
| `Disconnected` | unchecked | yes | "Disconnected" |
| `Retrieving configuration...` | busy/pending | **no** (except Cancel in menu) | "Waiting for sign-in…" |
| `Internal` | unchecked | yes | "Internal network" |
| Agent or daemon down | unchecked, insensitive | no | "Service not running" |
| Unknown / parse failure | unchecked, insensitive | no | "Status unavailable" |

### 7.2 Menu

Header: "GlobalProtect". Items, shown when applicable:

| Item | When | Action |
|---|---|---|
| Connect / Disconnect | always | `connect --portal <host>` / `disconnect` |
| Reopen sign-in page | connecting | `xdg-open ~/GP_HTML/saml.html` |
| Open logs | always | open `~/.GlobalProtect/` in the file manager |
| Preferences | always | `ExtensionPreferences.openPreferences` |
| Last error | if error present | read-only label with error text |

`Disconnect` carries a tooltip or secondary label noting that it also disables
the client (research §4).

### 7.3 State acquisition

Hybrid model per research §5 and §8.3:

1. **Primary (passive):** watch `~/.GlobalProtect/PanGPA.log` with `Gio.FileMonitor`
   and parse the last `===> response sent to UI/CLI = <response>…</response>`
   block. Yields `state`, `error`, `user-name`, `gateway-list`, `portal-status`,
   `last-url`, `disable`. Zero CLI calls.
2. **Fallback / verification:** a single `globalprotect show --status` call, at
   most every **30 s** while idle, and only when the log yields no state
   (missing file, debug level too low, parse failure).
3. **Liveness:** `PanGPA` presence by scanning `/proc` for a process named
   `PanGPA` owned by the current UID, and `/var/run/pangps_uds.sock` existence.
   No CLI call needed.

The log parser must tolerate rotation/truncation, partial writes, and an
absent file. Read only the tail (bounded, e.g. last 64 KiB).

### 7.4 Command execution

- All CLI calls go through **one serial queue**. At most one in flight.
- Use `Gio.Subprocess` with async completion. Never block the shell main loop.
- Per-call timeout (default 20 s) with `force_exit` on expiry.
- Output normalised with `trim()` and prefix match; never rely on column
  position or padding width.
- While a user-initiated `connect` or `disconnect` is active, and for a
  cooldown (default 5 s) after, **all polling is suspended**.
- While the state is pending, polling is suspended entirely; state arrives via
  the log monitor. A hard pending timeout of 600 s (portal value) applies,
  then the tile returns to the last known stable state with an error toast.
- "Already established" from the CLI is reported as "A request is already
  in progress", never treated as connected.

### 7.5 Connect flow

1. Resolve the portal: preferences value, else `<Portal>` from
   `/opt/paloaltonetworks/globalprotect/pangps.xml`, else prompt to open prefs.
2. Sanitise (§7.6).
3. Enqueue `globalprotect connect --portal <host>`.
4. Enter pending state. Browser handoff is performed by `PanGPA`; the extension
   does not open the browser itself except via "Reopen sign-in page".
5. Resolve to `Connected` or an error via the log monitor.

### 7.6 Portal input sanitising

Research §8.2: a URL as portal yields a misleading error. Before saving or
passing a portal: strip `scheme://`, userinfo, path, query, and fragment;
keep `host[:port]`; lowercase the host; reject empty or whitespace-only values.
Applied in the prefs UI (on commit) and again defensively at call time.

### 7.7 Error handling

Map known conditions to messages:

| Condition | Message |
|---|---|
| `ConnectToGPA fail with error 2` | "GlobalProtect agent isn't running." |
| Socket missing | "GlobalProtect service (gpd) isn't running." |
| `Cannot connect to GlobalProtect Portal` | "Can't reach the portal. Check the address and network." |
| Pending > 600 s | "Sign-in timed out." |
| CLI not found | "`globalprotect` not found in PATH." |

Each failure is shown as one `Main.notify`/`MessageTray` notification, deduplicated
within 30 s. Unknown errors show the raw first line, trimmed.

When the agent is missing, offer **guidance, not action**:
"Restart the service: `sudo sv restart gpd` / `sudo systemctl restart gpd`."
A "Copy command" menu item is acceptable. The extension never escalates
privileges and never spawns `PanGPA`.

### 7.8 Preferences (Adw)

Via `ExtensionPreferences.fillPreferencesWindow`, backed by GSettings.

| Key | Type | Default | Notes |
|---|---|---|---|
| `portal` | string | `""` | Empty = read from `pangps.xml` |
| `cli-path` | string | `""` | Empty = search `PATH` |
| `idle-poll-seconds` | int | 30 | Min 15, max 300 |
| `pending-timeout-seconds` | int | 600 | Min 60 |
| `show-top-bar-indicator` | bool | true | |
| `notifications` | bool | true | |

## 8. Non-functional requirements

| ID | Requirement |
|---|---|
| N1 | No synchronous I/O or subprocess waits on the main loop |
| N2 | Idle cost ≈ 0: no timers firing faster than the idle poll interval |
| N3 | Clean `disable()`: destroy tile/indicator, cancel subprocesses, remove file monitors and all `GLib` sources |
| N4 | No `sudo`, no `pkexec`, no root helpers |
| N5 | No network access from the extension itself |
| N6 | No telemetry |
| N7 | Passes `gnome-extensions pack` and EGO review guidelines (no obfuscation, no unneeded files, no `Gio.Subprocess` of shell strings) |
| N8 | All user-visible strings wrapped for translation via `gettext` |
| N9 | Subprocess argv built as arrays, never via a shell, so portal input cannot inject |
| N10 | Works when `PanGPA.log` is absent, unreadable, or at the wrong debug level |

## 9. Technical design

### 9.1 Layout

```
gpa-gnome-qs/
├── docs/PRD.md
├── globalprotect-research.md
├── metadata.json
├── extension.js              # enable()/disable(), wiring
├── prefs.js
├── stylesheet.css            # only if needed
├── schemas/
│   └── org.gnome.shell.extensions.gpa-qs.gschema.xml
├── lib/
│   ├── cli.js                # serial queue + Gio.Subprocess wrapper
│   ├── state.js              # State enum, StateStore (signals)
│   ├── logWatcher.js         # FileMonitor + tail + XML parse
│   ├── liveness.js           # /proc scan, socket check
│   ├── portal.js             # sanitise + pangps.xml reader
│   └── quickSettings.js      # QuickMenuToggle + SystemIndicator
├── po/
├── Makefile                  # pack / install / test
└── tests/                    # gjs tests for pure modules
```

### 9.2 Metadata

```json
{
  "uuid": "globalprotectalto-gnome-qs@cawacode.web.id",
  "name": "GlobalProtect Quick Settings",
  "description": "Quick Settings toggle for the Palo Alto GlobalProtect VPN client.",
  "shell-version": ["48"],
  "settings-schema": "org.gnome.shell.extensions.gpa-qs",
  "gettext-domain": "gpa-qs"
}
```

The UUID is confirmed as `globalprotectalto-gnome-qs@cawacode.web.id`. Scope is a single extension.

### 9.3 Modules and data flow

```
 PanGPA.log ──FileMonitor──▶ logWatcher ─┐
 /proc, socket ─────────────▶ liveness  ─┼─▶ StateStore ──signals──▶ quickSettings (tile, menu, indicator)
 globalprotect show --status ▶ cli ──────┘                                 │
                                   ▲                                       │ click
                                   └──────────── cli queue ◀───────────────┘
```

`StateStore` holds `{ state, error, portal, user, pendingSince }` and emits
`changed`. UI only reads from it. Only `cli.js` spawns processes. This keeps the
"one call in flight" rule enforceable in one place.

### 9.4 Dependencies

GJS and GNOME Shell stock APIs only: `Gio`, `GLib`, `GObject`, `St`,
`resource:///org/gnome/shell/ui/*`. XML from the log is parsed with targeted
regex on the known tags, or `GLib.MarkupParser`, avoiding any third-party library.

## 10. Hard rules (carried from research §10)

1. One CLI call in flight, ever.
2. No polling while an action is pending.
3. Never spawn `PanGPA`.
4. Strip URL schemes from portal input.
5. Treat padded CLI output as unstable: `trim()` and prefix-match.

## 11. Milestones

| M | Scope | Exit criteria |
|---|---|---|
| M0 | Scaffold: metadata, schema, empty tile, Makefile, install script | Extension enables/disables cleanly in a nested shell |
| M1 | `cli.js` serial queue, `portal.js`, `liveness.js`, unit tests | Tests pass under `gjs`. No two CLI calls ever overlap |
| M2 | `logWatcher.js` + `StateStore`; read-only tile showing live state | Tile tracks state through a manual connect/disconnect with zero CLI polling |
| M3 | Connect/disconnect, pending state, reopen SSO, errors, notifications | Full SSO round trip works end to end on minorica |
| M4 | Prefs UI, GSettings, translations scaffold | Settings take effect without restart |
| M5 | Hardening: suspend/resume, agent restart, log rotation, 24 h soak | No leaks, no lockouts, clean `disable()` |
| M6 | Packaging: `gnome-extensions pack`, README, screenshots | Zip installs on a fresh profile |

## 12. Acceptance criteria

- **A1.** With the extension enabled for 1 h idle, `PanGPI.log` contains at most
  ~2 entries per minute attributable to it (target: 0 when the log yields state).
- **A2.** A manual `globalprotect connect` run in a terminal while the extension
  is enabled is never rejected with "already established" because of the extension.
- **A3.** Tile transitions Disconnected → Connecting → Connected within 2 s of
  the corresponding log entry.
- **A4.** Killing `PanGPA` flips the tile to "Service not running" within 5 s;
  `PanGPS` respawning it restores the correct state without user action.
- **A5.** Entering `https://vpn.example.com/global-protect/` in prefs stores and
  uses `vpn.example.com`.
- **A6.** `gnome-extensions disable` leaves no timers, monitors, or child
  processes (verified via `journalctl`/`ps` and Looking Glass).
- **A7.** No unhandled exceptions in the shell log during a connect, disconnect,
  agent restart, and suspend/resume cycle.

## 13. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Log format is undocumented and may change between versions | State goes stale | CLI fallback; version-pin the parser tests; degrade to "Status unavailable" |
| Debug level < 5 means no response lines | No passive state | Detect, fall back to slow CLI poll; document `set-log --level debug` |
| CLI polling still races even at 30 s | Lockouts | Make interval configurable; suspend around actions; verify §11 open question on the guard |
| Parsing `Connected` is unverified (never captured) | Wrong state | Capture real connected output in M2/M3 before finalising the map |
| `PanGPA.log` growth/rotation | Missed events | Bounded tail reads; re-open on inode change |
| Suspend/resume behaviour with elogind untested | Stale state | Re-sync on `PrepareForSleep` signal; test in M5 |
| GNOME 49+ API changes | Breaks later | Isolate Shell imports in `quickSettings.js`; widen `shell-version` after testing |

## 14. Open questions

Carried from research §11, plus new ones. To resolve during M2–M3 on the host:

1. Exact `show --details` / `--statistics` output when connected (needed for an
   optional "details" submenu — deferred out of v1 if unresolved).
2. Literal `<state>` value for connected and `Internal`.
3. Does the `globalprotectcallback://` round trip complete under Wayland with
   the default browser?
4. Is "already established" a CLI-side guard or daemon state?
5. Behaviour across suspend/resume with elogind.
6. Observed during PRD drafting: `show --status` returned
   `Retrieving configuration...` on the reference host with no user action.
   Determine whether a stale pending state persists after a timed-out SSO, and
   how a user cancels it. This decides whether a "Cancel" menu action is needed
   and what it calls.
7. ~~One extension or several?~~ Resolved: **one** Quick Settings extension.

## 15. Out of scope for v1 (future)

- Gateway switching (`set-preferred-gateway`, `show --manual-gateway`)
- Traffic statistics submenu
- `rediscover-network`, `resubmit-hip` actions
- Multiple portal profiles
- Auto-connect on login or on specific networks
- systemd/`gpd` restart helper via polkit
- GNOME 47 and 49+ support
