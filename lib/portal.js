import GLib from 'gi://GLib';

import {sanitizePortal} from './parse.js';

const PANGPS_XML = '/opt/paloaltonetworks/globalprotect/pangps.xml';
const decoder = new TextDecoder();

export function readSavedPortal() {
    try {
        const [ok, bytes] = GLib.file_get_contents(PANGPS_XML);
        if (!ok)
            return null;
        const m = decoder.decode(bytes).match(/<Portal>([^<]+)<\/Portal>/);
        return m ? m[1] : null;
    } catch (_e) {
        return null;
    }
}

// Preference first, then the portal GlobalProtect last used.
export function resolvePortal(configured, lastUrl) {
    return sanitizePortal(configured)
        ?? sanitizePortal(readSavedPortal())
        ?? sanitizePortal(lastUrl);
}
