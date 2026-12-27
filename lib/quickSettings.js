import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Phase, formatUptime} from './parse.js';

const ICON = 'network-vpn-symbolic';
const SAML_PAGE = GLib.build_filenamev([GLib.get_home_dir(), 'GP_HTML', 'saml.html']);

const now = () => GLib.get_monotonic_time() / 1e6;

const InfoRow = GObject.registerClass(
class InfoRow extends PopupMenu.PopupBaseMenuItem {
    _init(label) {
        super._init({reactive: false, can_focus: false});

        this._key = new St.Label({
            text: label,
            style_class: 'dim-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._value = new St.Label({
            text: '',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._key);
        this.add_child(this._value);
        this.visible = false;
    }

    setValue(text) {
        this._value.text = text ?? '';
        this.visible = !!text;
    }
});

const GpaToggle = GObject.registerClass(
class GpaToggle extends QuickMenuToggle {
    _init(client, openPreferences) {
        super._init({
            title: _('GlobalProtect'),
            iconName: ICON,
            toggleMode: false,
        });

        this._client = client;
        this._uptimeId = 0;

        this.menu.setHeader(ICON, _('GlobalProtect'));

        this._rows = {
            status: new InfoRow(_('Status')),
            user: new InfoRow(_('User')),
            portal: new InfoRow(_('Portal')),
            gateway: new InfoRow(_('Gateway')),
            description: new InfoRow(_('Description')),
            ip: new InfoRow(_('Assigned IP')),
            gatewayIp: new InfoRow(_('Gateway IP')),
            location: new InfoRow(_('Location')),
            protocol: new InfoRow(_('Protocol')),
            uptime: new InfoRow(_('Uptime')),
            error: new InfoRow(_('Message')),
        };
        const info = new PopupMenu.PopupMenuSection();
        for (const row of Object.values(this._rows))
            info.addMenuItem(row);
        this._extra = new PopupMenu.PopupMenuSection();
        info.addMenuItem(this._extra);
        this.menu.addMenuItem(info);

        this._hint = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this._hint.label.clutter_text.line_wrap = true;
        this._hint.visible = false;
        this.menu.addMenuItem(this._hint);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._reopen = this.menu.addAction(_('Reopen sign-in page'), () => this._reopenSignIn());
        this._refresh = this.menu.addAction(_('Refresh'), () => this._client.refresh({force: true}));
        this.menu.addAction(_('Preferences'), openPreferences);

        this.connect('clicked', () => this._onClicked());
        this.menu.connect('open-state-changed', (_menu, open) => this._onMenuToggled(open));
    }

    _onClicked() {
        switch (this._client.state.phase) {
        case Phase.CONNECTED:
        case Phase.CONNECTING:
            this._client.disconnect();
            break;
        case Phase.DISCONNECTING:
            break;
        case Phase.UNAVAILABLE:
            this._client.explainUnavailable();
            break;
        default:
            this._client.connect();
        }
    }

    _onMenuToggled(open) {
        this._stopUptimeTimer();
        if (!open)
            return;
        this._client.onMenuOpened();
        this._startUptimeTimer();
    }

    _reopenSignIn() {
        if (!GLib.file_test(SAML_PAGE, GLib.FileTest.EXISTS))
            return;
        try {
            Gio.AppInfo.launch_default_for_uri(`file://${SAML_PAGE}`, null);
        } catch (e) {
            console.warn(`globalprotectalto-gnome-qs: cannot open sign-in page: ${e.message}`);
        }
    }

    _startUptimeTimer() {
        this._uptimeId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this._syncUptime(this._client.state);
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopUptimeTimer() {
        if (!this._uptimeId)
            return;
        GLib.source_remove(this._uptimeId);
        this._uptimeId = 0;
    }

    _syncUptime(state) {
        const d = state.details;
        if (state.phase !== Phase.CONNECTED || d?.uptime == null) {
            this._rows.uptime.setValue('');
            return;
        }
        this._rows.uptime.setValue(formatUptime(d.uptime + (now() - state.detailsAt)));
    }

    sync(state) {
        const {phase, details: d} = state;
        const pending = phase === Phase.CONNECTING || phase === Phase.DISCONNECTING;

        this.checked = phase === Phase.CONNECTED || phase === Phase.CONNECTING;
        this.subtitle = this._subtitle(state);

        this._rows.status.setValue(this._statusText(state));
        this._rows.user.setValue(phase === Phase.CONNECTED ? state.user : '');
        this._rows.portal.setValue(phase === Phase.CONNECTED || phase === Phase.CONNECTING ? state.lastUrl : '');
        this._rows.gateway.setValue(d?.gateway);
        this._rows.description.setValue(d?.description);
        this._rows.ip.setValue(d?.ip);
        this._rows.gatewayIp.setValue(d?.gatewayIp);
        this._rows.location.setValue(d?.location);
        this._rows.protocol.setValue(d?.protocol);
        this._rows.error.setValue(phase === Phase.UNAVAILABLE ? '' : state.error);
        this._syncUptime(state);

        this._extra.removeAll();
        for (const [key, value] of d?.extra ?? []) {
            const row = new InfoRow(key);
            row.setValue(value);
            this._extra.addMenuItem(row);
        }

        const hint = phase === Phase.UNAVAILABLE ? this._hintText(state.reason) : '';
        this._hint.label.text = hint;
        this._hint.visible = !!hint;

        this._reopen.visible = phase === Phase.CONNECTING;
        this._refresh.visible = !pending && phase !== Phase.UNAVAILABLE;
    }

    _subtitle({phase, details, reason}) {
        switch (phase) {
        case Phase.CONNECTED:
            return details?.gateway ? `${_('Connected')} · ${details.gateway}` : _('Connected');
        case Phase.CONNECTING:
            return _('Waiting for sign-in…');
        case Phase.DISCONNECTING:
            return _('Disconnecting…');
        case Phase.DISCONNECTED:
            return _('Disconnected');
        case Phase.INTERNAL:
            return _('Internal network');
        case Phase.UNAVAILABLE:
            if (reason === 'no-daemon')
                return _('Service not running');
            if (reason === 'no-cli')
                return _('Not installed');
            return _('Agent starting…');
        default:
            return _('Status unknown');
        }
    }

    _statusText({phase, rawState}) {
        if (phase === Phase.CONNECTING && rawState)
            return rawState;
        switch (phase) {
        case Phase.CONNECTED:
            return _('Connected');
        case Phase.CONNECTING:
            return _('Connecting');
        case Phase.DISCONNECTING:
            return _('Disconnecting');
        case Phase.DISCONNECTED:
            return _('Disconnected');
        case Phase.INTERNAL:
            return _('Internal network');
        case Phase.UNAVAILABLE:
            return _('Unavailable');
        default:
            return rawState || _('Unknown');
        }
    }

    _hintText(reason) {
        switch (reason) {
        case 'no-daemon':
            return _('The GlobalProtect service (gpd) is not running. Start it, then try again.');
        case 'no-cli':
            return _('The globalprotect command was not found. Install GlobalProtect or set its path in preferences.');
        default:
            return _('The service starts the agent by itself. This can take a few minutes after a restart.');
        }
    }

    destroy() {
        this._stopUptimeTimer();
        super.destroy();
    }
});

export const GpaIndicator = GObject.registerClass(
class GpaIndicator extends SystemIndicator {
    _init(client, openPreferences) {
        super._init();

        this._icon = this._addIndicator();
        this._icon.iconName = ICON;
        this._icon.visible = false;

        this._toggle = new GpaToggle(client, openPreferences);
        this.quickSettingsItems.push(this._toggle);
    }

    sync(state) {
        this._toggle.sync(state);
        this._icon.visible = state.phase === Phase.CONNECTED || state.phase === Phase.CONNECTING;
    }

    destroy() {
        this.quickSettingsItems.forEach(item => item.destroy());
        this.quickSettingsItems = [];
        super.destroy();
    }
});
