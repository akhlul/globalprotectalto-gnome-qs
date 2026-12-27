import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async', 'communicate_utf8_finish');

const FALLBACK_PATHS = [
    '/usr/bin/globalprotect',
    '/opt/paloaltonetworks/globalprotect/globalprotect',
];

export function findCli(configured) {
    const candidates = [];
    if (configured)
        candidates.push(configured);
    const inPath = GLib.find_program_in_path('globalprotect');
    if (inPath)
        candidates.push(inPath);
    candidates.push(...FALLBACK_PATHS);

    return candidates.find(p => GLib.file_test(p, GLib.FileTest.IS_EXECUTABLE)) ?? null;
}

// Runs the globalprotect CLI, one command at a time. The CLI registers every
// call as a session attempt, so overlapping calls can lock the user out of
// their own connect.
export class Cli {
    constructor(getConfiguredPath) {
        this._getConfiguredPath = getConfiguredPath;
        this._tail = Promise.resolve();
        this._current = null;
        this._destroyed = false;
    }

    resolve() {
        return findCli(this._getConfiguredPath());
    }

    // Resolves to {output, status, timedOut, aborted, missing}. Never rejects.
    run(args, {timeout = 15} = {}) {
        const job = () => this._exec(args, timeout);
        const result = this._tail.then(job, job);
        this._tail = result.then(() => {}, () => {});
        return result;
    }

    abortCurrent() {
        if (!this._current)
            return;
        this._current.aborted = true;
        this._current.proc.force_exit();
    }

    destroy() {
        this._destroyed = true;
        this.abortCurrent();
    }

    async _exec(args, timeout) {
        const empty = {output: '', status: -1, timedOut: false, aborted: false, missing: false};
        if (this._destroyed)
            return {...empty, aborted: true};

        const path = this.resolve();
        if (!path)
            return {...empty, missing: true};

        let proc;
        try {
            proc = Gio.Subprocess.new(
                [path, ...args],
                Gio.SubprocessFlags.STDIN_PIPE |
                Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_MERGE);
        } catch (e) {
            return {...empty, output: e.message, missing: true};
        }

        const job = {proc, aborted: false};
        this._current = job;
        let timedOut = false;
        let timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeout, () => {
            timer = 0;
            timedOut = true;
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });

        try {
            // The promisified form drops the leading boolean: [stdout, stderr].
            const [stdout] = await proc.communicate_utf8_async(null, null);
            return {
                output: stdout ?? '',
                status: proc.get_if_exited() ? proc.get_exit_status() : -1,
                timedOut,
                aborted: job.aborted,
                missing: false,
            };
        } catch (e) {
            return {...empty, output: e.message, timedOut, aborted: job.aborted};
        } finally {
            if (timer)
                GLib.source_remove(timer);
            this._current = null;
        }
    }
}
