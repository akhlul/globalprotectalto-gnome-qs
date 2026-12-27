import {
    Phase, parseStatusText, parseDetailsText, phaseFromState, parseLogChunk,
    sanitizePortal, formatUptime, friendlyError,
} from '../lib/parse.js';

let failed = 0;
function eq(name, actual, expected) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) {
        print(`ok   ${name}`);
    } else {
        failed++;
        print(`FAIL ${name}\n     got      ${a}\n     expected ${e}`);
    }
}

const pad = ' '.repeat(71);

eq('status: padded with CR',
    parseStatusText(`\r${pad}\r${pad}GlobalProtect status: Retrieving configuration...\n`),
    'Retrieving configuration...');
eq('status: connected', parseStatusText(`${pad}GlobalProtect status: Connected\n${pad}No error.\n`), 'Connected');
eq('status: unrelated text', parseStatusText('Cannot connect to local gpd service.'), null);

const detailsOut = `\r${pad}\r${pad}Gateway Name: vpn-gw02.bps.go.id
Gateway Description: BPS-VPN-GW-61
Assigned IP Address: 10.211.0.21
Gateway IP Address: 203.123.61.243
Gateway Location: 
Protocol: IPSec
Uptime(sec): 315
Assigned IPv6 Address: fd00::1
`;
eq('details: full', parseDetailsText(detailsOut), {
    extra: [['Assigned IPv6 Address', 'fd00::1']],
    gateway: 'vpn-gw02.bps.go.id',
    description: 'BPS-VPN-GW-61',
    ip: '10.211.0.21',
    gatewayIp: '203.123.61.243',
    location: '',
    protocol: 'IPSec',
    uptime: 315,
});
eq('details: empty when disconnected', parseDetailsText(`${pad}\n`), null);
eq('details: ignores error text', parseDetailsText('Cannot connect to local gpd service.'), null);

eq('phase connected', phaseFromState('Connected'), Phase.CONNECTED);
eq('phase disconnected', phaseFromState('Disconnected'), Phase.DISCONNECTED);
eq('phase retrieving', phaseFromState('Retrieving configuration...'), Phase.CONNECTING);
eq('phase discovering', phaseFromState('Discovering network...'), Phase.CONNECTING);
eq('phase connecting', phaseFromState('Connecting...'), Phase.CONNECTING);
eq('phase internal', phaseFromState('Internal'), Phase.INTERNAL);
eq('phase garbage', phaseFromState('???'), Phase.UNKNOWN);

const log = [
    'P1 12/21/2026 01:16:01:237 Debug(2751): ===> response sent to UI/CLI = <response><type>status</type><state>Connecting...</state><error>old</error></response>',
    'P1 12/21/2026 01:16:15:336 Debug(2751): ===> response sent to UI/CLI = <response><type>details</type><ipv4>10.0.0.1</ipv4></response>',
    'P1 12/21/2026 01:16:16:000 Debug(2751): ===> response sent to UI/CLI = <response><type>status</type><state>Connected</state><error></error><user-name>karom</user-name><last-url>vpn.bps.go.id</last-url></response>',
    'P1 12/21/2026 01:16:17:000 Debug(1): unrelated line',
].join('\n');
eq('log: picks newest status', parseLogChunk(log),
    {state: 'Connected', error: '', user: 'karom', lastUrl: 'vpn.bps.go.id', gateway: null});
eq('log: gateway from connected reply', parseLogChunk(
    '===> response sent to UI/CLI = <response><type>status</type><state>Connected</state><error></error><user-name>karom</user-name><gateway-list><gateway><name>BPS-VPN-GW-60</name><ip>vpn-gw01.bps.go.id</ip><internal>no</internal><tunnel>yes</tunnel></gateway></gateway-list><last-url>vpn.bps.go.id</last-url></response>\n').gateway,
    {host: 'vpn-gw01.bps.go.id', name: 'BPS-VPN-GW-60'});
eq('log: empty gateway list', parseLogChunk(
    '===> response sent to UI/CLI = <response><type>status</type><state>Disconnected</state><gateway-list></gateway-list></response>\n').gateway,
    null);
eq('log: details-only chunk', parseLogChunk(log.split('\n')[1]), null);
eq('log: truncated response', parseLogChunk('===> response sent to UI/CLI = <response><type>status</type><sta'), null);
eq('log: xml entities', parseLogChunk('===> response sent to UI/CLI = <response><type>status</type><state>Disconnected</state><error>a &amp; b</error></response>').error, 'a & b');

eq('portal: bare', sanitizePortal('vpn.bps.go.id'), 'vpn.bps.go.id');
eq('portal: url', sanitizePortal('https://vpn.bps.go.id'), 'vpn.bps.go.id');
eq('portal: url with path', sanitizePortal('https://VPN.bps.go.id/global-protect/prelogin.esp?x=1#y'), 'vpn.bps.go.id');
eq('portal: userinfo', sanitizePortal('https://user:pw@vpn.bps.go.id/'), 'vpn.bps.go.id');
eq('portal: port', sanitizePortal('vpn.bps.go.id:8443'), 'vpn.bps.go.id:8443');
eq('portal: whitespace', sanitizePortal('  vpn.bps.go.id \n'), 'vpn.bps.go.id');
eq('portal: empty', sanitizePortal(''), null);
eq('portal: injection', sanitizePortal('vpn.example.com; rm -rf ~'), null);
eq('portal: leading dash', sanitizePortal('--help'), null);

eq('uptime short', formatUptime(315), '00:05:15');
eq('uptime days', formatUptime(90061), '1d 01:01:01');

eq('error: agent', friendlyError('Error(  70): ConnectToGPA fail with error 2.'), 'The GlobalProtect agent is not running.');
eq('error: gpd', friendlyError('Cannot connect to local gpd service. '), 'The GlobalProtect service is not running.');
eq('error: passthrough', friendlyError('\n  Something odd\nmore'), 'Something odd');
eq('error: empty', friendlyError('  \n'), null);

if (failed > 0) {
    print(`\n${failed} test(s) failed`);
    imports.system.exit(1);
}
print('\nall tests passed');
