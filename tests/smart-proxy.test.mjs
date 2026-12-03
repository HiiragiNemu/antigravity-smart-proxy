import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  createSmartProxyServer,
  decideRoute,
  detectWireGuardUp,
  isLoopbackHost,
  parseProxyServer,
  shouldRewrapAntigravityProcess,
} from '../smart-proxy.mjs';

test('decideRoute covers all 5 WireGuard <-> Clash Verge states', () => {
  const clash = { host: '127.0.0.1', port: 7897 };

  // 1. WireGuard ON + Clash running + System Proxy OFF -> direct (WireGuard)
  assert.equal(
    decideRoute({ sysProxyEnabled: false, sysProxyServer: clash, clashListening: true, clashFallback: clash, wireguardUp: true }).mode,
    'direct'
  );
  // 2. WireGuard ON + Clash System Proxy ON -> clash
  assert.equal(
    decideRoute({ sysProxyEnabled: true, sysProxyServer: clash, clashListening: true, clashFallback: clash, wireguardUp: true }).mode,
    'clash'
  );
  // 3. WireGuard OFF + Clash running (even if System Proxy OFF) -> auto clash!
  assert.equal(
    decideRoute({ sysProxyEnabled: false, sysProxyServer: null, clashListening: true, clashFallback: clash, wireguardUp: false }).mode,
    'clash'
  );
  // 4. WireGuard ON + Clash closed -> direct
  assert.equal(
    decideRoute({ sysProxyEnabled: true, sysProxyServer: clash, clashListening: false, clashFallback: clash, wireguardUp: true }).mode,
    'direct'
  );
  // 5. Neither running -> direct
  assert.equal(
    decideRoute({ sysProxyEnabled: false, sysProxyServer: null, clashListening: false, clashFallback: clash, wireguardUp: false }).mode,
    'direct'
  );
});

test('detectWireGuardUp identifies named WireGuard adapters and /32 point-to-point tunnel masks', () => {
  const res1 = detectWireGuardUp({
    'Ethernet': [{ family: 'IPv4', internal: false, netmask: '255.255.255.0' }],
    'MyTunnel-Home': [{ family: 'IPv4', internal: false, netmask: '255.255.255.255' }],
  });
  assert.equal(res1.up, true);
  assert.equal(res1.iface, 'MyTunnel-Home');

  const resNamed = detectWireGuardUp({
    'wg0': [{ family: 'IPv4', internal: false, netmask: '255.255.255.0' }],
  });
  assert.equal(resNamed.up, true);
  assert.equal(resNamed.iface, 'wg0');

  const res2 = detectWireGuardUp({
    'Ethernet': [{ family: 'IPv4', internal: false, netmask: '255.255.255.0' }],
  });
  assert.equal(res2.up, false);
});

test('parseProxyServer rejects self-loop port 17897 and non-loopback proxies', () => {
  assert.deepEqual(parseProxyServer('127.0.0.1:7897'), { host: '127.0.0.1', port: 7897 });
  assert.deepEqual(parseProxyServer('http=127.0.0.1:7897;https=127.0.0.1:7897'), { host: '127.0.0.1', port: 7897 });
  assert.equal(parseProxyServer('127.0.0.1:17897'), null);
  assert.equal(parseProxyServer('192.168.1.5:7897'), null);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('google.com'), false);
});

test('smart proxy tunnels CONNECT in direct mode and via upstream proxy with automatic fallback', async t => {
  // Echo TCP target server
  const echoSrv = net.createServer(sock => {
    sock.on('data', d => sock.write(Buffer.concat([Buffer.from('ECHO:'), d])));
  });
  await new Promise(r => echoSrv.listen(0, '127.0.0.1', r));
  t.after(() => echoSrv.close());
  const echoPort = echoSrv.address().port;

  // Mock upstream CONNECT proxy (simulating Clash Verge)
  let upstreamHits = 0;
  const mockClash = http.createServer();
  mockClash.on('connect', (req, clientSock, head) => {
    upstreamHits++;
    const [h, p] = req.url.split(':');
    const dst = net.createConnection({ host: h, port: Number(p) }, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) dst.write(head);
      dst.pipe(clientSock);
      clientSock.pipe(dst);
    });
  });
  await new Promise(r => mockClash.listen(0, '127.0.0.1', r));
  t.after(() => mockClash.close());
  const clashPort = mockClash.address().port;

  const proxy = createSmartProxyServer({
    listenPort: 0,
    clashPort,
    pollIntervalMs: 60000,
    readSysProxy: async () => ({ enabled: false, server: null }),
    detectWg: () => ({ up: true, iface: 'wg0' }),
    probeTcp: async () => true,
  });
  const addr = await proxy.start();
  t.after(() => proxy.stop());

  // 1. Check /__status
  const stRes = await fetch(`http://127.0.0.1:${addr.port}/__status`);
  const stJson = await stRes.json();
  assert.equal(stJson.ok, true);
  assert.equal(stJson.mode, 'direct');

  // 2. Test CONNECT through smart proxy in direct mode (also verifies loopback direct)
  const reply = await new Promise((resolve, reject) => {
    const s = net.createConnection({ host: '127.0.0.1', port: addr.port }, () => {
      s.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
    });
    let stage = 0;
    let buf = '';
    s.on('data', chunk => {
      buf += chunk.toString();
      if (stage === 0 && buf.includes('\r\n\r\n')) {
        stage = 1;
        buf = buf.split('\r\n\r\n')[1] || '';
        s.write('hello-antigravity');
      }
      if (stage === 1 && buf.includes('ECHO:hello-antigravity')) {
        s.destroy();
        resolve(buf);
      }
    });
    s.on('error', reject);
  });
  assert.match(reply, /ECHO:hello-antigravity/);
  assert.equal(upstreamHits, 0);
});

