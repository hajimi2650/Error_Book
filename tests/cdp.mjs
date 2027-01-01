import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export class CdpBrowser {
  constructor(ws, child, errors) {
    this.ws = ws; this.child = child; this.errors = errors; this.nextId = 1; this.pending = new Map();
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        this.errors.push(`EXCEPTION ${d?.exception?.description || d?.text || 'unknown'}`);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        this.errors.push(`CONSOLE ${msg.params.args?.map((a) => a.value ?? a.description ?? '').join(' ')}`);
      } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        this.errors.push(`LOG ${msg.params.entry.text}`);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, { awaitPromise = true, returnByValue = true } = {}) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue, userGesture: true });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(`EVAL ERROR: ${d.exception?.description || d.text || 'unknown'}\nEXPR: ${expression.slice(0, 400)}`);
    }
    return res.result?.value;
  }

  async waitFor(expression, { timeout = 20000, interval = 200, label = '' } = {}) {
    const start = Date.now();
    let last;
    while (Date.now() - start < timeout) {
      try {
        last = await this.evaluate(`Boolean(${expression})`);
        if (last) return true;
      } catch (err) { last = err; }
      await sleep(interval);
    }
    throw new Error(`WAIT TIMEOUT${label ? ` (${label})` : ''}: ${expression.slice(0, 300)}`);
  }

  async click(selector, { timeout = 15000 } = {}) {
    await this.waitFor(`document.querySelector(${JSON.stringify(selector)})`, { timeout, label: selector });
    const ok = await this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.scrollIntoView({block:'center'}); el.click(); return true; })()`);
    if (!ok) throw new Error(`click failed: ${selector}`);
  }

  async clickText(selector, text, { timeout = 15000 } = {}) {
    const expr = `(() => { const list = [...document.querySelectorAll(${JSON.stringify(selector)})]; const el = list.find((e) => (e.textContent || '').includes(${JSON.stringify(text)})); if (!el) return false; el.scrollIntoView({block:'center'}); el.click(); return true; })()`;
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await this.evaluate(expr)) return;
      await sleep(200);
    }
    throw new Error(`clickText timeout: ${selector} contains ${text}`);
  }

  async setValue(selector, value, { event = 'input' } = {}) {
    await this.waitFor(`document.querySelector(${JSON.stringify(selector)})`);
    await this.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.focus(); const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, 'value').set; setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true })); })()`);
  }

  async setFile(selector, filePath, mime = 'image/png') {
    const b64 = fs.readFileSync(filePath).toString('base64');
    const name = path.basename(filePath);
    await this.waitFor(`document.querySelector(${JSON.stringify(selector)})`);
    await this.evaluate(`(() => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0));
      const file = new File([bytes], ${JSON.stringify(name)}, { type: ${JSON.stringify(mime)} });
      const dt = new DataTransfer(); dt.items.add(file);
      const input = document.querySelector(${JSON.stringify(selector)});
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  }

  async screenshot(filePath) {
    const res = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(res.data, 'base64'));
    return filePath;
  }

  async close() {
    try { this.ws.close(); } catch { /* ignore */ }
    if (this.child?.pid) {
      spawnSync('taskkill', ['/PID', String(this.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    }
  }
}

export async function launchEdge({ url = 'about:blank', port = 9333, profileDir, width = 1920, height = 1080 } = {}) {
  if (!profileDir) throw new Error('profileDir required');
  fs.rmSync(profileDir, { recursive: true, force: true });
  fs.mkdirSync(profileDir, { recursive: true });
  const child = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-sync', '--mute-audio',
    '--remote-debugging-port=' + port, '--remote-allow-origins=*', `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`, '--force-device-scale-factor=1', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let list = null;
  for (let i = 0; i < 80; i += 1) {
    await sleep(250);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1200) });
      if (res.ok) { list = await res.json(); if (list.some((t) => t.type === 'page')) break; }
    } catch { /* retry */ }
  }
  if (!list) { try { child.kill(); } catch { /* ignore */ } throw new Error('Edge DevTools endpoint did not start'); }
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('No page target from Edge');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const errors = [];
  const browser = new CdpBrowser(ws, child, errors);
  await browser.send('Page.enable');
  await browser.send('Runtime.enable');
  await browser.send('Log.enable');
  await browser.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  if (url && url !== 'about:blank') {
    await browser.send('Page.navigate', { url });
  }
  return browser;
}
