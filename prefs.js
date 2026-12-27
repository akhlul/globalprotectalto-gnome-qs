import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {sanitizePortal} from './lib/parse.js';
import {readSavedPortal} from './lib/portal.js';

export default class GlobalProtectPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'network-vpn-symbolic',
        });
        window.add(page);

        // ---- Connection ------------------------------------------------

        const connection = new Adw.PreferencesGroup({
            title: _('Connection'),
            description: _('The extension only connects when you click the tile. A full URL is reduced to the host name automatically.'),
        });
        page.add(connection);

        // Show the portal that is actually in use, so the field is never blank
        // when GlobalProtect already knows it.
        const saved = settings.get_string('portal');
        const detected = sanitizePortal(readSavedPortal());
        const portal = new Adw.EntryRow({
            title: saved === '' && detected ? _('Portal address (detected)') : _('Portal address'),
            show_apply_button: true,
            text: saved !== '' ? saved : (detected ?? ''),
        });
        connection.add(portal);

        const cliPath = new Adw.EntryRow({title: _('globalprotect command (optional)')});
        settings.bind('cli-path', cliPath, 'text', Gio.SettingsBindFlags.DEFAULT);
        connection.add(cliPath);

        // ---- Terminal commands -----------------------------------------

        const commands = new Adw.PreferencesGroup({
            title: _('Run in a terminal'),
            description: _('The first connection is easiest from a terminal. These commands follow the portal above.'),
        });
        page.add(commands);

        const connectRow = this._commandRow(window, _('Connect'));
        const statusRow = this._commandRow(window, _('Status'));
        const detailsRow = this._commandRow(window, _('Details'));
        const disconnectRow = this._commandRow(window, _('Disconnect'));
        for (const row of [connectRow, statusRow, detailsRow, disconnectRow])
            commands.add(row);

        const refreshCommands = () => {
            const bin = this._cliCommand(settings);
            const host = sanitizePortal(portal.text) ?? '<portal>';
            connectRow.setCommand(`${bin} connect --portal ${host}`);
            statusRow.setCommand(`${bin} show --status`);
            detailsRow.setCommand(`${bin} show --details`);
            disconnectRow.setCommand(`${bin} disconnect`);
        };
        refreshCommands();

        portal.connect('changed', refreshCommands);
        settings.connect('changed::cli-path', refreshCommands);

        portal.connect('apply', () => {
            const raw = portal.text.trim();
            if (raw === '') {
                settings.set_string('portal', '');
                portal.remove_css_class('error');
                return;
            }
            const clean = sanitizePortal(raw);
            if (clean === null) {
                portal.add_css_class('error');
                return;
            }
            portal.remove_css_class('error');
            settings.set_string('portal', clean);
        });

        // ---- Refresh ---------------------------------------------------

        const refresh = new Adw.PreferencesGroup({
            title: _('Status refresh'),
            description: _('Polling the GlobalProtect command too often can make it reject your own connection attempts, so it is kept slow and only used while connected.'),
        });
        page.add(refresh);

        const poll = new Adw.SpinRow({
            title: _('Check while connected (seconds)'),
            subtitle: _('0 turns background checks off'),
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 3600,
                step_increment: 15,
                page_increment: 60,
            }),
        });
        settings.bind('poll-seconds', poll, 'value', Gio.SettingsBindFlags.DEFAULT);
        refresh.add(poll);
    }

    _cliCommand(settings) {
        const path = settings.get_string('cli-path').trim();
        return path === '' ? 'globalprotect' : GLib.shell_quote(path);
    }

    _commandRow(window, title) {
        // use_markup off: the command contains "<portal>" before one is known.
        const row = new Adw.ActionRow({
            title,
            use_markup: false,
            subtitle_selectable: true,
        });
        row.add_css_class('property');

        const copy = new Gtk.Button({
            icon_name: 'edit-copy-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: _('Copy'),
        });
        copy.add_css_class('flat');
        copy.connect('clicked', () => {
            Gdk.Display.get_default().get_clipboard().set(row.subtitle);
            window.add_toast(new Adw.Toast({title: _('Copied'), timeout: 2}));
        });
        row.add_suffix(copy);

        row.setCommand = text => {
            row.subtitle = text;
        };
        return row;
    }
}
