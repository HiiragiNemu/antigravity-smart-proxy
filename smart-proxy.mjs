/**
 * Antigravity Smart Proxy Daemon (127.0.0.1:17897)
 *
 * Zero-dependency local HTTP & HTTPS CONNECT proxy strictly bound to 127.0.0.1.
 * Dynamically routes Antigravity (Electron UI, built-in browser, and Go language_server.exe)
 * between Clash Verge and Direct/WireGuard WITHOUT TUN mode and WITHOUT restarting Antigravity:
 *
 *   1. Loopback destinations (127.0.0.1, localhost, ::1) -> ALWAYS direct.
 *   2. Clash Verge System Proxy ON (ProxyEnable=1) & Clash port alive -> Forward to Clash Verge.
 *   3. WireGuard tunnel OFF & Clash port (127.0.0.1:7897) alive -> Auto-forward to Clash Verge.
 *   4. WireGuard tunnel ON & Clash System Proxy OFF -> Direct (uses WireGuard).
 *   5. Clash port unreachable or fails mid-connect -> Seamless direct fallback.
 */

import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(__dirname, 'smart-proxy.log');
const DEFAULT_LISTEN_PORT = Number(process.env.AGY_SMART_PROXY_PORT || 17897);
const DEFAULT_CLASH_HOST = process.env.AGY_CLASH_HOST || '127.0.0.1';
const DEFAULT_CLASH_PORT = Number(process.env.AGY_CLASH_PORT || 7897);

function logLine(msg) {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1024 * 1024) {
      fs.rmSync(LOG_FILE + '.1', { force: true });
      fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    }
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

export function isLoopbackHost(host) {
  if (!host) return true;
  const h = String(host).replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.startsWith('127.');
}

export function parseHostPort(authority, defaultPort = 443) {
  const raw = String(authority || '').trim();
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    if (close === -1) return { host: raw, port: defaultPort };
    const host = raw.slice(1, close);
    const rest = raw.slice(close + 1);
    const port = rest.startsWith(':') ? Number(rest.slice(1)) || defaultPort : defaultPort;
    return { host, port };
  }
  const idx = raw.lastIndexOf(':');
  if (idx === -1) return { host: raw, port: defaultPort };
  const host = raw.slice(0, idx);
  const port = Number(raw.slice(idx + 1)) || defaultPort;
  return { host, port };
}

export function detectWireGuardUp(interfaces = os.networkInterfaces(), extraPattern = process.env.AGY_WG_IFACE_PATTERN || '') {
  let customRe = null;
  if (extraPattern) {
    try { customRe = new RegExp(extraPattern, 'i'); } catch {}
  }
  for (const [name, addrs] of Object.entries(interfaces || {})) {
    if (!Array.isArray(addrs) || addrs.length === 0) continue;
    const hasNonInternalV4 = addrs.some(a => a.family === 'IPv4' && !a.internal);
    if (!hasNonInternalV4) continue;
    // WireGuard on Windows either matches standard WireGuard names, optional AGY_WG_IFACE_PATTERN,
    // or uses a /32 (255.255.255.255) point-to-point subnet mask.
    if (/wireguard|\bwg[-_\d]/i.test(name) || (customRe && customRe.test(name))) {
      return { up: true, iface: name };
    }
    if (
      addrs.some(a => a.family === 'IPv4' && !a.internal && a.netmask === '255.255.255.255') &&
      !/loopback|bluetooth|vethernet/i.test(name)
    ) {
      return { up: true, iface: name };
    }
  }
  return { up: false, iface: null };
}

