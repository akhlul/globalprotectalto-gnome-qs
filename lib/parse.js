export const Phase = Object.freeze({
    UNAVAILABLE: 'unavailable',
    UNKNOWN: 'unknown',
    DISCONNECTED: 'disconnected',
    INTERNAL: 'internal',
    CONNECTING: 'connecting',
    CONNECTED: 'connected',
    DISCONNECTING: 'disconnecting',
});

export function splitLines(text) {
    return String(text ?? '')
        .split(/[\r\n]+/)
        .map(l => l.trim())
        .filter(l => l.length > 0);
}

// The CLI pads its output with long runs of spaces and carriage returns, so
// never rely on position: trim and match on the prefix.
export function parseStatusText(text) {
    for (const line of splitLines(text)) {
        const m = line.match(/^GlobalProtect status:\s*(.*)$/i);
        if (m)
            return m[1].trim();
    }
    return null;
}

const DETAIL_KEYS = new Map([
    ['gateway name', 'gateway'],
    ['gateway description', 'description'],
    ['assigned ip address', 'ip'],
    ['gateway ip address', 'gatewayIp'],
    ['gateway location', 'location'],
    ['protocol', 'protocol'],
    ['uptime(sec)', 'uptime'],
]);

export function parseDetailsText(text) {
    const details = {extra: []};
    let found = false;

    for (const line of splitLines(text)) {
        const idx = line.indexOf(':');
        if (idx <= 0)
            continue;
        const key = line.slice(0, idx).trim();
        const value = line.slice(idx + 1).trim();
        const field = DETAIL_KEYS.get(key.toLowerCase());

        if (!field) {
            if (/^GlobalProtect status$/i.test(key))
                continue;
            if (value)
                details.extra.push([key, value]);
            continue;
        }

        found = true;
        if (field === 'uptime') {
            const n = Number.parseInt(value, 10);
            details.uptime = Number.isFinite(n) ? n : null;
        } else {
            details[field] = value;
        }
    }

    return found ? details : null;
}

export function phaseFromState(raw) {
    const s = String(raw ?? '').trim().toLowerCase().replace(/\.+$/, '');
    if (s === 'connected')
        return Phase.CONNECTED;
    if (s === 'disconnected')
        return Phase.DISCONNECTED;
    if (s === 'internal')
        return Phase.INTERNAL;
    if (s.startsWith('disconnecting'))
        return Phase.DISCONNECTING;
    if (/^(retrieving|discovering|connecting|authenticating|checking|waiting)/.test(s))
        return Phase.CONNECTING;
    return Phase.UNKNOWN;
}

function decodeXml(s) {
    return s
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

export function xmlTag(xml, name) {
    const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
    return m ? decodeXml(m[1]).trim() : null;
}

const RESPONSE_RE = /===> response sent to UI\/CLI = (<response>[\s\S]*?<\/response>)/g;

// Returns the newest status reply found in a chunk of PanGPA.log, or null.
export function parseLogChunk(text) {
    let last = null;
    for (const m of String(text ?? '').matchAll(RESPONSE_RE)) {
        const xml = m[1];
        if (xmlTag(xml, 'type') !== 'status')
            continue;
        const state = xmlTag(xml, 'state');
        if (state === null)
            continue;
        // On Connected the reply names the gateway: <name> is the description,
        // <ip> is the host name. That lets the UI show it with no CLI call.
        const list = xmlTag(xml, 'gateway-list');
        const gwHost = list ? xmlTag(list, 'ip') : null;
        const gwName = list ? xmlTag(list, 'name') : null;
        last = {
            state,
            error: xmlTag(xml, 'error') ?? '',
            user: xmlTag(xml, 'user-name') ?? '',
            lastUrl: xmlTag(xml, 'last-url') ?? '',
            gateway: gwHost || gwName ? {host: gwHost ?? '', name: gwName ?? ''} : null,
        };
    }
    return last;
}

export function sanitizePortal(input) {
    let s = String(input ?? '').trim();
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    s = s.split(/[/?#]/)[0];
    s = s.replace(/^.*@/, '');
    s = s.toLowerCase();
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(s))
        return null;
    return s;
}

export function formatUptime(totalSeconds) {
    let s = Math.max(0, Math.floor(totalSeconds));
    const d = Math.floor(s / 86400);
    s -= d * 86400;
    const h = Math.floor(s / 3600);
    s -= h * 3600;
    const m = Math.floor(s / 60);
    s -= m * 60;
    const pad = n => String(n).padStart(2, '0');
    const hms = `${pad(h)}:${pad(m)}:${pad(s)}`;
    return d > 0 ? `${d}d ${hms}` : hms;
}

// Maps raw CLI output to a short message. Returns null when the output is empty.
export function friendlyError(text, _ = s => s) {
    if (/ConnectToGPA fail/i.test(text))
        return _('The GlobalProtect agent is not running.');
    if (/Cannot connect to local gpd/i.test(text))
        return _('The GlobalProtect service is not running.');
    if (/Cannot connect to GlobalProtect Portal/i.test(text))
        return _('Cannot reach the portal. Check the address and your network.');
    if (/already established/i.test(text))
        return _('GlobalProtect says a connection is already in progress.');
    const first = splitLines(text)[0];
    return first ?? null;
}
