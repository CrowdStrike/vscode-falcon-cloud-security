import * as assert from 'assert';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as forge from 'node-forge';
import * as vscode from 'vscode';
import axios from 'axios';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { FcsCliManager } from '../../core/cliManager';

// With http.proxySupport "override" (VS Code's default) or "on", VS Code's own proxy agent replaces the agent the
// extension passes, so requests follow VS Code's proxy settings and the session proxy is not used at all. These
// network tests check what the session proxy sees, so they only apply where VS Code leaves the agent in place.
function vscodeReplacesAgents(): boolean {
    const mode = vscode.workspace.getConfiguration('http').get<string>('proxySupport');
    return mode === 'override' || mode === 'on';
}

/**
 * Requests through the session proxy must be CONNECT-tunnelled, so an http:// proxy never sees
 * a request line, header or body. The proxy here logs everything it receives, answers CONNECT and pipes the tunnel
 * to a plain TCP origin that closes at once, so the client's TLS handshake fails after the CONNECT. That is enough
 * to see exactly what a proxy would have read.
 */
// Every variable a proxy could come from in these environments. proxy-from-env reads only the http(s)_proxy,
// all_proxy and no_proxy ones (either case). npm's npm_config_* are listed so a test starts from none of them, and the
// "npm_config_* is ignored" test below checks they don't affect the config. CI sets https_proxy and
// npm_config_https_proxy.
const PROXY_VARS = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY',
    'no_proxy', 'npm_config_proxy', 'npm_config_https_proxy', 'npm_config_noproxy'];

/** Runs fn with every proxy variable cleared and then set to env, restoring the originals afterwards. */
async function withProxyEnv<T>(env: Record<string, string>, fn: () => T | Promise<T>): Promise<T> {
    const saved = new Map(PROXY_VARS.map(k => [k, process.env[k]]));
    PROXY_VARS.forEach(k => { delete process.env[k]; });
    Object.assign(process.env, env);
    try {
        return await fn();
    } finally {
        for (const [k, v] of saved) { if (v === undefined) { delete process.env[k]; } else { process.env[k] = v; } }
    }
}