export function parseProxyServer(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let candidate = raw.trim();
  if (candidate.includes('=')) {
    const match = candidate.match(/(?:^|;)\s*(?:https|http)=([^;]+)/i);
    if (!match) return null;
    candidate = match[1].trim();
  }
  if (!/^https?:\/\//i.test(candidate)) candidate = `http://${candidate}`;
  try {
    const u = new URL(candidate);
    if (!isLoopbackHost(u.hostname)) return null;
    const port = Number(u.port) || 80;
    if (port === DEFAULT_LISTEN_PORT) return null; // Never loop back onto ourselves!
    return { host: u.hostname, port };
  } catch {
    return null;
  }
}

export function readWindowsSystemProxy() {
  return new Promise(resolve => {
    if (process.platform !== 'win32') {
      resolve({ enabled: false, server: null });
      return;
    }
    execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: 1500, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          resolve({ enabled: false, server: null });
          return;
        }
        const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(stdout);
        const srvMatch = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
        const server = srvMatch ? parseProxyServer(srvMatch[1]) : null;
        resolve({ enabled, server });
      }
    );
  });
}

export function checkTcpAlive(host, port, timeoutMs = 250) {
  return new Promise(resolve => {
    const s = net.createConnection({ host, port });
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      try { s.destroy(); } catch {}
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => finish(false));
    s.once('connect', () => finish(true));
    s.once('error', () => finish(false));
  });
}

/**
 * Pure routing decision function (easy to unit test).
 */
export function decideRoute({ sysProxyEnabled, sysProxyServer, clashListening, clashFallback, wireguardUp, forceMode = '' }) {
  if (forceMode === 'direct') {
    return { mode: 'direct', upstream: null, reason: 'forced-direct' };
  }
  if (forceMode === 'clash') {
    const target = sysProxyServer || clashFallback;
    return clashListening && target
      ? { mode: 'clash', upstream: target, reason: 'forced-clash' }
      : { mode: 'direct', upstream: null, reason: 'forced-clash-unavailable' };
  }
  if (sysProxyEnabled && sysProxyServer && clashListening) {
    return { mode: 'clash', upstream: sysProxyServer, reason: 'system-proxy-enabled' };
  }
  if (!wireguardUp && clashListening && clashFallback) {
    return { mode: 'clash', upstream: clashFallback, reason: 'wireguard-off-clash-alive' };
  }
  return {
    mode: 'direct',
    upstream: null,
    reason: wireguardUp ? 'wireguard-active-sysproxy-off' : 'no-upstream-proxy',
  };
}

/**
 * Establishes a CONNECT tunnel through an upstream HTTP proxy (e.g. Clash Verge 127.0.0.1:7897)
 * preserving any extra bytes arriving right after the 200 header boundary.
 */
