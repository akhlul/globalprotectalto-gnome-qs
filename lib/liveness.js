import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const SOCKET = '/var/run/pangps_uds.sock';
const decoder = new TextDecoder();

function currentUid() {
    try {
        return Gio.File.new_for_path('/proc/self')
            .query_info('unix::uid', Gio.FileQueryInfoFlags.NONE, null)
            .get_attribute_uint32('unix::uid');
    } catch (_e) {
        return null;
    }
}

function readComm(pid) {
    try {
        const [ok, bytes] = GLib.file_get_contents(`/proc/${pid}/comm`);
        return ok ? decoder.decode(bytes).trim() : null;
    } catch (_e) {
        return null;
    }
}

function ownedBy(pid, uid) {
    try {
        return Gio.File.new_for_path(`/proc/${pid}`)
            .query_info('unix::uid', Gio.FileQueryInfoFlags.NONE, null)
            .get_attribute_uint32('unix::uid') === uid;
    } catch (_e) {
        return false;
    }
}

// Cheap local check that never touches the CLI: is the daemon (PanGPS) up and
// is there an agent (PanGPA) for this user? The CLI hangs when the agent is
// missing, so this must pass before any CLI call.
export function checkLiveness() {
    const uid = currentUid();
    let daemon = false;
    let agent = false;

    try {
        const en = Gio.File.new_for_path('/proc')
            .enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = en.next_file(null)) !== null) {
            const name = info.get_name();
            if (!/^\d+$/.test(name))
                continue;
            const comm = readComm(name);
            if (comm === 'PanGPS')
                daemon = true;
            else if (comm === 'PanGPA' && (uid === null || ownedBy(name, uid)))
                agent = true;
            if (daemon && agent)
                break;
        }
        en.close(null);
    } catch (_e) {
        // /proc unreadable: report nothing alive rather than guessing.
    }

    return {
        daemon,
        agent,
        socket: GLib.file_test(SOCKET, GLib.FileTest.EXISTS),
    };
}
