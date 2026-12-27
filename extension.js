import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Client} from './lib/client.js';
import {GpaIndicator} from './lib/quickSettings.js';

export default class GlobalProtectQuickSettings extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._client = new Client(
            this._settings,
            state => this._indicator?.sync(state),
            message => Main.notify(_('GlobalProtect'), message));

        this._indicator = new GpaIndicator(this._client, () => this.openPreferences());
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
        this._indicator.sync(this._client.state);

        this._client.enable();
    }

    disable() {
        this._client?.destroy();
        this._client = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
    }
}