function connectViaUpstreamProxy(upstream, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: upstream.host, port: upstream.port });
    let settled = false;
    let buf = Buffer.alloc(0);

    const fail = err => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      reject(err);
    };

    sock.setTimeout(15000, () => fail(new Error('Upstream proxy CONNECT timeout')));
    sock.once('error', fail);
    sock.once('close', () => fail(new Error('Upstream proxy closed before CONNECT response')));

    sock.once('connect', () => {
      const authority = targetHost.includes(':') ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: Keep-Alive\r\n\r\n`);
    });

    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (buf.length > 16384) fail(new Error('Upstream proxy response headers too large'));
        return;
      }
      sock.removeListener('data', onData);
      sock.setTimeout(0);
      const headerText = buf.subarray(0, headerEnd).toString('latin1');
      const statusLine = headerText.split('\r\n')[0] || '';
      if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
        fail(new Error(`Upstream proxy rejected CONNECT: ${statusLine}`));
        return;
      }
      const leftover = buf.subarray(headerEnd + 4);
      settled = true;
      resolve({ socket: sock, leftover });
    };
    sock.on('data', onData);
  });
}

function connectDirect(host, port) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      reject(err);
    };
    sock.setTimeout(15000, () => fail(new Error('Direct TCP connect timeout')));
    sock.once('error', fail);
    sock.once('connect', () => {
      settled = true;
      sock.setTimeout(0);
      resolve({ socket: sock, leftover: Buffer.alloc(0) });
    });
  });
}

/**
 * Pure decision helper: determines whether a freshly launched bare Antigravity.exe
 * (e.g. post-update `--updated` relaunch or unwrapped taskbar pin) should be cleanly
 * re-launched through Launch-Antigravity.vbs so it routes via 127.0.0.1:17897.
 */
export function shouldRewrapAntigravityProcess(
  processes,
  {
    listenPort = DEFAULT_LISTEN_PORT,
    daemonStartedAtMs = 0,
    nowMs = Date.now(),
    baselinePids = new Set(),
    handledPids = new Set(),
    lastRewrapAtMs = 0,
    cooldownMs = 30_000,
    maxProcessAgeMs = 30_000,
  } = {}
) {
  if (!Array.isArray(processes) || processes.length === 0) return null;
  if (lastRewrapAtMs && nowMs - lastRewrapAtMs < cooldownMs) return null;

  const proxyNeedle = `--proxy-server=http://127.0.0.1:${listenPort}`.toLowerCase();
  const rootMains = processes.filter(p => {
    if (!p || !/^antigravity\.exe$/i.test(String(p.name || ''))) return false;
    const cmd = String(p.commandLine || '');
    if (/(?:^|\s)--type=/i.test(cmd)) return false;
    if (/(?:^|\s)--import=/i.test(cmd)) return false;
    return true;
  });

  if (rootMains.length === 0) return null;

  // If ANY main Antigravity window is already proxy-wrapped, never touch single-instance handoffs
  if (rootMains.some(p => String(p.commandLine || '').toLowerCase().includes(proxyNeedle))) {
    return null;
  }

  for (const p of rootMains) {
    const pid = Number(p.pid);
    if (!pid || baselinePids.has(pid) || handledPids.has(pid)) continue;
    const createdAtMs = Number(p.createdAtMs || 0);
    if (!createdAtMs) continue;
    // Never touch Antigravity processes that existed before this daemon booted
    if (createdAtMs < daemonStartedAtMs - 2000) continue;
    // Only auto-rewrap right at startup (freshly spawned) so we never interrupt an active session
    if (nowMs - createdAtMs > maxProcessAgeMs) continue;

    const cmd = String(p.commandLine || '');
    const isUpdated = /(?:^|\s)--updated(?:\s|$)/i.test(cmd);
    return {
      pid,
      commandLine: cmd,
      reason: isUpdated ? 'auto-update-relaunch' : 'bare-launch-unwrapped',
    };
  }
  return null;
}

function getWatchedWrapperPaths() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const programFiles = process.env.ProgramFiles || '';
  const appData = process.env.APPDATA || '';
  const userProfile = process.env.USERPROFILE || '';
  const oneDrive = process.env.OneDrive || process.env.OneDriveConsumer || '';
  const paths = [];
  if (localAppData) paths.push(path.join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'));
  if (programFiles) paths.push(path.join(programFiles, 'Antigravity', 'Antigravity.exe'));
  if (appData) {
    paths.push(path.join(appData, 'Antigravity', 'lockfile'));
    paths.push(path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Antigravity.lnk'));
    paths.push(path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Antigravity', 'Antigravity.lnk'));
    paths.push(path.join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar', 'Antigravity.lnk'));
  }
  if (oneDrive) paths.push(path.join(oneDrive, 'Desktop', 'Antigravity.lnk'));
  if (userProfile) paths.push(path.join(userProfile, 'Desktop', 'Antigravity.lnk'));
  return [...new Set(paths)];
}

function snapshotMtimes(paths) {
  const map = new Map();
  for (const p of paths) {
    try {
      const st = fs.statSync(p);
      map.set(p, `${st.mtimeMs}:${st.size}`);
    } catch {
      map.set(p, 'missing');
    }
  }
  return map;
}

function listAntigravityMainProcessesWin32() {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return resolve([]);
    const psScript = [
      "$ErrorActionPreference='SilentlyContinue'",
      "$items = @(Get-CimInstance Win32_Process -Filter \"Name='Antigravity.exe'\" | ForEach-Object {",
      "  if ($_.CommandLine -and ($_.CommandLine -notmatch '(?:^|\\s)--type=') -and ($_.CommandLine -notmatch '(?:^|\\s)--import=')) {",
      "    [PSCustomObject]@{ pid=[int]$_.ProcessId; name=$_.Name; commandLine=$_.CommandLine; createdAtMs=[int64]([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }",
      "  }",
      "})",
      "ConvertTo-Json -InputObject $items -Compress",
    ].join('; ');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { timeout: 8000, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve([]);
        try {
          const parsed = JSON.parse(stdout.trim());
          resolve(Array.isArray(parsed) ? parsed : parsed ? [parsed] : []);
        } catch {
          resolve([]);
        }
      }
    );
  });
}

function runHealWrapperScript() {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return resolve('');
    const healPath = path.join(__dirname, 'Heal-Wrapper.ps1');
    if (!fs.existsSync(healPath)) return resolve('');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', healPath],
      { timeout: 15000, windowsHide: true },
      (err, stdout) => {
        if (err) {
          logLine(`heal_wrapper_error: ${err.message}`);
          return resolve('');
        }
        const out = String(stdout || '').trim().replace(/\r?\n/g, ' | ');
        if (out && out !== 'ALL_WRAPPERS_INTACT') {
          logLine(`heal_wrapper: ${out}`);
        }
        resolve(out);
      }
    );
  });
}

