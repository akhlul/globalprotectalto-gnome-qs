import GLib from 'gi://GLib';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Cli} from './cli.js';
import {checkLiveness} from './liveness.js';
import {LogWatcher} from './logWatcher.js';
import {resolvePortal} from './portal.js';
import {
    Phase, parseStatusText, parseDetailsText, phaseFromState, friendlyError,
} from './parse.js';

const LOG_PATH = GLib.build_filenamev([GLib.get_home_dir(), '.GlobalProtect', 'PanGPA.log']);

const TICK_SECONDS = 10;
const MIN_REFRESH_SECONDS = 10;
const QUERY_TIMEOUT = 15;
const CONNECT_TIMEOUT = 700;
const PENDING_NOTICE_SECONDS = 660;
const DISCONNECT_DEBOUNCE_SECONDS = 3;
const AFTER_ACTION_SECONDS = 1;

const now = () => GLib.get_monotonic_time() / 1e6;

// Owns the VPN state and every call to the CLI.
//
// Rules, all learned the hard way (see globalprotect-research.md):
//  - one CLI call in flight at a time (Cli queue);
//  - never connect unless the user asked;
//  - never poll while a connect/disconnect is pending;
//  - never call the CLI when the agent is not running, it hangs;
//  - the log is the live source, the CLI confirms.
export class Client {
    constructor(settings, onChange, onNotify) {
        this._settings = settings;
        this._onChange = onChange;
        this._onNotify = onNotify;

        this._cli = new Cli(() => this._settings.get_string('cli-path'));
        this._log = new LogWatcher(LOG_PATH, ev => this._onLogStatus(ev));

        this._destroyed = false;
        this._busy = null;
        this._refreshing = false;
        this._detailsPromise = null;
        this._lastRefresh = 0;
        this._sources = new Set();
        this._tickId = 0;
        this._debounceId = 0;
        this._pendingNoticeId = 0;

        this.state = {
            phase: Phase.UNKNOWN,
            reason: null,
            rawState: '',
            error: '',
            user: '',
            lastUrl: '',
            details: null,
            detailsAt: 0,
        };
    }