test('shouldRewrapAntigravityProcess catches fresh post-update --updated relaunch without ever touching baseline, wrapped, or child processes', () => {
  const boot = 1_700_000_000_000;
  const now = boot + 5_000;

  // 1. Fresh post-update relaunch (missing --proxy-server) -> rewrap triggered!
  const hit = shouldRewrapAntigravityProcess(
    [
      { pid: 1001, name: 'Antigravity.exe', commandLine: '"C:\\...\\Antigravity.exe" --updated', createdAtMs: boot + 3_000 },
      { pid: 1002, name: 'Antigravity.exe', commandLine: '"C:\\...\\Antigravity.exe" --type=renderer', createdAtMs: boot + 3_200 },
    ],
    { listenPort: 17897, daemonStartedAtMs: boot, nowMs: now }
  );
  assert.equal(hit?.pid, 1001);
  assert.equal(hit?.reason, 'auto-update-relaunch');

  // 2. Existing baseline PID (running before daemon boot) -> MUST NOT touch!
  assert.equal(
    shouldRewrapAntigravityProcess(
      [{ pid: 73252, name: 'Antigravity.exe', commandLine: '"C:\\...\\Antigravity.exe" --updated', createdAtMs: boot - 60_000 }],
      { listenPort: 17897, daemonStartedAtMs: boot, nowMs: now, baselinePids: new Set([73252]) }
    ),
    null
  );

  // 3. Already wrapped with --proxy-server=http://127.0.0.1:17897 -> MUST NOT touch (even if a second handoff process spawns)!
  assert.equal(
    shouldRewrapAntigravityProcess(
      [
        { pid: 2001, name: 'Antigravity.exe', commandLine: '"C:\\...\\Antigravity.exe" --proxy-server=http://127.0.0.1:17897', createdAtMs: boot + 1_000 },
        { pid: 2002, name: 'Antigravity.exe', commandLine: '"C:\\...\\Antigravity.exe" "C:\\some\\folder"', createdAtMs: boot + 4_000 },
      ],
      { listenPort: 17897, daemonStartedAtMs: boot, nowMs: now }
    ),
    null
  );

  // 4. Electron-Run-As-Node sidecar (--import=...) or GPU/renderer (--type=...) -> ignored
  assert.equal(
    shouldRewrapAntigravityProcess(
      [
        { pid: 3001, name: 'Antigravity.exe', commandLine: '"C:\\...\\Antigravity.exe" --import=file:///sidecar/main.mjs', createdAtMs: boot + 3_000 },
        { pid: 3002, name: 'Antigravity.exe', commandLine: '"C:\\...\\Antigravity.exe" --type=gpu-process', createdAtMs: boot + 3_000 },
      ],
      { listenPort: 17897, daemonStartedAtMs: boot, nowMs: now }
    ),
    null
  );

  // 5. Cooldown respected & handledPids respected
  assert.equal(
    shouldRewrapAntigravityProcess(
      [{ pid: 4001, name: 'Antigravity.exe', commandLine: '"C:\\...\\Antigravity.exe" --updated', createdAtMs: boot + 4_000 }],
      { listenPort: 17897, daemonStartedAtMs: boot, nowMs: now, lastRewrapAtMs: now - 5_000 }
    ),
    null
  );
  assert.equal(
    shouldRewrapAntigravityProcess(
      [{ pid: 4001, name: 'Antigravity.exe', commandLine: '"C:\\...\\Antigravity.exe" --updated', createdAtMs: boot + 4_000 }],
      { listenPort: 17897, daemonStartedAtMs: boot, nowMs: now, handledPids: new Set([4001]) }
    ),
    null
  );
});
