# GlobalProtect Quick Settings

A GNOME Shell extension that puts the Palo Alto Networks **GlobalProtect** VPN in
Quick Settings: one click to connect, one click to disconnect, and your
connection details at a glance.

It exists for the plain GlobalProtect Linux package, which has **no GUI at all** —
on those systems this is the only front end besides typing `globalprotect` in a
terminal.

| Quick Settings | Preferences |
|---|---|
| ![GlobalProtect waiting for sign-in in Quick Settings](docs/quick-settings.png) | ![Preferences with portal and generated commands](docs/preferences.png) |

While connected, the same menu shows the tunnel details — the fields below, plus
whatever else the client reports:

```text
  Status        Connected
  User          karom
  Portal        vpn.example.com
  Gateway       vpn-gw01.example.com
  Description   CORP-VPN-GW-60
  Assigned IP   10.210.0.11
  Gateway IP    203.123.60.243
  Protocol      IPSec
  Uptime        00:01:14
  ─────────────────────────────
  Refresh
  Preferences
```

## Features

- **Connect / disconnect** from a Quick Settings tile. Clicking while it is
  waiting for sign-in cancels the attempt.
- **Status at a glance**: connected, connecting, disconnecting, disconnected, or
  service unavailable, with the gateway name in the subtitle.
- **Connection details** in the tile menu: user, portal, gateway, gateway
  description, assigned IP, gateway IP, protocol and a live uptime counter.
- **Top bar icon** while connected or connecting, so the state is visible with the
  panel closed.
- **Reopen sign-in page** while waiting for an SSO login, for when the browser
  tab gets closed.
- **Preferences** that show the portal GlobalProtect already knows, and generate
  the equivalent terminal commands with copy buttons.
