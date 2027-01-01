import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) > 0 ? Number(process.env.PORT) : 47821;
const URL_BASE = `http://127.0.0.1:${PORT}`;
const LOCK = path.join(ROOT, '.launch.lock');
const APP_ID = 'shu2-wrongbook';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ping() {
  try {
    const res = await fetch(`${URL_BASE}/api/ping`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.app === APP_ID;
  } catch { return false; }
}

function portOpen() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: PORT });
    let done = false;
    const finish = (value) => { if (done) return; done = true; try { socket.destroy(); } catch { /* ignore */ } resolve(value); };
    socket.setTimeout(800, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function openBrowser() {
  // Used by the local automated tests so launching the app does not pop up a window.
  if (process.env.SHU2_NO_BROWSER === '1') return true;
  try {
    if (process.platform === 'win32') {
      spawn('rundll32.exe', ['url.dll,FileProtocolHandler', URL_BASE], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [URL_BASE], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [URL_BASE], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch { return false; }
}

function readLock() {
  try { return JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch { return null; }
}

function lockIsFresh(lock) {
  if (!lock || typeof lock.time !== 'number') return false;
  return Date.now() - lock.time < 45000;
}

async function waitForReady(attempts = 80) {
  for (let i = 0; i < attempts; i += 1) {
    if (await ping()) return true;
    await sleep(250);
  }
  return false;
}

async function main() {
  if (await ping()) {
    openBrowser();
    return;
  }
  if (await portOpen()) {
    console.error(`端口 ${PORT} 已经被另一个程序占用，无法启动本程序。`);
    console.error('请关闭占用该端口的程序，再重新双击 start.cmd。');
    process.exitCode = 1;
    return;
  }
  const existingLock = readLock();
  if (existingLock && lockIsFresh(existingLock)) {
    console.log('程序正在启动中，请稍候……');
    if (await waitForReady(80)) { openBrowser(); return; }
    console.error('另一个启动过程似乎没有成功，请稍后重试。');
    process.exitCode = 1;
    return;
  }
  if (existingLock) { try { fs.rmSync(LOCK, { force: true }); } catch { /* ignore */ } }

  let lockCreated = false;
  try {
    fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, time: Date.now() }), { flag: 'wx' });
    lockCreated = true;
  } catch { /* another launcher may have won the race; still wait below */ }

  if (!lockCreated) {
    if (await waitForReady(60)) { openBrowser(); return; }
    console.error('程序正在由另一个窗口启动，但还没有就绪；请稍后再次双击。');
    process.exitCode = 1;
    return;
  }

  const nodeExe = process.execPath;
  const serverEntry = path.join(ROOT, 'app', 'server', 'main.mjs');
  const child = spawn(nodeExe, [serverEntry], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  console.log('正在启动数二错题系统……');
  const ready = await waitForReady(100);
  if (ready) {
    openBrowser();
  } else {
    console.error('启动超时。请查看 logs\\app.log 获取原因，或重新双击 start.cmd。');
    process.exitCode = 1;
  }
  if (lockCreated) { try { fs.rmSync(LOCK, { force: true }); } catch { /* ignore */ } }
}

await main();