function killPidTreeWin32(pid) {
  return new Promise(resolve => {
    execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 6000, windowsHide: true }, () => resolve());
  });
}

async function waitProcessExit(pid, timeoutMs = 4500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise(r => setTimeout(r, 150));
    } catch {
      return;
    }
  }
}

function launchWrappedAntigravity() {
  const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
  const launcherVbs = path.join(__dirname, 'Launch-Antigravity.vbs');
  const child = spawn(wscript, ['//nologo', launcherVbs], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

export function createSmartProxyServer({
  listenHost = '127.0.0.1',
  listenPort = DEFAULT_LISTEN_PORT,
  clashHost = DEFAULT_CLASH_HOST,
  clashPort = DEFAULT_CLASH_PORT,
  pollIntervalMs = 2000,
  enableUpdateWatcher = false,
  forceMode = process.env.AGY_SMART_PROXY_FORCE_MODE || '',
  readSysProxy = readWindowsSystemProxy,
  detectWg = detectWireGuardUp,
  probeTcp = checkTcpAlive,
} = {}) {
  const state = {
    mode: 'direct',
    upstream: null,
    reason: 'initializing',
    proxyEnable: false,
    wireguardUp: false,
    wireguardIface: null,
    clashListening: false,
    activeConnections: 0,
    startedAt: new Date().toISOString(),
    lastCheckAt: null,
    updateWatcherEnabled: Boolean(enableUpdateWatcher),
    lastHealAt: null,
    rewrapCount: 0,
    lastRewrapAt: null,
    lastRewrapReason: null,
  };

  async function refreshState() {
    try {
      const [sys, wg] = await Promise.all([readSysProxy(), Promise.resolve(detectWg())]);
      const candidate = (sys.enabled && sys.server) ? sys.server : { host: clashHost, port: clashPort };
      const clashAlive = await probeTcp(candidate.host, candidate.port, 250);
      const decision = decideRoute({
        sysProxyEnabled: sys.enabled,
        sysProxyServer: sys.server,
        clashListening: clashAlive,
        clashFallback: { host: clashHost, port: clashPort },
        wireguardUp: wg.up,
        forceMode,
      });

      const changed =
        state.mode !== decision.mode ||
        state.reason !== decision.reason ||
        state.upstream?.port !== decision.upstream?.port;

      state.mode = decision.mode;
      state.upstream = decision.upstream;
      state.reason = decision.reason;
      state.proxyEnable = sys.enabled;
      state.wireguardUp = wg.up;
      state.wireguardIface = wg.iface;
      state.clashListening = clashAlive;
      state.lastCheckAt = new Date().toISOString();

      if (changed) {
        logLine(
          `route -> mode=${state.mode} reason=${state.reason} upstream=${state.upstream ? `${state.upstream.host}:${state.upstream.port}` : 'none'} wg=${state.wireguardUp ? state.wireguardIface : 'off'} sysProxy=${state.proxyEnable}`
        );
      }
    } catch (err) {
      logLine(`refresh_error: ${err?.message || err}`);
    }
  }

  const server = http.createServer((clientReq, clientRes) => {
    // Local status endpoint (http://127.0.0.1:17897/__status)
    if (clientReq.url === '/__status' || clientReq.url === '/healthz') {
      const body = JSON.stringify({ ok: true, listen: `${listenHost}:${listenPort}`, ...state }, null, 2);
      clientRes.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      clientRes.end(body);
      return;
    }

    let targetUrl;
    try {
      targetUrl = new URL(clientReq.url);
    } catch {
      const hostHdr = clientReq.headers.host || '';
      try {
        targetUrl = new URL(`http://${hostHdr}${clientReq.url}`);
      } catch {
        clientRes.writeHead(400);
        clientRes.end('Bad proxy request URL');
        return;
      }
    }

    const useClash = state.mode === 'clash' && state.upstream && !isLoopbackHost(targetUrl.hostname);
    const headers = { ...clientReq.headers };
    delete headers['proxy-connection'];

    const sendReq = viaClash => {
      const opts = viaClash
        ? {
            host: state.upstream.host,
            port: state.upstream.port,
            method: clientReq.method,
            path: targetUrl.toString(),
            headers,
          }
        : {
            host: targetUrl.hostname,
            port: Number(targetUrl.port) || 80,
            method: clientReq.method,
            path: targetUrl.pathname + targetUrl.search,
            headers,
          };

      const upstreamReq = http.request(opts, upstreamRes => {
        clientRes.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(clientRes);
      });

      upstreamReq.on('error', err => {
        if (viaClash && !clientRes.headersSent && clientReq.method === 'GET') {
          sendReq(false);
          return;
        }
        if (!clientRes.headersSent) {
          clientRes.writeHead(502, { 'Content-Type': 'text/plain' });
        }
        clientRes.end(`Proxy upstream error: ${err.message}`);
      });

      clientReq.pipe(upstreamReq);
    };

    sendReq(useClash);
  });

  server.on('connect', async (req, clientSocket, head) => {
    state.activeConnections++;
    let decremented = false;
    const dec = () => {
      if (!decremented) {
        decremented = true;
        state.activeConnections = Math.max(0, state.activeConnections - 1);
      }
    };
    clientSocket.once('close', dec);
    clientSocket.on('error', () => { try { clientSocket.destroy(); } catch {} });

    const { host, port } = parseHostPort(req.url, 443);
    const useClash = state.mode === 'clash' && state.upstream && !isLoopbackHost(host);

    let conn;
    try {
      if (useClash) {
        try {
          conn = await connectViaUpstreamProxy(state.upstream, host, port);
        } catch (err) {
          // Seamless fallback to direct if Clash closed right mid-request
          logLine(`clash CONNECT fallback (${err.message}) -> direct`);
          void refreshState();
          conn = await connectDirect(host, port);
        }
      } else {
        conn = await connectDirect(host, port);
      }
    } catch (err) {
      try {
        clientSocket.write(`HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n`);
        clientSocket.destroy();
      } catch {}
      return;
    }

    const { socket: upstreamSocket, leftover } = conn;
    upstreamSocket.on('error', () => {
      try { clientSocket.destroy(); } catch {}
    });
    clientSocket.on('close', () => { try { upstreamSocket.destroy(); } catch {} });
    upstreamSocket.on('close', () => { try { clientSocket.destroy(); } catch {} });

    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (leftover && leftover.length > 0) clientSocket.write(leftover);
    if (head && head.length > 0) upstreamSocket.write(head);
    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);
  });

  let timer = null;
  let watcherTimer = null;
  let watcherBusy = false;
  const daemonStartedAtMs = Date.now();
  const baselinePids = new Set();
  const handledPids = new Set();
  let lastRewrapAtMs = 0;
  let hotUntilMs = 0;

  async function initUpdateWatcher() {
    if (!enableUpdateWatcher || process.platform !== 'win32') return;
    const watchedPaths = getWatchedWrapperPaths();
    let prevSnap = snapshotMtimes(watchedPaths);

    // Record existing Antigravity PIDs at boot so daemon restart NEVER touches an open window
    const initialProcs = await listAntigravityMainProcessesWin32();
    for (const p of initialProcs) {
      if (p?.pid) baselinePids.add(Number(p.pid));
    }

    // Heal any already-overwritten shortcuts on daemon boot
    const bootHeal = await runHealWrapperScript();
    if (bootHeal) {
      state.lastHealAt = new Date().toISOString();
      prevSnap = snapshotMtimes(watchedPaths);
    }

    watcherTimer = setInterval(async () => {
      if (watcherBusy) return;
      const curSnap = snapshotMtimes(watchedPaths);
      let changedPaths = [];
      for (const p of watchedPaths) {
        if (curSnap.get(p) !== prevSnap.get(p)) changedPaths.push(p);
      }
      // After any change keep checking processes for 90s: the updater may relaunch
      // Antigravity several seconds after it rewrites files.
      if (changedPaths.length > 0) hotUntilMs = Date.now() + 90_000;
      if (changedPaths.length === 0 && Date.now() > hotUntilMs) return;

      watcherBusy = true;
      try {
        const lnkOrExeChanged = changedPaths.some(p => /\.lnk$/i.test(p) || /Antigravity\.exe$/i.test(p));
        if (lnkOrExeChanged) {
          logLine(`detected_wrapper_change: ${changedPaths.map(p => path.basename(p)).join(', ')}`);
          await runHealWrapperScript();
          state.lastHealAt = new Date().toISOString();
        }

        // Check if Antigravity just launched unwrapped (e.g. post-update `--updated` relaunch)
        const procs = await listAntigravityMainProcessesWin32();
        const candidate = shouldRewrapAntigravityProcess(procs, {
          listenPort,
          daemonStartedAtMs,
          nowMs: Date.now(),
          baselinePids,
          handledPids,
          lastRewrapAtMs,
        });
        if (candidate) {
          handledPids.add(candidate.pid);
          lastRewrapAtMs = Date.now();
          logLine(`rewrapping_antigravity: pid=${candidate.pid} reason=${candidate.reason}`);
          await runHealWrapperScript();
          state.lastHealAt = new Date().toISOString();
          await killPidTreeWin32(candidate.pid);
          await waitProcessExit(candidate.pid, 4500);
          launchWrappedAntigravity();
          state.rewrapCount++;
          state.lastRewrapAt = new Date().toISOString();
          state.lastRewrapReason = candidate.reason;
          logLine(`rewrapped_antigravity_launched: oldPid=${candidate.pid} reason=${candidate.reason}`);
        }
      } catch (err) {
        logLine(`update_watcher_error: ${err?.message || err}`);
      } finally {
        prevSnap = snapshotMtimes(watchedPaths);
        watcherBusy = false;
      }
    }, 3000);
    watcherTimer.unref?.();
  }

  return {
    server,
    state,
    refreshState,
    async start() {
      await refreshState();
      timer = setInterval(() => void refreshState(), pollIntervalMs);
      timer.unref?.();
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listenPort, listenHost, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      const addr = server.address();
      logLine(`started on ${addr.address}:${addr.port} (initial mode=${state.mode}, reason=${state.reason}, updateWatcher=${enableUpdateWatcher})`);
      if (enableUpdateWatcher) void initUpdateWatcher();
      return addr;
    },
    async stop() {
      if (timer) clearInterval(timer);
      if (watcherTimer) clearInterval(watcherTimer);
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // A crash here would leave Antigravity pointed at a dead proxy port: never die on stray errors.
  process.on('uncaughtException', err => logLine(`uncaught_exception: ${err?.stack || err}`));
  process.on('unhandledRejection', err => logLine(`unhandled_rejection: ${err?.stack || err}`));
  const proxy = createSmartProxyServer({ enableUpdateWatcher: true });
  proxy.start().catch(err => {
    if (err?.code === 'EADDRINUSE') {
      // Another instance is already listening on 127.0.0.1:17897; exit cleanly
      process.exit(0);
    }
    logLine(`fatal: ${err?.message || err}`);
    console.error(err);
    process.exit(1);
  });
}
