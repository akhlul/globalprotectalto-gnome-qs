import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {parseLogChunk} from './parse.js';

const THROTTLE_MS = 200;
const MAX_READ_BYTES = 512 * 1024;
const decoder = new TextDecoder();

// Turns PanGPA.log into an event stream. Only bytes written after start() are
// looked at, so an old line can never override a newer CLI result. Reading a
// file cannot race the CLI, which is why this is the preferred state source.
export class LogWatcher {
    constructor(path, onStatus) {
        this._file = Gio.File.new_for_path(path);
        this._onStatus = onStatus;
        this._offset = 0;
        this._monitor = null;
        this._monitorId = 0;
        this._timer = 0;
    }

    start() {
        this._offset = this._size();
        try {
            this._monitor = this._file.monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._monitorId = this._monitor.connect('changed', () => this._schedule());
        } catch (e) {
            console.warn(`globalprotectalto-gnome-qs: cannot watch log: ${e.message}`);
        }
    }

    stop() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        if (this._monitor) {
            this._monitor.disconnect(this._monitorId);
            this._monitor.cancel();
            this._monitor = null;
        }
    }

    _size() {
        try {
            return this._file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size();
        } catch (_e) {
            return 0;
        }
    }

    _schedule() {
        if (this._timer)
            return;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, THROTTLE_MS, () => {
            this._timer = 0;
            this._read();
            return GLib.SOURCE_REMOVE;
        });
    }

    _read() {
        const size = this._size();
        if (size < this._offset)
            this._offset = 0;
        if (size === this._offset)
            return;

        const start = Math.max(this._offset, size - MAX_READ_BYTES);
        let bytes;
        try {
            const stream = this._file.read(null);
            stream.seek(start, GLib.SeekType.SET, null);
            bytes = stream.read_bytes(size - start, null).toArray();
            stream.close(null);
        } catch (_e) {
            return;
        }

        // Stop at the last complete line so a half-written reply is picked up
        // whole on the next read.
        const lastNewline = bytes.lastIndexOf(0x0a);
        if (lastNewline < 0)
            return;
        this._offset = start + lastNewline + 1;

        const event = parseLogChunk(decoder.decode(bytes.subarray(0, lastNewline + 1)));
        if (event)
            this._onStatus(event);
    }
}