- **No automatic connect.** Nothing connects unless you click it.
- **Does not hammer the CLI.** See [Design rules](#design-rules) — this is the
  part that matters.

## Requirements

- GNOME Shell **48**. Other versions are untested, so the extension will not
  load them.
- The official GlobalProtect client installed, with `globalprotect` on `PATH`
  (or set its path in preferences).
- A running `PanGPS` service and a `PanGPA` agent for your user. The client's
  own init setup handles this; the extension never starts them.
- No root access, no helper daemon, no network access of its own.

Developed and tested on **Void Linux, GNOME Shell 48.7 on Wayland, runit,
elogind**, with **GlobalProtect 6.3.3-719** (plain package, no `PanGPUI`), against
a SAML/SSO portal with several gateways. Feedback from other distros and portals
is welcome.

## Install

Not on extensions.gnome.org yet. Install from source (needs `gjs`, `zip` and
`glib-compile-schemas`):

```sh
git clone https://github.com/<your-name>/gpa-gnome-qs.git
cd gpa-gnome-qs

# copies into ~/.local/share/gnome-shell/extensions/ and compiles the schema
make install
```

Or build a zip and let GNOME Shell install it:

```sh
make pack
gnome-extensions install --force \
  dist/globalprotectalto-gnome-qs@cawacode.web.id.shell-extension.zip
```

Then **log out and back in** (on Wayland a running shell cannot pick up new
extensions), and enable it:

```sh
gnome-extensions enable globalprotectalto-gnome-qs@cawacode.web.id
```

If it does not appear, check that it is enabled in
`gsettings get org.gnome.shell enabled-extensions`.

**Uninstall:**

```sh
gnome-extensions disable globalprotectalto-gnome-qs@cawacode.web.id
make uninstall
```

## First run

The extension never invents a portal. It uses, in order:

1. the **Portal address** set in preferences;
2. the portal GlobalProtect last used, from
   `/opt/paloaltonetworks/globalprotect/pangps.xml`;
3. the portal in the last status reply in `~/.GlobalProtect/PanGPA.log`.

So if GlobalProtect has connected on this machine before, the tile just works.
If nothing is known yet, connect once from a terminal:

```sh
globalprotect connect --portal vpn.example.com
```

Use the **bare host name** — `https://vpn.example.com` fails with a misleading
"Cannot connect to GlobalProtect Portal". The extension strips a pasted URL down
to the host for you, and **Preferences → Run in a terminal** shows the exact
commands for your portal.

Then finish the sign-in in the browser that opens. A connect with SAML can take a
while: the portal login plus one login per gateway the client tries. The tile
shows *Waiting for sign-in…* for as long as that runs.

## What the tile means

| Tile | Meaning | Clicking |
|---|---|---|
| **Connected** · gateway | tunnel is up | disconnects |
| **Waiting for sign-in…** | portal/gateway auth in progress, browser tab open | cancels the attempt |
| **Disconnecting…** | disconnect in flight | does nothing |
| **Disconnected** | client is idle | connects |
| **Internal network** | client reports `Internal` | connects |
| **Service not running** | `PanGPS` daemon is down | explains what to do |
| **Agent starting…** | daemon up, `PanGPA` agent not there yet (normal for a few minutes after a service restart) | explains what to do |
| **Not installed** | `globalprotect` not found | explains what to do |
| **Status unknown** | CLI did not answer usefully | tries to connect |

Note that `globalprotect disconnect` also *disables* the client until you connect
again. That is how the vendor CLI behaves, not something this extension adds.

## Preferences

- **Portal address** — pre-filled from GlobalProtect's own config when known.
  Full URLs are reduced to `host[:port]`.
- **globalprotect command** — optional path, for installs outside `PATH` and
  `/usr/bin`.
- **Check while connected (seconds)** — background status checks, default 60,
  `0` disables them. Nothing is checked in the background while disconnected.
- **Run in a terminal** — the equivalent CLI commands, with copy buttons.

## Design rules

GlobalProtect's CLI is not safe to call in a loop. Every invocation registers as
a session attempt, so a chatty extension makes your *own* connect fail with
*"a GlobalProtect connection is already established"* — this is a real failure
mode, not a theory. This extension is built to avoid it:

1. **One CLI call in flight, ever.** All calls go through a single serial queue.
2. **Connect only on click.** No auto-connect, no reconnect, no timers that
   connect.
3. **No polling while an action is pending.** During a connect or disconnect the
   CLI is left alone; state is read from the agent log.
4. **State comes from the log, not the CLI.** `PanGPA.log` is watched with a file
   monitor, which cannot race anything. The CLI is used for the initial read,
   menu refreshes (rate limited to one every 10 s), after an action, and every
   `poll-seconds` *while connected*.
5. **Never call the CLI without an agent.** It hangs for minutes when `PanGPA`
   is missing, so `/proc` and the IPC socket are checked first.
6. **Never start `PanGPA`.** The daemon starts it; a hand-started agent that
   outlives its daemon wedges the service.
7. **Treat the CLI output as unstable.** It is human text padded with spaces and
   `\r`. Everything is trimmed and prefix-matched.
8. **Sanitise the portal.** Schemes, paths, userinfo and fragments are stripped,
   so a pasted URL cannot become a bogus host name.

## How it works

```
~/.GlobalProtect/PanGPA.log ──file monitor──▶ logWatcher ─┐
/proc scan + /var/run/pangps_uds.sock ─────▶ liveness   ─┼─▶ Client ──▶ tile, menu, top bar icon
/opt/paloaltonetworks/globalprotect/pangps.xml ─▶ portal ─┘
                       ▲                                  │
                       └────────── single CLI queue ◀───────┘ click
```

No D-Bus interface, no socket protocol, no reimplementation of GlobalProtect —
just the supported CLI plus its log file. Nothing runs as root; the extension
never asks for privileges and cannot restart services for you.

## Troubleshooting

**"The GlobalProtect service is not running"** — `PanGPS` is down:

```sh
sudo sv status gpd            # runit
sudo sv restart gpd
# or: sudo systemctl restart gpd
```

**"The GlobalProtect agent is not running yet"** — `PanGPA` is missing. The
daemon starts it itself, usually within seconds, and up to ~5 minutes after a
daemon restart. Wait, then use Refresh. Do **not** start `PanGPA` by hand; if you
did, kill it before restarting the daemon:

```sh
pkill -u "$(id -u)" -x PanGPA
sudo sv restart gpd
```

**A connect fails with "already established"** — something else is polling the
CLI. Disable other GlobalProtect extensions and check what is writing to
`~/.GlobalProtect/PanGPI.log`.

**Several browser tabs open during one connect** — the client signs in to the
portal and then to each gateway it tries. Gateways that reject the first login
cause another round. The extension does not cause this; it just reports what the
client does.

**Tile stuck on "Service not running" after restarting the service** — it
re-checks on its own every 10 seconds, so it should recover by itself. If the
agent is what is missing, that can take a few minutes; there is nothing to press.

**Where are the logs?**

```sh
tail -f ~/.GlobalProtect/PanGPA.log   # agent, has the state replies
tail -f ~/.GlobalProtect/PanGPI.log   # one entry per CLI call
tail -f /opt/paloaltonetworks/globalprotect/PanGPS.log   # daemon, root-owned
journalctl -f -o cat /usr/bin/gnome-shell   # extension errors
```

## Known limitations

- GNOME Shell 48 only. The Quick Settings API differs between releases; 47 and
  49 would need testing and likely small changes.
- **Single portal.** One portal at a time, no profiles.
- Live state comes from `PanGPA.log` at the vendor's debug level. With logging
  turned down the tile still resolves after each CLI call, but you lose the
  instant updates while a connect is in progress. Raise it with
  `globalprotect set-log --level debug`.
- The log format is undocumented and may change between client versions. Parsing
  is version-tolerant but the failure mode is "Status unknown", never a wrong
  "connected".
- No traffic statistics, no gateway picker, no auto-connect, no per-network rules.
- No translations yet; the code is wrapped for `gettext` but ships English only.
  Strings are in place, so a `.po` drop-in is welcome.
- Not on extensions.gnome.org yet.

## Development

Pure GJS, GNOME Shell APIs only. No build step beyond the schema, no third-party
libraries, no bundler.

```sh
make test     # unit tests for the parsers (gjs, no shell needed)
make schemas  # compile the GSettings schema
make pack     # build dist/<uuid>.shell-extension.zip
make install  # test + install into ~/.local/share/gnome-shell/extensions/
```

Layout:

```
extension.js        entry point: wires Client to the Quick Settings indicator
prefs.js            preferences window
lib/client.js       VPN state machine, all CLI calls, all rules
lib/cli.js          serialized async CLI runner with timeouts and abort
lib/logWatcher.js   file monitor + tail of PanGPA.log
lib/parse.js        pure parsing helpers (unit tested)
lib/liveness.js     /proc and socket checks, no CLI
lib/portal.js       portal resolution: preference, then pangps.xml
lib/quickSettings.js  tile, menu rows and indicator
tests/parse.test.js   `gjs -m tests/parse.test.js`
docs/PRD.md         product requirements and design decisions
globalprotect-research.md  notes on how the client actually behaves
```

Changing UI on Wayland needs a shell restart: log out and back in (`Alt+F2` then
`r` only works on X11). Or test in a nested session:

```sh
dbus-run-session -- gnome-shell --nested --wayland
```

Contributions are welcome, especially: reports from other distros, portals and
client versions, connected/disconnected log samples so the parsers can be pinned
down, and translations.

## Credits

Thanks to the GlobalProtect community for years of notes on how the client
behaves; `globalprotect-research.md` in this repo records what was verified on
the development machine, including several behaviours that shaped the design.

This project is not affiliated with or endorsed by Palo Alto Networks.
GlobalProtect is a trademark of Palo Alto Networks, Inc.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