    enable() {
        this._log.start();
        this._tickId = this._addTimer(TICK_SECONDS, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
        this.refresh({force: true});
    }

    destroy() {
        this._destroyed = true;
        this._log.stop();
        this._cli.destroy();
        for (const id of this._sources)
            GLib.source_remove(id);
        this._sources.clear();
    }

    get isPending() {
        return this.state.phase === Phase.CONNECTING ||
            this.state.phase === Phase.DISCONNECTING;
    }

    // ---- public actions ------------------------------------------------

    async connect() {
        const {phase} = this.state;
        if (this._busy || ![Phase.DISCONNECTED, Phase.INTERNAL, Phase.UNKNOWN].includes(phase))
            return;
        if (!this._checkLive()) {
            this._notifyUnavailable();
            return;
        }

        const portal = resolvePortal(this._settings.get_string('portal'), this.state.lastUrl);
        if (!portal) {
            this._onNotify(_('No portal known yet. Connect once in a terminal with: globalprotect connect --portal <host>. Preferences can generate the command.'));
            return;
        }

        this._busy = 'connect';
        this._apply(Phase.CONNECTING, {rawState: '', error: ''});

        const res = await this._cli.run(['connect', '--portal', portal], {timeout: CONNECT_TIMEOUT});
        if (this._busy === 'connect')
            this._busy = null;
        if (this._destroyed || res.aborted)
            return;

        // The log usually has reported the outcome already. Only ask the CLI
        // when it has not, so a finished connect costs no extra call.
        if (this.state.phase === Phase.CONNECTING || this.state.phase === Phase.UNKNOWN) {
            await this._wait(AFTER_ACTION_SECONDS);
            if (this._destroyed)
                return;
            await this.refresh({force: true});
        }

        const {phase: after} = this.state;
        if (after === Phase.DISCONNECTED || after === Phase.UNKNOWN) {
            const msg = res.timedOut
                ? _('Connecting timed out.')
                : friendlyError(res.output, _);
            if (msg)
                this._onNotify(msg);
        }
    }

    async disconnect() {
        if (this._busy === 'disconnect' || this.state.phase === Phase.DISCONNECTED)
            return;
        if (!this._checkLive()) {
            this._notifyUnavailable();
            return;
        }

        // A connect may still be waiting on the browser: stop it first.
        this._cli.abortCurrent();
        this._busy = 'disconnect';
        this._cancelDebounce();
        this._apply(Phase.DISCONNECTING, {error: ''});

        const res = await this._cli.run(['disconnect'], {timeout: 30});
        if (this._busy === 'disconnect')
            this._busy = null;
        if (this._destroyed)
            return;

        if (this.state.phase === Phase.DISCONNECTING) {
            await this._wait(AFTER_ACTION_SECONDS);
            if (this._destroyed)
                return;
            await this.refresh({force: true});
        }

        if (this.state.phase === Phase.CONNECTED || this.state.phase === Phase.CONNECTING) {
            const msg = friendlyError(res.output, _);
            this._onNotify(msg ?? _('Could not disconnect.'));
        }
    }

    // Reads state through the CLI. Rate limited and suppressed while an action
    // is pending unless forced.
    async refresh({force = false} = {}) {
        if (this._destroyed || this._busy)
            return;
        if (!this._checkLive())
            return;
        if (this._refreshing)
            return;
        if (!force && (this.isPending || now() - this._lastRefresh < MIN_REFRESH_SECONDS))
            return;

        this._refreshing = true;
        this._lastRefresh = now();
        try {
            const res = await this._cli.run(['show', '--status'], {timeout: QUERY_TIMEOUT});
            if (this._destroyed || this._busy)
                return;

            if (res.timedOut || res.missing) {
                this._apply(Phase.UNKNOWN, {
                    error: res.missing
                        ? _('The globalprotect command was not found.')
                        : _('GlobalProtect did not respond.'),
                });
                return;
            }

            const raw = parseStatusText(res.output);
            if (raw === null) {
                this._apply(Phase.UNKNOWN, {error: friendlyError(res.output, _) ?? ''});
                return;
            }

            const prev = this.state.phase;
            const phase = phaseFromState(raw);
            this._cancelDebounce();
            this._apply(phase, {rawState: raw, error: ''});
            if (phase === Phase.CONNECTED && prev === Phase.CONNECTED)
                await this._loadDetails();
        } finally {
            this._refreshing = false;
        }
    }

    // Called when the menu opens. Cheap and rate limited.
    onMenuOpened() {
        this._checkLive();
        this.refresh();
    }

    // ---- state plumbing ------------------------------------------------

    _apply(phase, extra = {}) {
        const prev = this.state.phase;

        if (phase === Phase.CONNECTING && prev !== Phase.CONNECTING)
            this._armPendingNotice();
        if (phase !== Phase.CONNECTING)
            this._clearPendingNotice();

        const patch = {phase, ...extra};
        if (phase !== Phase.CONNECTED)
            patch.details = null;
        if (phase !== Phase.UNAVAILABLE)
            patch.reason = null;

        Object.assign(this.state, patch);
        this._onChange(this.state);

        if (phase === Phase.CONNECTED && prev !== Phase.CONNECTED)
            this._loadDetails();
    }

    _onLogStatus(ev) {
        if (this._destroyed)
            return;

        const phase = phaseFromState(ev.state);
        if (phase === Phase.UNKNOWN)
            return;

        const extra = {rawState: ev.state, error: ev.error};
        if (ev.user)
            extra.user = ev.user;
        if (ev.lastUrl)
            extra.lastUrl = ev.lastUrl;

        const cur = this.state.phase;

        // Fill the gateway rows straight from the log. A Connected reply seen
        // while we were waiting means the tunnel just came up, so uptime is ~0.
        // The CLI details (IP, protocol) replace this a moment later.
        if (phase === Phase.CONNECTED && ev.gateway && !this.state.details) {
            const justConnected = cur === Phase.CONNECTING;
            extra.details = {
                gateway: ev.gateway.host,
                description: ev.gateway.name,
                extra: [],
                ...(justConnected ? {uptime: 0} : {}),
            };
            if (justConnected)
                extra.detailsAt = now();
        }

        // The connect command is still running: a Disconnected reply is just a
        // stop on the way (e.g. a gateway that rejected the first login).
        if (this._busy === 'connect' && phase === Phase.DISCONNECTED) {
            Object.assign(this.state, {error: ev.error});
            this._onChange(this.state);
            return;
        }
        if (cur === Phase.DISCONNECTING) {
            if (phase === Phase.DISCONNECTED)
                this._apply(phase, extra);
            return;
        }
        if (phase === Phase.DISCONNECTED && cur === Phase.CONNECTING) {
            this._debounceDisconnected(extra);
            return;
        }

        this._cancelDebounce();
        this._apply(phase, extra);
    }

    // Replies flip Disconnected -> Retrieving within milliseconds while a
    // connect is in progress. Only believe Disconnected if it sticks.
    _debounceDisconnected(extra) {
        this._cancelDebounce();
        const id = this._addTimer(DISCONNECT_DEBOUNCE_SECONDS, () => {
            this._sources.delete(id);
            this._debounceId = 0;
            if (this.state.phase === Phase.CONNECTING)
                this._apply(Phase.DISCONNECTED, extra);
            return GLib.SOURCE_REMOVE;
        });
        this._debounceId = id;
    }

    _cancelDebounce() {
        if (!this._debounceId)
            return;
        GLib.source_remove(this._debounceId);
        this._sources.delete(this._debounceId);
        this._debounceId = 0;
    }

    _loadDetails() {
        if (this._detailsPromise)
            return this._detailsPromise;

        this._detailsPromise = (async () => {
            try {
                if (!this._checkLive())
                    return;
                const res = await this._cli.run(['show', '--details'], {timeout: QUERY_TIMEOUT});
                if (this._destroyed || this.state.phase !== Phase.CONNECTED)
                    return;
                const details = parseDetailsText(res.output);
                if (details) {
                    this.state.details = details;
                    this.state.detailsAt = now();
                    this._onChange(this.state);
                }
            } finally {
                this._detailsPromise = null;
            }
        })();
        return this._detailsPromise;
    }

    // Local-only check, no CLI. Returns false and flips to UNAVAILABLE when the
    // daemon or agent is gone.
    _checkLive() {
        let reason = null;
        if (!this._cli.resolve()) {
            reason = 'no-cli';
        } else {
            const live = checkLiveness();
            if (!live.daemon)
                reason = 'no-daemon';
            else if (!live.agent)
                reason = 'no-agent';
        }

        if (reason) {
            if (this.state.phase !== Phase.UNAVAILABLE || this.state.reason !== reason) {
                this._cancelDebounce();
                this._apply(Phase.UNAVAILABLE, {reason, rawState: '', error: ''});
            }
            return false;
        }

        if (this.state.phase === Phase.UNAVAILABLE) {
            this._apply(Phase.UNKNOWN);
            this.refresh({force: true});
        }
        return true;
    }

    _tick() {
        if (this._destroyed || !this._checkLive())
            return;

        const poll = this._settings.get_int('poll-seconds');
        if (this.state.phase === Phase.CONNECTED && poll > 0 && now() - this._lastRefresh >= poll)
            this.refresh();
    }

    explainUnavailable() {
        this._notifyUnavailable();
    }

    _notifyUnavailable() {
        switch (this.state.reason) {
        case 'no-cli':
            this._onNotify(_('The globalprotect command was not found.'));
            break;
        case 'no-daemon':
            this._onNotify(_('The GlobalProtect service is not running.'));
            break;
        default:
            this._onNotify(_('The GlobalProtect agent is not running yet.'));
        }
    }

    _armPendingNotice() {
        this._clearPendingNotice();
        const id = this._addTimer(PENDING_NOTICE_SECONDS, () => {
            this._sources.delete(id);
            this._pendingNoticeId = 0;
            if (this.state.phase === Phase.CONNECTING)
                this._onNotify(_('Still waiting for sign-in. Click the tile to cancel.'));
            return GLib.SOURCE_REMOVE;
        });
        this._pendingNoticeId = id;
    }

    _clearPendingNotice() {
        if (!this._pendingNoticeId)
            return;
        GLib.source_remove(this._pendingNoticeId);
        this._sources.delete(this._pendingNoticeId);
        this._pendingNoticeId = 0;
    }

    _addTimer(seconds, fn) {
        const id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, fn);
        this._sources.add(id);
        return id;
    }

    _wait(seconds) {
        return new Promise(resolve => {
            const id = this._addTimer(seconds, () => {
                this._sources.delete(id);
                resolve();
                return GLib.SOURCE_REMOVE;
            });
        });
    }
}