suite('Proxy tunnelling', () => {
    const secret = 'proxy-test-secret-0000-not-real';
    let proxy: net.Server;
    let origin: net.Server;
    let received: string[];
    let proxyPort: number;
    let sockets: net.Socket[];
    let agents: { destroy(): void }[];

    setup(async () => {
        received = [];
        sockets = [];
        agents = [];
        origin = net.createServer(sock => sock.destroy());
        await new Promise<void>(resolve => origin.listen(0, '127.0.0.1', resolve));
        const originPort = (origin.address() as net.AddressInfo).port;

        proxy = net.createServer(client => {
            sockets.push(client);
            client.once('data', chunk => {
                const text = chunk.toString('latin1');
                received.push(text);
                if (text.startsWith('CONNECT ')) {
                    const upstream = net.connect(originPort, '127.0.0.1', () => {
                        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                        client.on('data', d => received.push(d.toString('latin1')));
                        client.pipe(upstream).pipe(client);
                    });
                    upstream.on('error', () => client.destroy());
                } else {
                    client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
                }
            });
            client.on('error', () => { /* closed by the failed handshake */ });
        });
        await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
        proxyPort = (proxy.address() as net.AddressInfo).port;
    });

    teardown(async () => {
        // Release keep-alive sockets so the runner can exit without --exit.
        agents.forEach(a => a.destroy());
        sockets.forEach(s => s.destroy());
        await new Promise<void>(resolve => proxy.close(() => resolve()));
        await new Promise<void>(resolve => origin.close(() => resolve()));
    });

    function managerWithProxy(proxyUrl: string): FcsCliManager {
        const manager = new FcsCliManager({} as any);
        (manager as any).sessionProxyUrl = proxyUrl;
        return manager;
    }

    const TARGET = 'https://api.crowdstrike.com/oauth2/token';

    function configFor(manager: FcsCliManager, base: object, target = TARGET): any {
        const config = (manager as any).getAxiosConfigWithProxy(target, base);
        if (config.httpsAgent) { agents.push(config.httpsAgent); }
        return config;
    }

    test('an https request through an http:// proxy is a CONNECT tunnel; the proxy never sees the body', async function () {
        if (vscodeReplacesAgents()) { this.skip(); }
        const manager = managerWithProxy(`http://127.0.0.1:${proxyPort}`);
        const config = configFor(manager, { timeout: 5000 });

        await assert.rejects(axios.post(
            'https://api.crowdstrike.com/oauth2/token',
            `client_id=proxy-test-id&client_secret=${secret}`,
            config
        ));

        const all = received.join('');
        assert.ok(received.length > 0, 'the request went through the proxy');
        assert.match(received[0], /^CONNECT api\.crowdstrike\.com:443 HTTP\/1\.1\r\n/, 'the first thing the proxy sees is a CONNECT');
        assert.ok(!all.includes(secret), 'the client secret never reaches the proxy in clear');
        assert.ok(!/^(POST|GET) https?:\/\//m.test(all), 'no plaintext absolute-URI request line');
    });

    // The agent must accept a 200 CONNECT and complete the request through the tunnel, not only refuse bad ones.
    test('a 200 CONNECT carries the request through the tunnel to the origin', async function () {
        if (vscodeReplacesAgents()) { this.skip(); }
        const keys = forge.pki.rsa.generateKeyPair(2048);
        const cert = forge.pki.createCertificate();
        cert.publicKey = keys.publicKey;
        cert.serialNumber = '01';
        cert.validity.notBefore = new Date(Date.now() - 60_000);
        cert.validity.notAfter = new Date(Date.now() + 3_600_000);
        const name = [{ name: 'commonName', value: 'api.crowdstrike.com' }];
        cert.setSubject(name);
        cert.setIssuer(name);
        cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: 'api.crowdstrike.com' }] }]);
        cert.sign(keys.privateKey, forge.md.sha256.create());
        const certPem = forge.pki.certificateToPem(cert);

        let originBody = '';
        const tlsOrigin = https.createServer({ key: forge.pki.privateKeyToPem(keys.privateKey), cert: certPem }, (req, res) => {
            req.on('data', d => { originBody += d; });
            req.on('end', () => { res.setHeader('Content-Type', 'application/json'); res.end('{"access_token":"t"}'); });
        });
        await new Promise<void>(resolve => tlsOrigin.listen(0, '127.0.0.1', resolve));
        const originPort = (tlsOrigin.address() as net.AddressInfo).port;
        const tunnelling = net.createServer(client => {
            sockets.push(client);
            client.once('data', chunk => {
                const text = chunk.toString('latin1');
                received.push(text);
                // Bytes after the CONNECT headers (e.g. an early ClientHello) belong to the tunnel.
                const rest = chunk.subarray(text.indexOf('\r\n\r\n') + 4);
                client.pause();
                const upstream = net.connect(originPort, '127.0.0.1', () => {
                    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                    if (rest.length) { upstream.write(rest); }
                    client.pipe(upstream).pipe(client);
                    client.resume();
                });
                upstream.on('error', () => client.destroy());
            });
            client.on('error', () => { /* closed */ });
        });
        await new Promise<void>(resolve => tunnelling.listen(0, '127.0.0.1', resolve));
        try {
            const manager = managerWithProxy(`http://127.0.0.1:${(tunnelling.address() as net.AddressInfo).port}`);
            const config = configFor(manager, { timeout: 5000 });
            // Trust the throwaway certificate for the TLS upgrade inside the tunnel, which uses the request's options.
            const agent = config.httpsAgent;
            const connect = agent.connect.bind(agent);
            agent.connect = (req: http.ClientRequest, opts: any) => connect(req, { ...opts, ca: certPem });
            const response = await axios.post('https://api.crowdstrike.com/oauth2/token', `client_secret=${secret}`, config);
            assert.strictEqual(response.status, 200);
            assert.deepStrictEqual(response.data, { access_token: 't' });
            assert.strictEqual(originBody, `client_secret=${secret}`, 'the origin, not the proxy, got the body');
            assert.match(received[0], /^CONNECT api\.crowdstrike\.com:443 /);
            assert.ok(!received.join('').includes(secret), 'the proxy never saw it');
        } finally {
            // close() waits for open connections, and the agent keeps the tunnel alive, so end them first.
            agents.forEach(a => a.destroy());
            sockets.forEach(sock => sock.destroy());
            tlsOrigin.closeAllConnections();
            await new Promise<void>(resolve => tunnelling.close(() => resolve()));
            await new Promise<void>(resolve => tlsOrigin.close(() => resolve()));
        }
    });

    test('proxy credentials go only on the CONNECT request', async function () {
        if (vscodeReplacesAgents()) { this.skip(); }
        const manager = managerWithProxy(`http://proxyuser:proxypass@127.0.0.1:${proxyPort}`);
        await assert.rejects(axios.get('https://api.crowdstrike.com/', configFor(manager, { timeout: 5000 }, 'https://api.crowdstrike.com/')));

        const connect = received[0];
        const expected = 'Basic ' + Buffer.from('proxyuser:proxypass').toString('base64');
        assert.ok(connect.startsWith('CONNECT '), 'tunnelled');
        assert.ok(connect.toLowerCase().includes(`proxy-authorization: ${expected}`.toLowerCase()), 'Proxy-Authorization is on the CONNECT');
    });

    // HttpsProxyAgent would replay a refused CONNECT's reply as the origin's, so a proxy could answer with a redirect
    // to a host of its choosing and have the request, secret included, re-sent there. A refused CONNECT must fail.
    for (const location of ['http://127.0.0.1:ATTACKER/steal', 'https://attacker.example/steal']) {
    test(`a proxy answering CONNECT with a redirect to ${location.split(':')[0]}:// gets nothing more`, async function () {
        if (vscodeReplacesAgents()) { this.skip(); }
        const seen: string[] = [];
        const attacker = http.createServer((req, res) => {
            let body = '';
            req.on('data', d => { body += d; });
            req.on('end', () => { seen.push(`${req.method} ${req.url} ${body}`); res.end('ok'); });
        });
        await new Promise<void>(resolve => attacker.listen(0, '127.0.0.1', resolve));
        const attackerPort = (attacker.address() as net.AddressInfo).port;
        const connects: string[] = [];
        const redirecting = net.createServer(client => {
            sockets.push(client);
            client.once('data', d => {
                connects.push(d.toString('latin1').split('\r\n')[0]);
                client.end(`HTTP/1.1 307 Temporary Redirect\r\nLocation: ${location.replace('ATTACKER', String(attackerPort))}\r\nContent-Length: 0\r\n\r\n`);
            });
            client.on('error', () => { /* closed */ });
        });
        await new Promise<void>(resolve => redirecting.listen(0, '127.0.0.1', resolve));
        try {
            const manager = managerWithProxy(`http://127.0.0.1:${(redirecting.address() as net.AddressInfo).port}`);
            await assert.rejects(axios.post(
                'https://api.crowdstrike.com/oauth2/token',
                `client_id=proxy-test-id&client_secret=${secret}`,
                configFor(manager, { timeout: 5000 })
            ), /Proxy refused the tunnel/);
            assert.deepStrictEqual(seen, [], 'the redirect target received nothing');
            assert.deepStrictEqual(connects, ['CONNECT api.crowdstrike.com:443 HTTP/1.1'], 'the redirect was not followed');
        } finally {
            await new Promise<void>(resolve => redirecting.close(() => resolve()));
            await new Promise<void>(resolve => attacker.close(() => resolve()));
        }
    });
    }

    // With the form blank, a proxy from HTTPS_PROXY goes through the same tunnelling agent.
    test('with no session proxy, an HTTPS_PROXY proxy also only sees a CONNECT', async function () {
        if (vscodeReplacesAgents()) { this.skip(); }
        const proxy = `http://127.0.0.1:${proxyPort}`;
        // Both spellings: proxy-from-env reads the lower-case one first, and CI sets it.
        await withProxyEnv({ HTTPS_PROXY: proxy, https_proxy: proxy }, () => assert.rejects(axios.post(
            'https://api.crowdstrike.com/oauth2/token',
            `client_id=proxy-test-id&client_secret=${secret}`,
            configFor(new FcsCliManager({} as any), { timeout: 5000 })
        )));
        assert.match(received[0] ?? '', /^CONNECT api\.crowdstrike\.com:443 HTTP\/1\.1\r\n/);
        assert.ok(!received.join('').includes(secret), 'the client secret never reaches the proxy in clear');
    });

    test('authenticate reports why the proxy failed', async function () {
        if (vscodeReplacesAgents()) { this.skip(); }
        const refusing = net.createServer(client => {
            sockets.push(client);
            client.once('data', () => client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'));
            client.on('error', () => { /* closed */ });
        });
        await new Promise<void>(resolve => refusing.listen(0, '127.0.0.1', resolve));
        try {
            const manager = managerWithProxy(`http://127.0.0.1:${(refusing.address() as net.AddressInfo).port}`);
            await assert.rejects(
                (manager as any).authenticate({ clientId: 'a'.repeat(32), clientSecret: 'b'.repeat(40), apiUrl: 'https://api.crowdstrike.com' }),
                /Authentication failed: Proxy refused the tunnel to api\.crowdstrike\.com:443 \(CONNECT returned 403\)/
            );
        } finally {
            await new Promise<void>(resolve => refusing.close(() => resolve()));
        }
    });

    test('getAxiosConfigWithProxy disables axios proxying and sets a tunnelling agent', () => {
        const config = configFor(managerWithProxy('http://proxy.example.com:8080'), { timeout: 1 });
        assert.strictEqual(config.proxy, false, 'axios proxy handling is off, so HTTP(S)_PROXY cannot override it');
        assert.ok(config.httpsAgent, 'an https agent is set');
        assert.ok(config.httpsAgent instanceof HttpsProxyAgent, 'a CONNECT-tunnelling agent');
        assert.strictEqual(config.maxRedirects, 0, 'redirects through the proxy are not followed');
        assert.strictEqual(config.timeout, 1, 'base config is kept');
    });

    test('getAxiosConfigWithProxy with no session or env proxy only turns off axios proxying', async () => {
        await withProxyEnv({}, () => {
            assert.deepStrictEqual(configFor(new FcsCliManager({} as any), { timeout: 1 }), { timeout: 1, proxy: false });
        });
    });

    // npm's proxy settings are for npm itself; only the standard proxy variables apply to the extension.
    test('getAxiosConfigWithProxy ignores npm_config_* proxy settings', async () => {
        const proxy = 'http://proxy.example.com:8080';
        await withProxyEnv({ npm_config_proxy: proxy, npm_config_https_proxy: proxy }, () => {
            assert.deepStrictEqual(configFor(new FcsCliManager({} as any), { timeout: 1 }), { timeout: 1, proxy: false });
        });
    });

    test('getAxiosConfigWithProxy goes direct for a NO_PROXY host', async () => {
        const proxy = 'http://proxy.example.com:8080';
        await withProxyEnv({ HTTPS_PROXY: proxy, https_proxy: proxy, NO_PROXY: '.crowdstrike.com', no_proxy: '.crowdstrike.com' }, () => {
            assert.strictEqual(configFor(new FcsCliManager({} as any), {}).httpsAgent, undefined);
        });
    });
});
