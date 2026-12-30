// Captures every Lasso v4 surface (Boards B1–B9) into outputs/ui-shots for visual review: `npm run ui:shots`.
// Runs the built app with all runtime data isolated below outputs/ui-shots/runtime-* and drives it
// through the main-process inspector. No external network, system clipboard, or real screen capture is used.
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = new URL('../..', import.meta.url).pathname;
const fixtures = join(root, 'scripts/ui-shots');
const out = process.env.LASSO_UI_OUTPUT_DIR ? resolve(root, process.env.LASSO_UI_OUTPUT_DIR) : join(root, 'outputs/ui-shots');
if (relative(join(root, 'outputs'), out).startsWith('..') || !relative(root, out).startsWith('outputs')) {
  throw Error('UI shots output must stay inside workspace outputs/');
}
mkdirSync(out, { recursive: true });
const runtime = mkdtempSync(join(out, 'runtime-'));
const bootstrap = join(runtime, 'main.cjs');
const runtimePaths = Object.fromEntries(
  ['appData', 'userData', 'sessionData', 'temp', 'crashDumps', 'logs'].map(name => [
    name,
    join(runtime, name === 'userData' ? 'lasso-ui-shots' : name)
  ])
);
const electron = createRequire(import.meta.url)('electron');
// Electron starts before its JS bootstrap can suppress activation. Give only this
// test instance a background-only app bundle. The installed app stays untouched.
function backgroundExecutable() {
  if (process.platform !== 'darwin') throw Error('Lasso UI shots require macOS.');
  const bundle = join(runtime, 'Lasso UI Shots.app');
  const contents = join(bundle, 'Contents');
  const plist = join(contents, 'Info.plist');
  const source = resolve(dirname(electron), '../..');
  if (!source.endsWith('.app')) throw Error('Expected an Electron app bundle.');
  execFileSync('/bin/cp', ['-cR', source, bundle]);
  execFileSync('/usr/bin/plutil', ['-replace', 'LSBackgroundOnly', '-bool', 'true', plist]);
  execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', 'local.lasso.ui-shots', plist]);
  return join(contents, 'MacOS', 'Electron');
}
let child, ws, childError, inspectorURL;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function inspector() {
  for (let i = 0; i < 480; i++) {
    if (childError) throw childError;
    if (inspectorURL) return inspectorURL;
    if (child.exitCode !== null || child.signalCode !== null) throw Error('Electron exited before its inspector started');
    await sleep(250);
  }
  throw Error('Electron inspector did not start');
}

let seq = 0;
function main(fn, ...args) {
  const id = ++seq;
  const expression = `(async () => { for (let i = 0; !process.mainModule && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 50)); const electron = process.mainModule.require('electron'); return JSON.stringify(await (${fn})(electron, ...${JSON.stringify(args)})); })()`;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => fail('UI test inspection timed out'), 5 * 60_000);
    const closed = () => fail('UI test process disconnected during inspection');
    function cleanup() {
      clearTimeout(timeout);
      ws.removeEventListener('message', on);
      ws.removeEventListener('close', closed);
    }
    function fail(message) { cleanup(); reject(Error(message)); }
    function on(event) {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      cleanup();
      const result = message.result;
      if (result?.exceptionDetails) reject(Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text));
      else resolve(JSON.parse(result?.result?.value ?? 'null'));
    }
    ws.addEventListener('close', closed, { once: true });
    ws.addEventListener('message', on);
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true } }));
  });
}

const saved = [];
try {
  for (const directory of Object.values(runtimePaths)) mkdirSync(directory, { recursive: true });
  symlinkSync(join(root, 'dist/native'), join(runtime, 'native'), 'dir');
  symlinkSync(join(root, 'assets'), join(runtime, 'assets'), 'dir');

  // Disable selection hooks in isolated test profile so macOS Accessibility prompt never triggers.
  writeFileSync(
    join(runtimePaths.userData, 'settings.json'),
    JSON.stringify({
      shortcut: '',
      selectionEnabled: false,
      clipboardFallback: false,
      actionShortcuts: {}
    })
  );

  mkdirSync(join(runtimePaths.userData, 'nook-cache'));
  writeFileSync(
    join(runtimePaths.userData, 'nook-cache/google.json'),
    JSON.stringify({
      taskLists: [
        { title: 'Lasso · 今日重点', items: [{ id: 'nook-1', title: '整理截图编辑器工具条层级', status: 'open' }] },
        { title: 'Lasso · 验收', items: [{ id: 'nook-2', title: '检查 WebDAV 同步无后台轮询', status: 'open' }] }
      ]
    })
  );

  writeFileSync(
    bootstrap,
    `const electron = require('electron');
const { app, dialog, session } = electron;
app.setActivationPolicy('prohibited');
app.disableHardwareAcceleration();
dialog.showErrorBox = (title, message) => console.error(title, message);
global.uiShotsLogin = { settings:{openAtLogin:false},calls:[] };
app.setLoginItemSettings = options => { global.uiShotsLogin.calls.push(options);global.uiShotsLogin.settings={...global.uiShotsLogin.settings,...options}; };
app.getLoginItemSettings = () => ({...global.uiShotsLogin.settings});

const loopback=host=>['localhost','127.0.0.1','::1','[::1]'].includes(String(host).toLowerCase());
const localURL=value=>{try{return loopback(new URL(value).hostname);}catch{return false;}};
const nodeAudit={blocked:[],allowedLocal:[],guards:[]},nodeGuards=[];
function nodeGate(kind,target,local){if(local){nodeAudit.allowedLocal.push({kind,target});return;}nodeAudit.blocked.push({kind,target});const err=Error('UI shots blocked external runtime access: '+kind);err.code='UI_SHOTS_EXTERNAL_BLOCKED';throw err;}
function urlTarget(value){const url=new URL(typeof value==='object'&&value?.url?value.url:value);return {target:url.origin,local:['file:','data:','lasso-font:','lasso-note:','lasso-clip:'].includes(url.protocol)||loopback(url.hostname)};}
function socketTarget(args){let value=args[0];if(Array.isArray(value))return socketTarget(value);if(value&&typeof value==='object'){if(value.path)return {target:'unix-socket',local:true};const host=value.hostname||value.host||'localhost';return {target:String(host),local:loopback(host)};}if(typeof value==='string'&&!/^\\d+$/.test(value))return {target:'unix-socket',local:true};const host=typeof args[1]==='string'?args[1]:'localhost';return {target:host,local:loopback(host)};}
function requestTarget(args){const value=args[0];if(typeof value==='string'||value instanceof URL)return urlTarget(value);if(value?.url)return urlTarget(value.url);if(value?.socketPath)return {target:'unix-socket',local:true};const host=value?.hostname||value?.host||'localhost';return {target:String(host),local:loopback(host)};}
function guard(owner,key,kind,resolve){const original=owner[key];const wrapped=function(...args){const route=resolve(args);nodeGate(kind,route.target,route.local);return Reflect.apply(original,this,args);};owner[key]=wrapped;nodeGuards.push(()=>owner[key]===wrapped);nodeAudit.guards.push(kind);}
const nodeHttp=require('node:http'),nodeHttps=require('node:https'),nodeNet=require('node:net'),nodeTls=require('node:tls'),nodeChild=require('node:child_process');
guard(global,'fetch','fetch',args=>urlTarget(args[0]));const guardedFetch=global.fetch,asyncFetch=async(...args)=>guardedFetch(...args);global.fetch=asyncFetch;nodeGuards.pop();nodeGuards.push(()=>global.fetch===asyncFetch);
for(const [mod,name]of [[nodeHttp,'http'],[nodeHttps,'https']])for(const method of ['request','get'])guard(mod,method,name+'.'+method,requestTarget);
for(const method of ['connect','createConnection'])guard(nodeNet,method,'net.'+method,socketTarget);
guard(nodeNet.Socket.prototype,'connect','net.Socket.connect',socketTarget);guard(nodeTls,'connect','tls.connect',socketTarget);
guard(electron.net,'fetch','electron.net.fetch',args=>urlTarget(args[0]));guard(electron.net,'request','electron.net.request',requestTarget);
for(const method of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])guard(nodeChild,method,'child_process.'+method,()=>({target:'blocked',local:false}));
require('node:module').syncBuiltinESMExports();
global.uiShotsNode={audit:nodeAudit,verify:()=>nodeGuards.every(check=>check())};

const networkSessions = new WeakSet();
function isolateNetwork(currentSession) {
  if (networkSessions.has(currentSession)) return;
  currentSession.webRequest.onBeforeRequest({urls:['<all_urls>']}, (request, callback) => {
    const protocol = request.url.split(':',1)[0].toLowerCase();
    if (['http','https','ws','wss','ftp'].includes(protocol) && !localURL(request.url)) callback({cancel:true});
    else callback({cancel:false});
  });
  networkSessions.add(currentSession);
}
app.on('session-created', isolateNetwork);

let items = [];
class MemoryClipboardItem {
  constructor(values) { this.values = values; this.types = Object.keys(values); }
  async getType(type) { const value = await this.values[type]; return value instanceof Blob ? value : new Blob([value], { type }); }
  static supports() { return true; }
}
const memoryClipboard = {
  __uiShotsMemory: true,
  read: async () => items,
  write: async value => { items = Array.isArray(value) ? value : [new MemoryClipboardItem(value)]; },
  readText: async () => { const item = items.find(i => i.types.includes('text/plain')); return item ? (await item.getType('text/plain')).text() : ''; },
  writeText: async value => { items = [new MemoryClipboardItem({ 'text/plain': String(value) })]; },
  clear: () => { items = []; },
  availableFormats: () => items.flatMap(i => i.types),
  has: type => items.some(i => i.types.includes(type)),
  readImage: () => electron.nativeImage.createEmpty(),
  readBuffer: () => Buffer.alloc(0),
  readHTML: () => '', readRTF: () => '', readBookmark: () => ({title:'',url:''}), readFindText: () => '',
  writeImage: image => { items = [new MemoryClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], {type:'image/png'}) })]; },
  writeBuffer: () => {}, writeHTML: () => {}, writeRTF: () => {}, writeBookmark: () => {}, writeFindText: () => {}
};
const safeStorage = { isEncryptionAvailable:()=>true, encryptString:v=>Buffer.from('ui-shots:'+v), decryptString:v=>v.toString().replace(/^ui-shots:/,'') };
const memoryElectron = Object.create(electron, {clipboard:{value:memoryClipboard},ClipboardItem:{value:MemoryClipboardItem},safeStorage:{value:safeStorage}});
global.uiShotsQuiet = require(${JSON.stringify(join(fixtures, 'quiet.cjs'))})(memoryElectron, require('node:module'));

app.whenReady().then(() => {
  isolateNetwork(session.defaultSession);
  session.defaultSession.registerPreloadScript({type:'frame',id:'ui-shots-memory-clipboard',filePath:${JSON.stringify(join(fixtures, 'preload.cjs'))}});
});
const { mkdirSync } = require('node:fs');
const paths = ${JSON.stringify(runtimePaths)};
for (const key of ['appData', 'userData', 'sessionData', 'temp', 'crashDumps']) {
  mkdirSync(paths[key], { recursive: true }); app.setPath(key, paths[key]);
}
app.setAppLogsPath(paths.logs);
app.on('web-contents-created', (_event, contents) => contents.setBackgroundThrottling(false));
require(${JSON.stringify(join(root, 'dist/main.cjs'))});
`
  );

  const childEnv = { ...process.env, LASSO_PROFILE: 'lasso-ui-shots', LASSO_DATA_ROOT: runtime, TMPDIR: join(runtime, 'temp') };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  child = spawn('/usr/sbin/taskpolicy', ['-b', backgroundExecutable(), '--inspect=127.0.0.1:0', '--noerrdialogs', '--mute-audio', '--disable-renderer-backgrounding', bootstrap], {
    cwd: root,
    env: childEnv,
    stdio: ['ignore', 'ignore', 'pipe']
  });
  child.once('exit', () => ws?.close());
  child.on('error', error => {
    childError = error;
  });
  child.stderr.on('data', data => {
    appendFileSync(join(out, 'runtime.log'), data);
    const match = data.toString().match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/);
    if (match) inspectorURL = match[1];
  });

  ws = new WebSocket(await inspector());
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  for (let pass = 0; pass < 100; pass++) {
    if (await main(({ app }) => app.isReady())) break;
    await sleep(100);
  }

  // Bootstrap helpers and synthetic art generator inside Electron main
  await main(
    async ({ app, BrowserWindow, ipcMain, nativeImage }, out, fixtures, runtime) => {
      const fs = process.mainModule.require('fs');
      const path = process.mainModule.require('path');
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

      const find = surface =>
        BrowserWindow.getAllWindows().find(w => {
          if (w.isDestroyed()) return false;
          const url = w.webContents.getURL();
          if (!url.startsWith('file:') || !url.includes('/renderer/index.html')) return false;
          const current = new URL(url).searchParams.get('surface');
          return surface ? current === surface : current === null;
        });

      for (let i = 0; i < 60 && !(find() && find('action-bar') && find('island')); i++) await wait(200);
      if (!find() || !find('action-bar')) throw Error('Main or action-bar window failed to start');
      const eagerSurfaces = ['translate', 'clipboard', 'edge-notes', 'finder-panel', 'screenshot', 'voice-capsule', 'settings'].filter(s => Boolean(find(s)));
      if (eagerSurfaces.length) throw Error('Lazy windows must not be prewarmed at boot: ' + eagerSurfaces.join(', '));

      const page = async (w, script) => {
        try {
          return await w.webContents.executeJavaScript(script);
        } catch (error) {
          throw Error(error.message + '\nScript: ' + script);
        }
      };
      const ready = async (w, expression) => {
        for (let pass = 0; pass < 100; pass++) {
          if (await page(w, expression)) return;
          await wait(60);
        }
        throw Error('UI did not become ready: ' + expression);
      };
      const move = async (w, x, y) => {
        w.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y) });
        await wait(250);
      };
      // Offscreen renderers deliver the bitmap on paint. capturePage relies on a
      // composited surface that may no longer exist after an invisible resize.
      const frame = contents => new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          contents.off('paint', onPaint);
          reject(Error('Offscreen renderer did not paint a frame'));
        }, 30000);
        function onPaint(_event, _dirty, image) {
          if (image.isEmpty()) return;
          clearTimeout(timeout);
          contents.off('paint', onPaint);
          resolve(image.toPNG());
        }
        contents.on('paint', onPaint);
        contents.invalidate();
      });
      const save = async (w, name) => {
        await page(
          w,
          `(async () => {
            await document.fonts.ready;
            for (let f = 0; f < 60; f++) {
              await new Promise(requestAnimationFrame);
              const running = document.getAnimations().some(a => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime));
              if (!running) break;
            }
          })()`
        );
        await wait(120);
        fs.writeFileSync(path.join(out, name + '.png'), await frame(w.webContents));
        return name;
      };

      // Build warm landscape artwork bitmap (matching v4 clay sun + oat hills)
      const makeArtwork = (width = 640, height = 420) => {
        const pixels = Buffer.alloc(width * height * 4);
        const cx = Math.round(width * 0.72),
          cy = Math.round(height * 0.28),
          rSun = Math.round(Math.min(width, height) * 0.12);
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            let r = 239,
              g = 230,
              b = 216; // warm sky #EFE6D8
            const dx = x - cx,
              dy = y - cy;
            if (dx * dx + dy * dy <= rSun * rSun) {
              r = 217;
              g = 119;
              b = 87; // clay sun #D97757
            }
            const h1 = height * 0.62 + Math.sin(x / (width * 0.22)) * (height * 0.08);
            const h2 = height * 0.74 + Math.cos(x / (width * 0.18)) * (height * 0.06);
            if (y > h1) {
              r = 205;
              g = 191;
              b = 169;
            }
            if (y > h2) {
              r = 92;
              g = 110;
              b = 69; // olive foreground hill
            }
            const o = (y * width + x) * 4;
            pixels[o] = b;
            pixels[o + 1] = g;
            pixels[o + 2] = r;
            pixels[o + 3] = 255;
          }
        }
        return nativeImage.createFromBitmap(pixels, { width, height });
      };

      const artImage = makeArtwork(640, 420);
      const artDataUrl = artImage.toDataURL();

      global.uiShots = { app, BrowserWindow, ipcMain, nativeImage, fs, path, out, fixtures, runtime, wait, find, page, ready, move, save, frame, artImage, artDataUrl };
    },
    out,
    fixtures,
    runtime
  );

  // Seed realistic API connections & presets via real IPC so B1, B2, B8, and B9 share consistent data
  await main(async () => {
    const { find, page, ipcMain } = global.uiShots;
    const m = find();

    // Stub model pulling so it never touches external network
    const saveConnHandler = ipcMain._invokeHandlers.get('shell:api-connection-save');
    const connsHandler = ipcMain._invokeHandlers.get('shell:api-connections');
    ipcMain.removeHandler('shell:api-connection-models');
    ipcMain.handle('shell:api-connection-models', async (event, id) => {
      const conns = await connsHandler(event);
      const target = conns.find(c => c.id === id);
      if (!target || !target.baseURL) return { models: [], error: '请先填写 Base URL' };
      const models = ['deepseek-chat', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-image-1', 'gemini-2.5-flash'];
      await saveConnHandler(event, { id: target.id, name: target.name, baseURL: target.baseURL, models });
      return { models, error: null };
    });

    const deepseek = await page(
      m,
      `window.desktop.saveApiConnection({ name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', credential: 'sk-fixture-deepseek', models: ['deepseek-chat', 'deepseek-reasoner'] })`
    );
    const visionGw = await page(
      m,
      `window.desktop.saveApiConnection({ name: 'New API 视觉网关', baseURL: 'https://vision.example.invalid/v1', credential: 'sk-fixture-vision', models: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-image-1', 'gemini-2.5-flash'] })`
    );
    await page(
      m,
      `window.desktop.saveApiConnection({ name: 'Gemini API', baseURL: 'https://generativelanguage.example.invalid/v1beta', models: [] })`
    );

    const dsId = deepseek.connection.id;
    const vgId = visionGw.connection.id;

    await page(m, `window.desktop.saveDefaultApiChat({ connectionId: ${JSON.stringify(dsId)}, model: 'deepseek-chat' })`);
    await page(
      m,
      `window.desktop.saveTranslationSettings({ provider: 'llm', connectionId: ${JSON.stringify(dsId)}, model: 'deepseek-chat', targetLang: 'auto', copyTranslateEnabled: true, copyTranslateTrigger: 'double-cmd-c' })`
    );
    await page(
      m,
      `window.desktop.saveVisionConfig({ connectionId: ${JSON.stringify(vgId)}, baseURL: 'https://vision.example.invalid/v1', model: 'gpt-4.1', targetLanguage: '简体中文' })`
    );

    const state = await page(m, 'window.desktop.getState()');
    const updatedPresets = [
      ...state.presets.slice(0, 2),
      {
        id: 'ask-fast',
        kind: 'chat',
        name: '问 AI',
        template: '用通俗精简的中文解释选中内容：\n\n{{selection}}',
        target: 'api',
        connectionId: dsId,
        model: 'deepseek-chat',
        mode: 'send',
        needsSelection: true,
        enabled: true
      },
      {
        id: 'illustrate',
        kind: 'image',
        name: '内容配图',
        template: '生成暖白纸面与陶土配色的清爽插画：\n\n{{selection}}',
        target: 'api',
        connectionId: vgId,
        image: {
          aspect: '3:2',
          count: 2,
          generationModel: 'gpt-image-1',
          editModel: 'gpt-image-1',
          quality: 'high',
          background: 'auto',
          outputFormat: 'png'
        },
        mode: 'send',
        needsSelection: false,
        enabled: true
      },
      ...state.presets.slice(2).filter(p => !(p.kind === 'image' && p.name === '内容配图'))
    ];
    await page(m, `window.desktop.savePresets(${JSON.stringify(updatedPresets)})`);
  });

  /* ═══════════════ B1: Selection Action Bar & Fast API Card ═══════════════ */
  saved.push(
    ...(await main(async () => {
      const { find, page, wait, move, save } = global.uiShots;
      const w = find('action-bar');
      const names = [];
      w.setOpacity(1);
      w.showInactive();
      w.webContents.send('bar:enter', { tip: 'above', menu: 'above' });
      await wait(400);

      const hasTranslateAndNote = await page(
        w,
        `Boolean(document.querySelector('button[aria-label="翻译"]') || [...document.querySelectorAll('.ab-buttons button')].some(b => b.textContent.includes('翻译'))) && Boolean(document.querySelector('button[aria-label="存入便签"]'))`
      );
      if (!hasTranslateAndNote) throw Error('B1 ActionBar missing 翻译 or 存入便签');

      const btnRect = await page(w, `(() => { const r = document.querySelectorAll('.ab-buttons button')[1]?.getBoundingClientRect(); return r ? [r.x + r.width / 2, r.y + r.height / 2] : null; })()`);
      if (btnRect) {
        await move(w, btnRect[0], btnRect[1]);
        await wait(450);
      }
      names.push(await save(w, 'v4-b1-action-bar'));

      const { BrowserWindow, path, ready } = global.uiShots;
      const copy = new BrowserWindow({
        width: 148, height: 112, frame: false, transparent: true, show: false,
        webPreferences: { preload: path.join(process.cwd(), 'dist/action-bar-preload.cjs'), sandbox: true, contextIsolation: true }
      });
      await copy.loadFile(path.join(process.cwd(), 'dist/renderer/index.html'), { query: { surface: 'action-bar', copyOnly: '1' } });
      await ready(copy, `document.querySelector('.ab-buttons')?.textContent.trim() === '复制'`);
      copy.showInactive();
      copy.webContents.send('bar:enter', { tip: 'above', menu: 'above' });
      names.push(await save(copy, 'windows-copy-bar'));
      copy.destroy();

      await move(w, 2, 2);
      await page(w, `document.querySelector('.ab-bar')?.dispatchEvent(new PointerEvent('pointerleave', { bubbles: true }))`);
      await page(w, `document.querySelector('[aria-haspopup="menu"]').click()`);
      await wait(350);
      names.push(await save(w, 'v4-b1-action-bar-menu'));
      await page(w, `document.querySelector('[aria-haspopup="menu"]').click()`);
      await wait(200);

      const plainState = await page(w, 'window.actionBar.getState()');
      for (const [variant, patch] of [
        ['icons', { display: 'icon' }],
        ['text', { display: 'text' }],
        ['lucide', { fonts: { ...plainState.fonts, iconStyle: 'lucide' } }]
      ]) {
        w.webContents.send('bar:changed', { ...plainState, ...patch });
        await wait(300);
        const first = await page(w, `(() => { const r = document.querySelectorAll('.ab-buttons button')[0]?.getBoundingClientRect(); return r ? [r.x + r.width / 2, r.y + r.height / 2] : null; })()`);
        if (first) await move(w, first[0], first[1]);
        await wait(variant === 'icons' ? 700 : 450);
        names.push(await save(w, 'v4-b1-action-bar-' + variant));
        await move(w, 2, 2);
        await page(w, `document.querySelector('.ab-bar')?.dispatchEvent(new PointerEvent('pointerleave', { bubbles: true }))`);
      }
      w.webContents.send('bar:changed', plainState);
      await wait(200);

      const barState = await page(w, 'window.actionBar.getState()');
      w.setBounds({ x: 160, y: 160, width: 492, height: 340 });
      const fastBase = {
        presetId: 'ask-fast',
        presetName: '问 AI',
        connectionId: 'ds',
        model: 'deepseek-chat',
        status: 'done',
        text: '这段命令读取 `~/.config/lasso/settings.json` 中的快捷键与翻译配置，并将合并后的 JSON 复制到剪贴板。',
        error: null,
        firstTokenMs: 138
      };
      w.webContents.send('bar:changed', { ...barState, fastCard: fastBase });
      await wait(350);
      const hasContinue = await page(w, `[...document.querySelectorAll('.ab-fast-card button')].some(b => b.textContent.includes('继续追问'))`);
      if (!hasContinue) throw Error('B1 FastApiCard missing 继续追问 button');
      names.push(await save(w, 'v4-b1-fast-card'));

      // Write-back outcomes stay in the card: only an untried, still-checkable write may retry; the draft stays editable.
      w.setBounds({ x: 160, y: 160, width: 492, height: 460 });
      for (const [status, message, button, retryEnabled] of [
        ['retry', '未能返回原应用，这次没有写入；回答已保留', '重试写回', true],
        ['stale', '原窗口或选区已变化，未执行回贴；结果已保留，请重新划词', '需重新划词', false],
        ['unconfirmed', '已尝试写入，但未能确认原选区已替换；结果已保留，请到原应用检查，勿重复回贴', '已阻止重复写回', false],
        ['verified', '已写回原选区，读回核对一致', '已写回并核实', false]
      ]) {
        w.webContents.send('bar:changed', { ...barState, fastCard: { ...fastBase, writeback: { status, message } } });
        await wait(350);
        const check = await page(w, `(() => {
          const btn = [...document.querySelectorAll('.ab-fast-foot button')].find(b => b.textContent.includes(${JSON.stringify(button)}));
          return { btn: !!btn, enabled: btn ? !btn.disabled : null, status: document.querySelector('.ab-wb')?.textContent || '', draft: !!document.querySelector('.ab-fast-draft') };
        })()`);
        if (!check.btn || check.enabled !== retryEnabled || !check.status.includes(message)) throw Error('B1 FastApiCard write-back ' + status + ' state wrong: ' + JSON.stringify(check));
        if (check.draft !== (status !== 'verified')) throw Error('B1 FastApiCard write-back ' + status + ' draft editability wrong');
        if (status !== 'retry') {
          await page(w, `document.querySelector('.ab-fast-draft') && document.querySelector('.ab-fast-draft').focus()`);
          await page(w, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
          await wait(120);
          if (!(await page(w, `[...document.querySelectorAll('.ab-fast-foot button')].find(b => b.textContent.includes(${JSON.stringify(button)}))?.disabled`))) {
            throw Error('B1 FastApiCard ' + status + ' must keep write-back disabled after Enter');
          }
        }
        if (status === 'unconfirmed') {
          await page(w, `document.querySelector('[aria-label="关闭快答卡"]').click()`);
          await wait(250);
          if (!(await page(w, `document.querySelector('[aria-label="确认关闭快答卡"]')?.textContent.includes('写回未确认')`))) {
            throw Error('B1 FastApiCard closing an unconfirmed write-back must ask once');
          }
        }
        names.push(await save(w, 'v4-b1-fast-card-writeback-' + status));
      }

      w.webContents.send('bar:changed', { ...barState, fastCard: null });
      w.hide();
      return names;
    }))
  );

  /* ═══════════════ B2: Main AI Chat Window (Launcher, Delivery, API Chat, Palette) ═══════════════ */
  saved.push(
    ...(await main(async () => {
      const { find, page, wait, ready, save, artDataUrl } = global.uiShots;
      const m = find();
      const names = [];
      await page(m, `window.desktop.getState().then(s => s.pinned ? undefined : window.desktop.act('pin'))`);
      m.setSize(480, 660);
      m.show();
      m.focus();
      await wait(500);

      // Ensure clean launcher state
      await page(
        m,
        `(async () => {
          const s = await window.desktop.getState();
          for (const t of s.tasks) await window.desktop.closeTask(t.id);
        })()`
      );
      await ready(m, `Boolean(document.querySelector('.l-launch'))`);
      const hasRetiredCli = await page(m, `document.body.textContent.includes('Codex') || document.body.textContent.includes('本地 CLI')`);
      if (hasRetiredCli) throw Error('B2 Launcher still mentions retired Codex / 本地 CLI');
      if (!(await page(m, `Boolean(document.querySelector('.l-try-sample')) && [...document.querySelectorAll('.l-key-rec')].some(b => b.textContent.includes('未绑定') || b.textContent.trim())`))) {
        throw Error('B2 Launcher missing in-place selection demo or shortcut recorder');
      }
      names.push(await save(m, 'v4-b2-launcher'));
      // Skipping a permission is reversible and keeps the demo usable.
      await page(m, `[...document.querySelectorAll('.l-perm button')].find(b => b.textContent.trim() === '跳过')?.click()`);
      await wait(200);
      const skippedRow = await page(m, `document.querySelector('.l-perm')?.textContent || ''`);
      if (skippedRow && !skippedRow.includes('授权')) throw Error('B2 Launcher skipped permission row lost its grant action: ' + skippedRow);
      await page(m, `[...document.querySelectorAll('.l-try-head')].find(b => b.textContent.includes('截一张图'))?.click()`);
      await wait(400);
      if (!(await page(m, `[...document.querySelectorAll('.l-try-body button')].some(b => b.textContent.includes('用本窗口试编辑器'))`))) {
        throw Error('B2 Launcher capture entry missing window-only editor trial');
      }
      names.push(await save(m, 'v4-b2-launcher-capture'));
      if (!(await page(m, `['粘贴图片','框选截图','打开图片'].every(t=>document.body.textContent.includes(t))`))) throw Error('截图入口缺少图片操作');
      await page(m, `[...document.querySelectorAll('.l-try-head')].find(b=>b.textContent.includes('开始对话')).click()`);
      await ready(m, `['ChatGPT','Gemini','API'].every(t=>document.querySelector('.l-try-head[aria-expanded="true"]')?.parentElement?.textContent.includes(t))`);
      names.push(await save(m,'v4-b2-launcher-chat'));
      await page(m, `localStorage.removeItem('lasso.launcher.skip.accessibility'); localStorage.removeItem('lasso.launcher.skip.screen')`);

      const baseShell = await page(m, 'window.desktop.getState()');
      const downloadUrl = 'https://github.com/ump45nose/lasso/releases/download/v1.2.3/Lasso-1.2.3-macos-arm64.dmg';
      for (const [kind, notice] of [
        ['direct', { message: '发现新版本 Lasso 1.2.3', downloadUrl }],
        ['internal', { message: '发现新版本 1.2.3，请通过原安装渠道更新' }]
      ]) {
        m.webContents.send('shell:changed', { ...baseShell, notice });
        await ready(m, `document.querySelector('.l-foot-msg')?.textContent === ${JSON.stringify(notice.message)}`);
        const hasDownload = await page(m, `document.querySelector('.l-foot')?.textContent.includes('下载新版')`);
        if (hasDownload !== Boolean(notice.downloadUrl)) throw Error('更新提示下载入口异常 ' + kind);
        await wait(300);
        names.push(await save(m, 'v4-b2-update-' + kind));
      }

      // Command Palette with selection chip
      m.webContents.send('shell:changed', { ...baseShell, selection: { length: 128, sourceApp: 'Safari' } });
      await page(m, `window.desktop.openPalette('all')`);
      await wait(350);
      names.push(await save(m, 'v4-b2-palette'));
      await page(m, `window.desktop.closePalette()`);
      await wait(250);

      // Native Multi-turn API Chat
      await page(m, `window.desktop.newTask({ target: 'api' })`);
      await ready(m, `Boolean(document.querySelector('.l-apichat'))`);
      const chatShell = await page(m, 'window.desktop.getState()');
      const taskId = chatShell.activeTaskId;
      const chatState = await page(m, `window.desktop.getApiChat(${JSON.stringify(taskId)})`);
      m.webContents.send('apichat:changed', {
        taskId,
        state: {
          ...chatState,
          messages: [
            {
              id: 'u-1',
              role: 'user',
              text: '帮我看下这张插画的配色比例为什么看起来很舒服？',
              image: { id: 'img-1', thumbnail: artDataUrl, width: 1280, height: 840 }
            },
            {
              id: 'a-1',
              role: 'assistant',
              text: '画面大面积使用了暖白与燕麦色作为安静底色，前景用低饱和橄榄绿稳住重心，只在右上角太阳这一处点缀了实心陶土色（`#D97757`），视觉焦点非常集中。',
              firstTokenMs: 146
            }
          ]
        }
      });
      await wait(350);
      names.push(await save(m, 'v4-b2-api-chat'));

      // Transient web delivery progress bar
      m.webContents.send('shell:changed', {
        ...chatShell,
        delivery: {
          phase: 'sending',
          message: '正在填入提示词并发送至 ChatGPT…',
          canCopy: true,
          steps: ['open', 'model', 'fill', 'send'],
          step: 'fill'
        }
      });
      await wait(300);
      names.push(await save(m, 'v4-b2-delivery'));
      m.webContents.send('shell:changed', chatShell);
      await wait(200);
      return names;
    }))
  );

  /* ═══════════════ B3, B4, B5, B6, B7: Desktop Suite Surfaces ═══════════════ */
  saved.push(
    ...(await main(async () => {
      const fs = process.mainModule.require('fs');
      const path = process.mainModule.require('path');
      const { find, page, wait, ready, save, artDataUrl } = global.uiShots;
      const names = [];

      const waitForSurface = async (surface, trigger) => {
        if (!find(surface)) await trigger();
        for (let i = 0; i < 60 && !find(surface); i++) await wait(60);
        const w = find(surface);
        if (!w) throw Error('Lazy surface failed to open on demand: ' + surface);
        return w;
      };
      const islForOpen = find('island');
      await ready(islForOpen, `Boolean(window.island)`);

      // B3 Translator (default Markdown preview on both source & target, plus edit & fold toggles)
      const transWin = await waitForSurface('translate', () => page(islForOpen, `window.island.quickAction('open-translator')`));
      await ready(transWin, `Boolean(window.island && document.querySelector('.sw-win'))`);
      transWin.setSize(488, 520);
      transWin.setOpacity(1);
      transWin.showInactive();
      const foldedTrans = await page(transWin, `window.island.getTranslatorState().then(b => window.__uiShotsFixtures.translatorState(b, 'folded'))`);
      transWin.webContents.send('translator:changed', foldedTrans);
      await wait(350);
      if (!(await page(transWin, `Boolean(document.querySelector('.sw-src-preview'))`))) throw Error('B3 Translator selection must default to Markdown source preview');
      await page(transWin, `[...document.querySelectorAll('.sw-src-tools button')].find(b => b.textContent.includes('折叠'))?.click()`);
      await wait(150);
      if (!(await page(transWin, `Boolean(document.querySelector('.sw-src-fold'))`))) throw Error('B3 Translator folded source bar missing after clicking 折叠');
      names.push(await save(transWin, 'v4-b3-translator-folded'));

      transWin.setSize(488, 520);
      const expandedTrans = await page(transWin, `window.island.getTranslatorState().then(b => window.__uiShotsFixtures.translatorState(b, 'expanded'))`);
      transWin.webContents.send('translator:changed', expandedTrans);
      await wait(350);
      if (!(await page(transWin, `(() => {
        const src = document.querySelector('.sw-src-preview');
        const dst = document.querySelector('.sw-tr-out .sw-tr-prose');
        return Boolean(src?.querySelector('h2') && src?.querySelector('strong') && src?.querySelector('code') && src?.querySelector('ul > li') &&
          dst?.querySelector('h2') && dst?.querySelector('code'));
      })()`))) throw Error('B3 Translator must render Markdown preview in both source and target');
      names.push(await save(transWin, 'v4-b3-translator-expanded'));

      await page(transWin, `document.querySelector('.sw-engine-btn')?.click()`);
      await wait(200);
      if (!(await page(transWin, `Boolean(document.querySelector('.sw-engine-menu'))`))) throw Error('B3 Translator engine menu missing');
      names.push(await save(transWin, 'v4-b3-translator-engine-menu'));
      await page(transWin, `document.querySelector('.sw-engine-btn')?.click()`);
      await wait(120);

      // New input waits for an explicit send that names the char count and recipient; nothing is sent while typing.
      const sentCalls = [];
      const { ipcMain: trIpc } = global.uiShots;
      const translateHandler = trIpc._invokeHandlers.get('translator:translate');
      trIpc.removeHandler('translator:translate');
      trIpc.handle('translator:translate', (_event, req) => {
        sentCalls.push(req);
        return { error: null };
      });
      const pendingTrans = { ...expandedTrans, sourceText: 'Ship the smallest change that fully solves the problem.', translatedText: '', status: 'idle', firstTokenMs: null, inputOrigin: 'ocr' };
      transWin.webContents.send('translator:changed', pendingTrans);
      await wait(350);
      const sendLabel = await page(transWin, `[...document.querySelectorAll('.sw-engine .sw-btn.pri')].map(b => b.textContent).join('')`);
      if (!/发送 \d+ 字到 /.test(sendLabel)) throw Error('B3 Translator pending input must show an explicit send button: ' + sendLabel);
      if (!(await page(transWin, `document.body.textContent.includes('识字已在本机完成')`))) throw Error('B3 Translator OCR input must say recognition stayed on this Mac');
      if (sentCalls.length) throw Error('B3 Translator sent before the user confirmed');
      names.push(await save(transWin, 'v4-b3-translator-pending'));
      await page(transWin, `document.querySelector('.sw-engine .sw-btn.pri').click()`);
      await wait(200);
      const defaultId = pendingTrans.defaultEngineId;
      if (sentCalls.length !== 1 || sentCalls[0].expectedEngineId !== (pendingTrans.provider === 'llm' ? 'llm:' + pendingTrans.connectionId : pendingTrans.provider)) {
        throw Error('B3 Translator send must pass the shown recipient: ' + JSON.stringify(sentCalls));
      }
      const tempEngine = (pendingTrans.engines || []).find(option => option.id !== defaultId && !option.needsKey && option.provider !== 'llm');
      if (tempEngine) {
        transWin.webContents.send('translator:changed', { ...pendingTrans, inputOrigin: undefined, provider: tempEngine.provider, connectionName: tempEngine.label, model: '' });
        await wait(350);
        if (!(await page(transWin, `document.body.textContent.includes('只这一次 · 不改设置') && [...document.querySelectorAll('.sw-engine button')].some(b => b.textContent.startsWith('改回'))`))) {
          throw Error('B3 Translator temporary channel must be labelled and revertible');
        }
        names.push(await save(transWin, 'v4-b3-translator-temporary'));
      }
      trIpc.removeHandler('translator:translate');
      trIpc.handle('translator:translate', translateHandler);

      transWin.setSize(488, 600);
      const markdownTrans = await page(transWin, `window.island.getTranslatorState().then(b => window.__uiShotsFixtures.translatorState(b, 'markdown'))`);
      transWin.webContents.send('translator:changed', markdownTrans);
      await wait(200);
      if (!(await page(transWin, `(() => {
        const src = document.querySelector('.sw-src-preview');
        const prose = document.querySelector('.sw-tr-out .sw-tr-prose');
        return src?.querySelectorAll('ul > li').length === 2 && !src.textContent.includes('\\\\') &&
          prose.querySelectorAll('ul > li').length === 2 && prose.textContent.includes('~/WorkSpace') && !prose.textContent.includes('\\\\');
      })()`))) throw Error('B3 escaped translation must preview as a two-item list without literal backslashes in both source and target');
      names.push(await save(transWin, 'v4-b3-translator-markdown'));

      transWin.setSize(375, 620);
      transWin.webContents.send('translator:changed', { ...markdownTrans, status: 'streaming' });
      await wait(200);
      if (!(await page(transWin, `Boolean(document.querySelector('.sw-tr-out .sw-tr-prose ul') && document.querySelector('.sw-caret'))`))) throw Error('B3 Markdown preview missing while streaming');
      if (!(await page(transWin, `(() => {
        const footer = document.querySelector('.sw-tr .sw-wfoot');
        return [...footer.querySelectorAll('button')].every(button => button.getBoundingClientRect().right <= footer.getBoundingClientRect().right);
      })()`))) throw Error('B3 narrow translator footer clips an action');
      names.push(await save(transWin, 'v4-b3-translator-markdown-streaming-narrow'));

      transWin.setSize(488, 680);
      const codeTrans = await page(transWin, `window.island.getTranslatorState().then(b => window.__uiShotsFixtures.translatorState(b, 'markdown-code'))`);
      transWin.webContents.send('translator:changed', codeTrans);
      await wait(200);
      if (!(await page(transWin, `(() => {
        const prose = document.querySelector('.sw-tr-out .sw-tr-prose');
        return prose.querySelectorAll('ol > li').length === 2 && prose.querySelector('h2') && prose.querySelector('strong') &&
          prose.querySelector('a') && prose.querySelector('blockquote') && prose.querySelector('table') &&
          prose.querySelector('p > br') && prose.querySelector('pre code').textContent === '\\\\- literal\\n\u0060\u0060\u0060\\n\\\\# literal heading\\n' &&
          !prose.querySelector('p').textContent.includes('\\\\');
      })()`))) throw Error('B3 Markdown structures, hard breaks, or fenced code were changed');
      names.push(await save(transWin, 'v4-b3-translator-markdown-code'));

      transWin.setSize(488, 540);
      const selectedTrans = await page(transWin, `window.island.getTranslatorState().then(b => window.__uiShotsFixtures.translatorState(b, 'selection'))`);
      transWin.webContents.send('translator:changed', selectedTrans);
      await wait(200);
      if (!(await page(transWin, `(() => {
        const src = document.querySelector('.sw-src-preview');
        const prose = document.querySelector('.sw-tr-out .sw-tr-prose');
        return Boolean(src?.querySelectorAll('ol > li').length === 2 && src?.querySelector('code') &&
          prose.querySelectorAll(':scope > p').length === 2 && prose.querySelectorAll('ol > li').length === 2 && prose.querySelector('code'));
      })()`))) throw Error('B3 rich selection lost paragraphs, ordered list items, or inline code in source or target');
      names.push(await save(transWin, 'v4-b3-translator-selection-format'));

      // B3 Translator live Markdown source editor (.sw-src-editor shares NoteEditor with EdgeNotes)
      const srcEditMarkdown = '原文小节\n---\n1. 第一步核对排版\n2) 第二步确认译文\n\n---\n补充说明';
      transWin.webContents.send('translator:changed', {
        ...selectedTrans,
        sourceText: srcEditMarkdown,
        translatedText: 'Section note\n\n1. Verify layout first\n2. Confirm translation next\n\n---\n\nExtra note'
      });
      await wait(250);
      await page(transWin, `[...document.querySelectorAll('.sw-src-tools button')].find(b => b.textContent.includes('编辑'))?.click()`);
      await ready(transWin, `Boolean(document.querySelector('.sw-src-editor .cm-content'))`);
      // Move cursor to the last line so both the Setext heading and horizontal rule are in rendered state.
      await page(
        transWin,
        `(() => {
          const lines = [...document.querySelectorAll('.sw-src-editor .cm-line')];
          const last = lines[lines.length - 1];
          if (!last) return;
          const range = document.createRange();
          range.selectNodeContents(last);
          range.collapse(false);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        })()`
      );
      await wait(200);
      const transEditCheck = await page(
        transWin,
        `(() => {
          const orders = [...document.querySelectorAll('.sw-src-editor .en-md-order')];
          const hr = document.querySelector('.sw-src-editor .en-md-hr');
          const setext = document.querySelector('.sw-src-editor .en-md-heading.en-md-heading-2');
          const lines = [...document.querySelectorAll('.sw-src-editor .cm-line')].map(el => el.textContent);
          return {
            orders: orders.map(el => el.textContent),
            tabular: orders.every(el => getComputedStyle(el).fontVariantNumeric.includes('tabular-nums')),
            hrWidth: hr ? hr.getBoundingClientRect().width : 0,
            setextText: setext?.textContent || '',
            hasRawRule: lines.some(t => t.trim() === '---')
          };
        })()`
      );
      if (
        transEditCheck.orders.join(',') !== '1.,2)' ||
        !transEditCheck.tabular ||
        transEditCheck.hrWidth < 100 ||
        transEditCheck.setextText !== '原文小节' ||
        transEditCheck.hasRawRule
      ) {
        throw Error('B3 Translator source editor failed Markdown checks: ' + JSON.stringify(transEditCheck));
      }
      names.push(await save(transWin, 'v4-b3-translator-source-edit'));
      transWin.hide();

      // B4 Notch Island & Focus Board
      const isl = find('island');
      await ready(isl, `Boolean(window.island && document.querySelector('.isl-shell'))`);
      isl.setOpacity(1);
      isl.showInactive();
      const islFixtures = await page(isl, `window.island.getState().then(b => window.__uiShotsFixtures.islandStates(b))`);

      isl.setSize(520, 64);
      isl.webContents.send('island:changed', islFixtures.brandCapsule);
      await wait(300);
      if (!(await page(isl, `Boolean(document.querySelector('.isl-menubar-wings.mode-brand')) && document.body.textContent.includes('Lasso')`))) {
        throw Error('B4 Island all-clear brand capsule missing');
      }
      names.push(await save(isl, 'v4-b4-island-brand'));

      isl.setSize(554, 64);
      isl.webContents.send('island:changed', {
        ...islFixtures.focusCapsule,
        notch: { hasNotch: true, width: 154, height: 32, menuBarHeight: 32, leftSafeWidth: 180, rightSafeWidth: 0 }
      });
      await ready(isl, `document.querySelector('.isl-dot-faint')?.checkVisibility({ opacityProperty: true, visibilityProperty: true })`);
      const physicalNotch = await page(isl, `(() => {
        const wings = document.querySelector('.isl-menubar-wings').getBoundingClientRect();
        const dot = document.querySelector('.isl-dot-faint');
        const gap = document.querySelector('.isl-wing-notch-gap').getBoundingClientRect();
        return { left: wings.left, right: wings.right, width: window.innerWidth, height: window.innerHeight,
          dotLeft: dot.getBoundingClientRect().left, visible: dot.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
          gap: gap.width };
      })()`);
      if (physicalNotch.width !== 554 || physicalNotch.height !== 64 ||
          physicalNotch.left < 18 || physicalNotch.right > physicalNotch.width ||
          physicalNotch.dotLeft < 18 || !physicalNotch.visible || physicalNotch.gap !== 154) {
        throw Error('B4 Island physical notch geometry mismatch: ' + JSON.stringify(physicalNotch));
      }
      names.push(await save(isl, 'v4-b4-island-physical-notch'));

      isl.setSize(520, 64);
      isl.webContents.send('island:changed', islFixtures.focusCapsule);
      await wait(300);
      names.push(await save(isl, 'v4-b4-island-focus'));

      isl.webContents.send('island:changed', { ...islFixtures.focusCapsule, fullscreenClock: true });
      await wait(250);
      if (!(await page(isl, `Boolean(document.querySelector('.isl-fs-clock') && /^\\d{2}:\\d{2}$/.test(document.querySelector('.isl-fs-clock').textContent.trim()))`))) {
        throw Error('B4 Island fullscreen clock pill missing or malformed');
      }
      names.push(await save(isl, 'v4-b4-island-fullscreen-clock'));

      isl.webContents.send('island:changed', islFixtures.pomodoroCapsule);
      await wait(300);
      names.push(await save(isl, 'v4-b4-island-pomodoro'));

      isl.setSize(520, 240);
      isl.webContents.send('island:changed', islFixtures.slackingCard);
      await wait(350);
      if (!(await page(isl, `document.body.textContent.includes('开始下一轮 25m') && Boolean(document.querySelector('.isl-drop-card.mode-slacking [aria-label="关闭结束提示音"]'))`))) {
        throw Error('B4 Island slacking card missing next-round button or sound toggle');
      }
      names.push(await save(isl, 'v4-b4-island-slacking'));
      isl.setSize(520, 64);

      isl.webContents.send('island:changed', islFixtures.alertCapsule);
      await wait(300);
      names.push(await save(isl, 'v4-b4-island-alert'));

      // A failure toast uses the clay dot and leads to the place that can fix it.
      isl.webContents.send('island:changed', { ...islFixtures.brandCapsule, mode: 'toast', toast: { id: 'toast-note-fail', text: 'Scratchpad.md 保存失败，草稿已保留', badge: '便签', severity: 'error', action: 'note' } });
      await wait(350);
      if (!(await page(isl, `Boolean(document.querySelector('.isl-wing-act .isl-dot-clay')) && document.querySelector('.isl-wing-act')?.getAttribute('aria-label')?.includes('点击处理')`))) {
        throw Error('B4 Island failure toast must be clickable with a clay dot');
      }
      names.push(await save(isl, 'v4-b4-island-toast-error'));
      isl.webContents.send('island:changed', islFixtures.alertCapsule);
      await wait(300);

      // Verify right-click read on collapsed alert capsule (single vs all) via real IPC
      const { ipcMain } = global.uiShots;
      const origDismissHandler = ipcMain._invokeHandlers.get('island:dismiss-alert');
      const dismissedIds = [];
      ipcMain.removeHandler('island:dismiss-alert');
      ipcMain.handle('island:dismiss-alert', (_event, alertId) => {
        dismissedIds.push(alertId ?? '');
      });
      try {
        await page(
          isl,
          `document.querySelector('.isl-menubar-wings.mode-nook-alert .isl-wing-hit')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))`
        );
        await wait(120);
        if (dismissedIds.length !== 1 || !dismissedIds[0] || dismissedIds[0] === '*') {
          throw Error('B4 Island right-click alert capsule (single mode) failed: ' + JSON.stringify(dismissedIds));
        }
        isl.webContents.send('island:changed', { ...islFixtures.alertCapsule, notchRightClickDismiss: 'all' });
        await wait(150);
        await page(
          isl,
          `document.querySelector('.isl-menubar-wings.mode-nook-alert .isl-wing-hit')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))`
        );
        await wait(120);
        if (dismissedIds.length !== 2 || dismissedIds[1] !== '*') {
          throw Error('B4 Island right-click alert capsule (all mode) failed: ' + JSON.stringify(dismissedIds));
        }
      } finally {
        ipcMain.removeHandler('island:dismiss-alert');
        if (origDismissHandler) ipcMain._invokeHandlers.set('island:dismiss-alert', origDismissHandler);
      }

      isl.setSize(440, 740);
      await page(isl, `window.island.setMode('board')`);
      await wait(150);
      isl.webContents.send('island:changed', islFixtures.board);
      await wait(400);
      if (await page(isl, `document.body.textContent.includes('Codex')`)) throw Error('B4 Island board still contains retired CLI');
      if (await page(isl, `document.body.textContent.includes('阶段主线')`)) throw Error('B4 Island board still contains retired 阶段主线');
      if (!(await page(isl, `Boolean(document.querySelector('.isl-review-pill')) && Boolean(document.querySelector('.isl-task-tabs'))`))) {
        throw Error('B4 Island board missing review pill or task tabs');
      }
      if (!(await page(isl, `(() => {
        const btn = document.querySelector('[aria-label^="清除全部通知"]');
        const head = document.querySelector('.isl-board-head');
        if (!btn || btn.disabled || !btn.classList.contains('act') || !head) return false;
        const headRect = head.getBoundingClientRect();
        return [...head.querySelectorAll('button')].every(b => {
          const r = b.getBoundingClientRect();
          return r.left >= headRect.left - 1 && r.right <= headRect.right + 1;
        });
      })()`))) {
        throw Error('B4 Island board clear-all-alerts button missing, disabled, or overflowing header');
      }
      if (!(await page(isl, `(() => {
        const card = document.querySelector('.isl-drop-card.mode-board');
        const tools = document.querySelector('.isl-tools6');
        if (!card || !tools) return false;
        return tools.getBoundingClientRect().bottom <= card.getBoundingClientRect().bottom + 1;
      })()`))) {
        throw Error('B4 Island board quick tools (剪贴板等) clipped below visible card bounds');
      }
      names.push(await save(isl, 'v4-b4-island-board'));

      isl.webContents.send('island:changed', { ...islFixtures.board, noteFailure: { file: 'Scratchpad.md', message: '磁盘空间不足' } });
      await wait(400);
      if (!(await page(isl, `[...document.querySelectorAll('.isl-alert-card')].some(c => c.textContent.includes('便签没保存上') && c.textContent.includes('磁盘空间不足') && c.textContent.includes('去处理'))`))) {
        throw Error('B4 Island board must keep the note failure with a 去处理 action');
      }
      names.push(await save(isl, 'v4-b4-island-board-note-failure'));
      isl.webContents.send('island:changed', islFixtures.board);
      await wait(300);

      // Verify task completion animation (clay checkbox burst + strike-through before committing completion)
      // Observe the short-lived transition in the renderer. A round trip through
      // the background test driver may take longer than the animation itself.
      await page(isl, `new Promise((resolve, reject) => {
        const button = document.querySelector('[aria-label="完成 替换 hermes 与整理工作流"]');
        if (!button || button.disabled) return reject(Error('B4 task completion button not ready'));
        const timeout = setTimeout(() => {
          observer.disconnect();
          reject(Error('B4 task completion animation did not activate'));
        }, 4000);
        const observer = new MutationObserver(() => {
          if (!button.matches('.isl-chk.completing') || !button.closest('.isl-task.completing')) return;
          observer.disconnect();
          clearTimeout(timeout);
          requestAnimationFrame(() => resolve(true));
        });
        observer.observe(button.closest('.isl-task'), { attributes: true, subtree: true, attributeFilter: ['class'] });
        button.click();
      })`);
      global.uiShots.fs.writeFileSync(
        global.uiShots.path.join(global.uiShots.out, 'v4-b4-island-board-task-complete.png'),
        await global.uiShots.frame(isl.webContents)
      );
      names.push('v4-b4-island-board-task-complete');
      await wait(450);
      if (await page(isl, `Boolean(document.querySelector('.isl-task.completing'))`)) {
        throw Error('B4 Island board task completion animation did not settle');
      }
      // Restore full fixture board state and verify overflow list (12 tasks) never crushes or overlaps rows
      const manyTasks = [
        ...islFixtures.board.nookTasks,
        ...Array.from({ length: 8 }, (_, idx) => ({
          id: `overflow-${idx + 1}`,
          title: `长清单校验任务 ${idx + 1}`,
          listId: 'list-general',
          listTitle: '一般性',
          completed: false,
          inFocus: true
        }))
      ];
      isl.webContents.send('island:changed', { ...islFixtures.board, nookTasks: manyTasks, nookTotalCount: manyTasks.filter(t => t.inFocus).length });
      await ready(isl, `(() => {
        const list = document.querySelector('.isl-task-list');
        const rows = [...document.querySelectorAll('.isl-task-wrap')];
        if (!list || rows.length < 10 || list.scrollHeight <= list.clientHeight) return false;
        const rects = rows.map(r => r.getBoundingClientRect());
        return rects.every((r, i) => r.height >= 33 && (i === 0 || r.top >= rects[i - 1].bottom - 0.5));
      })()`);
      // Restore full fixture board state for subsequent tab checks
      isl.webContents.send('island:changed', islFixtures.board);
      await wait(250);

      // Switch to 工具 tab (merged menu bar controls)
      await page(isl, `[...document.querySelectorAll('.isl-board-tab')].find(b => b.textContent.includes('工具'))?.click()`);
      await wait(300);
      if (!(await page(isl, `Boolean(document.querySelector('.isl-tools-pane')) && document.body.textContent.includes('截图与录屏') && document.body.textContent.includes('窗口分屏') && document.body.textContent.includes('贴图管理')`))) {
        throw Error('B4 Island merged tools tab missing expected sections');
      }
      names.push(await save(isl, 'v4-b4-island-board-tools'));

      // Verify in-place two-step quit confirmation arms without quitting on first click
      await page(isl, `document.querySelector('[aria-label="退出 Lasso"]')?.click()`);
      await wait(150);
      if (!(await page(isl, `Boolean(document.querySelector('.isl-quit-armed')) && document.body.textContent.includes('确认退出')`))) {
        throw Error('B4 Island quit button did not arm in-place confirmation');
      }
      // Switch back to 聚焦 tab for remaining focus checks
      await page(isl, `[...document.querySelectorAll('.isl-board-tab')].find(b => b.textContent.includes('聚焦'))?.click()`);
      await wait(250);

      // Switch to 循环 tab and expand routine task notes
      await page(isl, `[...document.querySelectorAll('.isl-task-tab')].find(b => b.textContent.includes('循环'))?.click()`);
      await wait(250);
      await page(isl, `document.querySelector('.isl-task-main')?.click()`);
      await wait(300);
      if (!(await page(isl, `Boolean(document.querySelector('.isl-task-notes'))`))) {
        throw Error('B4 Island board task notes did not expand');
      }
      names.push(await save(isl, 'v4-b4-island-board-routine'));

      // B4 idle pomodoro setup: duration presets, stepper, end-sound toggle
      await page(isl, `window.island.setMode('board')`);
      await wait(200);
      isl.webContents.send('island:changed', islFixtures.boardIdle);
      await wait(350);
      if (!(await page(isl, `Boolean(document.querySelector('.isl-pomo-chip')) && Boolean(document.querySelector('.isl-pomo-stepper')) && Boolean(document.querySelector('[aria-label="关闭结束提示音"]')) && Boolean(document.querySelector('[aria-label="暂无可清除的通知"]')?.disabled)`))) {
        throw Error('B4 Island idle timer missing duration presets, stepper, sound toggle or disabled clear-alerts button');
      }
      names.push(await save(isl, 'v4-b4-island-board-timer'));

      await page(isl, `[...document.querySelectorAll('.isl-pomo-chip')].find(b => b.textContent.trim() === '45m')?.click()`);
      await wait(300);
      if (!(await page(isl, `[...document.querySelectorAll('.isl-pomo-chip')].some(b => b.textContent.trim() === '45m' && b.classList.contains('on')) && document.body.textContent.includes('45m 专注')`))) {
        throw Error('B4 Island focus preset did not apply to selection and start button');
      }

      const stepFocus = (aria, type) => page(isl, `document.querySelector('[aria-label="${aria}"]').dispatchEvent(new PointerEvent('${type}', { bubbles: true }))`);
      await stepFocus('增加专注分钟', 'pointerdown');
      await stepFocus('增加专注分钟', 'pointerup');
      await wait(300);
      if (!(await page(isl, `document.querySelector('.isl-pomo-value').textContent === '46' && document.body.textContent.includes('46m 专注')`))) {
        throw Error('B4 Island focus stepper did not increment');
      }
      await stepFocus('增加专注分钟', 'pointerdown');
      await wait(1200);
      await stepFocus('增加专注分钟', 'pointerup');
      await wait(300);
      const held = await page(isl, `Number(document.querySelector('.isl-pomo-value').textContent)`);
      if (!(held >= 50 && held <= 72)) throw Error('B4 Island focus stepper hold-to-repeat did not run: ' + held);
      if (!(await page(isl, `document.body.textContent.includes(document.querySelector('.isl-pomo-value').textContent + 'm 专注') && ![...document.querySelectorAll('.isl-pomo-chip')].slice(0, 4).some(b => b.classList.contains('on'))`))) {
        throw Error('B4 Island custom focus value not reflected on start button or presets');
      }
      names.push(await save(isl, 'v4-b4-island-board-timer-custom'));
      await stepFocus('减少专注分钟', 'pointerdown');
      await stepFocus('减少专注分钟', 'pointerup');
      await wait(300);
      if (!(await page(isl, `Number(document.querySelector('.isl-pomo-value').textContent) === ${held - 1}`))) {
        throw Error('B4 Island focus stepper did not decrement');
      }

      await page(isl, `document.querySelector('[aria-label="关闭结束提示音"]').click()`);
      await wait(300);
      if (!(await page(isl, `Boolean(document.querySelector('[aria-label="开启结束提示音"]'))`))) {
        throw Error('B4 Island end-sound toggle did not switch off');
      }
      await page(isl, `document.querySelector('[aria-label="开启结束提示音"]').click()`);
      await wait(300);
      await page(isl, `[...document.querySelectorAll('.isl-pomo-chip')].find(b => b.textContent.trim() === '25m')?.click()`);
      await wait(300);
      if (!(await page(isl, `document.querySelector('.isl-pomo-value').textContent === '25'`))) {
        throw Error('B4 Island focus preset did not restore after custom value');
      }
      await page(isl, `window.island.setMode('idle')`);
      await wait(150);
      isl.hide();

      // B5 Dual-Pane Clipboard History (680×480)
      const clipWin = await waitForSurface('clipboard', () => page(find('island'), `window.island.quickAction('open-clipboard')`));
      await ready(clipWin, `Boolean(window.island && document.querySelector('.sw-win'))`);
      clipWin.setSize(680, 480);
      clipWin.setOpacity(1);
      clipWin.showInactive();
      const mWin = find();
      const safariIcon = await page(mWin, `window.desktop.appIcon('com.apple.Safari')`);
      const finderIcon = await page(mWin, `window.desktop.appIcon('com.apple.finder')`);
      const clipThumbId = '11111111-2222-4333-8444-555555555555';
      const clipThumbsDir = path.join(global.uiShots.app.getPath('userData'), 'clipboard-history', 'thumbs');
      fs.mkdirSync(clipThumbsDir, { recursive: true });
      fs.writeFileSync(path.join(clipThumbsDir, `${clipThumbId}.png`), global.uiShots.artImage.toPNG());
      const clipThumbProtocolUrl = `lasso-clip://thumbs/${clipThumbId}.png`;
      const clipPayload = await page(
        clipWin,
        `window.island.getClipboardState().then(b => window.__uiShotsFixtures.clipboardState(b, ${JSON.stringify({ safariIcon, finderIcon, thumbnailDataUrl: clipThumbProtocolUrl })}))`
      );
      clipWin.webContents.send('clipboard-history:changed', clipPayload);
      await wait(350);
      if (!(await page(clipWin, `document.querySelector('.sw-clip-sum')?.textContent.includes('清理时保留')`))) throw Error('B5 Clipboard must show clearable and protected counts');
      if (!(await page(clipWin, `(() => {
        const stars = [...document.querySelectorAll('.sw-crow-star')];
        const fill = el => getComputedStyle(el.querySelector('svg')).getPropertyValue('--sk-accent').trim();
        return stars.some(b => b.classList.contains('on')) && stars.filter(b => !b.classList.contains('on')).every(b => fill(b) === 'transparent');
      })()`))) throw Error('B5 Clipboard unfavorited stars must not carry the clay fill');
      names.push(await save(clipWin, 'v4-b5-clipboard-text'));

      await page(clipWin, `document.querySelector('[aria-label="清空历史"]').click()`);
      await wait(300);
      if (!(await page(clipWin, `Boolean(document.querySelector('[aria-label="确认清空剪贴板历史"]')) && [...document.querySelectorAll('.sw-clip-bar button')].some(b => b.textContent.trim() === '取消')`))) {
        throw Error('B5 Clipboard clear confirmation must offer 取消');
      }
      names.push(await save(clipWin, 'v4-b5-clipboard-clear-confirm'));
      await page(clipWin, `[...document.querySelectorAll('.sw-clip-bar button')].find(b => b.textContent.trim() === '取消').click()`);
      await wait(250);
      if (await page(clipWin, `Boolean(document.querySelector('[aria-label="确认清空剪贴板历史"]'))`)) throw Error('B5 Clipboard 取消 did not leave the confirmation');

      await page(clipWin, `document.querySelectorAll('.sw-crow')[1].click()`);
      await ready(clipWin, `(() => { const img = document.querySelector('.sw-clip-img'); return Boolean(img && img.src.startsWith('lasso-clip://') && img.complete && img.naturalWidth > 0); })()`);
      await wait(150);
      names.push(await save(clipWin, 'v4-b5-clipboard-image'));

      const clipLanPayload = {
        ...clipPayload,
        onlinePeers: [{ deviceId: 'peer-air', deviceName: 'MacBook Air' }],
        entries: clipPayload.entries.map((entry, idx) =>
          idx === 0 ? { ...entry, originDeviceId: 'peer-air', originDeviceName: 'MacBook Air' } : entry
        )
      };
      clipWin.webContents.send('clipboard-history:changed', clipLanPayload);
      await wait(250);
      await page(clipWin, `document.querySelectorAll('.sw-crow')[0]?.click()`);
      await wait(200);
      const clipLanOk = await page(
        clipWin,
        `(() => {
          const originRow = document.querySelector('.sw-crow-origin')?.textContent?.trim() || '';
          const metaText = document.querySelector('.sw-clip-meta')?.textContent || '';
          const sendBtn = document.querySelector('.sw-send-peer-btn');
          const foot = document.querySelector('.sw-clip-foot');
          const hints = document.querySelector('.sw-foot-hints');
          const fr = foot?.getBoundingClientRect();
          const toolsRect = document.querySelector('.sw-foot-tools')?.getBoundingClientRect();
          return (
            originRow.includes('MacBook Air') &&
            metaText.includes('MacBook Air') &&
            Boolean(sendBtn && sendBtn.textContent.includes('发到 MacBook Air') && !sendBtn.disabled) &&
            Boolean(hints && hints.scrollWidth <= hints.clientWidth + 1) &&
            document.documentElement.scrollWidth <= innerWidth &&
            Boolean(fr && toolsRect && toolsRect.right <= fr.right + 1)
          );
        })()`
      );
      if (!clipLanOk) throw Error('v4-b5-clipboard-lan-peer: missing origin badge, send button, or overflowed');
      names.push(await save(clipWin, 'v4-b5-clipboard-lan-peer'));
      clipWin.webContents.send('clipboard-history:changed', clipPayload);
      clipWin.hide();

      // B6 EdgeNotes: formatted content stays editable, including when the window loses focus.
      const notesWin = await waitForSurface('edge-notes', () => page(find('island'), `window.island.quickAction('toggle-notes')`));
      await ready(notesWin, `Boolean(window.island && document.querySelector('.en-stage'))`);
      notesWin.setSize(420, 500);
      notesWin.setOpacity(1);
      notesWin.showInactive();
      const baseNotes = await page(notesWin, `window.island.getNotesState()`);
      const notesPayload = {
        ...baseNotes,
        open: true,
        focused: true,
        pinnedOnTop: true,
        activeFile: 'Scratchpad.md',
        files: ['Scratchpad.md', 'release-v4.md'],
        content:
          '# 今日推进备忘\n\n- [x] 收敛截图工具条为两排紧凑布局\n- [ ] 核对独立设置窗 8 个模块自动保存\n\n- 直接显示 **重点** 和项目符号\n1. 自动续写编号\n2) 保持编辑与排版一致\n\n---\n\n阶段复盘\n---\n检查边界语法与光标移动体验'
      };
      await page(notesWin, `window.island.saveNote('Scratchpad.md', ${JSON.stringify(notesPayload.content)})`);
      notesWin.webContents.send('notes:changed', notesPayload);
      await wait(350);
      if (!(await page(notesWin, `Boolean(document.querySelector('.cm-content[contenteditable="true"]') && document.querySelector('.en-md-heading') && document.querySelector('.en-task-checkbox'))`))) {
        throw Error('B6 EdgeNotes live editor did not render Markdown');
      }
      notesWin.show();
      notesWin.focus();
      await page(notesWin, `document.querySelector('.cm-content').focus()`);
      await wait(150);
      if (!(await page(notesWin, `document.activeElement?.classList.contains('cm-content') && document.querySelector('.en-md-bullet') && !document.querySelector('.en-md-heading').textContent.includes('#')`))) {
        throw Error('B6 EdgeNotes should show formatted Markdown while editing: ' + JSON.stringify(await page(notesWin, `({active: document.activeElement?.className, bullets: document.querySelectorAll('.en-md-bullet').length, heading: document.querySelector('.en-md-heading')?.textContent})`)));
      }
      const notesMdAway = await page(
        notesWin,
        `(() => {
          const orders = [...document.querySelectorAll('.en-md-order')];
          const hrs = [...document.querySelectorAll('.en-md-hr')];
          const h2 = document.querySelector('.en-md-heading.en-md-heading-2');
          const lines = [...document.querySelectorAll('.en-editor .cm-line')].map(el => el.textContent);
          return {
            orders: orders.map(el => el.textContent),
            tabular: orders.every(el => getComputedStyle(el).fontVariantNumeric.includes('tabular-nums')),
            hrCount: hrs.length,
            hrWidth: hrs[0] ? hrs[0].getBoundingClientRect().width : 0,
            h2Text: h2?.textContent || '',
            hasRawRule: lines.some(t => t.trim() === '---')
          };
        })()`
      );
      if (
        notesMdAway.orders.join(',') !== '1.,2)' ||
        !notesMdAway.tabular ||
        notesMdAway.hrCount !== 1 ||
        notesMdAway.hrWidth < 100 ||
        notesMdAway.h2Text !== '阶段复盘' ||
        notesMdAway.hasRawRule
      ) {
        throw Error('B6 EdgeNotes ordered list, horizontal rule, or Setext heading failed rendered-state check: ' + JSON.stringify(notesMdAway));
      }
      names.push(await save(notesWin, 'v4-b6-notes-live'));

      // Interactive cursor tests for HorizontalRule & SetextHeading (enter, leave, arrow navigation, delete, undo)
      const clickAt = async (w, x, y) => {
        w.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
        w.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
        await wait(140);
      };
      const pressKey = async (w, keyCode, modifiers = []) => {
        w.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
        w.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
        await wait(100);
      };

      const hrPt = await page(notesWin, `(() => { const r = document.querySelector('.en-md-hr').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      await clickAt(notesWin, hrPt.x, hrPt.y);
      const hrEntered = await page(
        notesWin,
        `(() => ({ hrCount: document.querySelectorAll('.en-md-hr').length, hasRaw: [...document.querySelectorAll('.en-editor .cm-line')].some(l => l.textContent === '---') }))()`
      );
      if (hrEntered.hrCount !== 0 || !hrEntered.hasRaw) {
        throw Error('B6 EdgeNotes HorizontalRule did not reveal raw --- when cursor entered: ' + JSON.stringify(hrEntered));
      }
      // Backspace on --- edits/invalidates rule; Cmd+Z restores --- cleanly.
      await pressKey(notesWin, 'Right', ['meta']);
      await pressKey(notesWin, 'Backspace');
      if (!(await page(notesWin, `[...document.querySelectorAll('.en-editor .cm-line')].some(l => l.textContent === '--')`))) {
        throw Error('B6 EdgeNotes HorizontalRule Backspace edit did not update raw text');
      }
      await pressKey(notesWin, 'z', ['meta']);
      await wait(120);
      await pressKey(notesWin, 'Up');
      const hrLeft = await page(
        notesWin,
        `(() => ({ hrCount: document.querySelectorAll('.en-md-hr').length, hasRaw: [...document.querySelectorAll('.en-editor .cm-line')].some(l => l.textContent === '---') }))()`
      );
      if (hrLeft.hrCount !== 1 || hrLeft.hasRaw) {
        throw Error('B6 EdgeNotes HorizontalRule did not re-render when cursor left: ' + JSON.stringify(hrLeft));
      }
      // ArrowDown from blank line above enters HorizontalRule and reveals raw ---.
      await pressKey(notesWin, 'Down');
      if (!(await page(notesWin, `document.querySelectorAll('.en-md-hr').length === 0 && [...document.querySelectorAll('.en-editor .cm-line')].some(l => l.textContent === '---')`))) {
        throw Error('B6 EdgeNotes ArrowDown into HorizontalRule did not reveal raw ---');
      }
      await pressKey(notesWin, 'Up');

      const setextPt = await page(notesWin, `(() => { const r = document.querySelector('.en-md-heading.en-md-heading-2').getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; })()`);
      await clickAt(notesWin, setextPt.x, setextPt.y);
      const setextEntered = await page(
        notesWin,
        `(() => {
          const h2 = document.querySelector('.en-md-heading.en-md-heading-2');
          return { h2Text: h2?.textContent || '', nextLine: h2?.nextElementSibling?.textContent || '' };
        })()`
      );
      if (setextEntered.h2Text !== '阶段复盘' || setextEntered.nextLine !== '---') {
        throw Error('B6 EdgeNotes Setext heading did not reveal underline on cursor enter: ' + JSON.stringify(setextEntered));
      }
      names.push(await save(notesWin, 'v4-b6-notes-setext-edit'));

      // ArrowDown onto underline line keeps it visible; ArrowDown past it hides it again.
      await pressKey(notesWin, 'Down');
      if (!(await page(notesWin, `document.querySelector('.en-md-heading.en-md-heading-2')?.nextElementSibling?.textContent === '---'`))) {
        throw Error('B6 EdgeNotes Setext underline disappeared while cursor was on underline line');
      }
      // Edit underline -> turns back into paragraph -> Cmd+Z restores Setext heading cleanly.
      notesWin.webContents.sendInputEvent({ type: 'char', keyCode: 'x' });
      await wait(120);
      if (await page(notesWin, `Boolean(document.querySelector('.en-md-heading.en-md-heading-2'))`)) {
        throw Error('B6 EdgeNotes Setext heading should revert to paragraph when underline is invalidated');
      }
      await pressKey(notesWin, 'z', ['meta']);
      await wait(120);
      if (!(await page(notesWin, `document.querySelector('.en-md-heading.en-md-heading-2')?.nextElementSibling?.textContent === '---'`))) {
        throw Error('B6 EdgeNotes Setext heading did not restore cleanly after undo');
      }
      await pressKey(notesWin, 'Down');
      const setextLeft = await page(
        notesWin,
        `(() => ({
          h2Text: document.querySelector('.en-md-heading.en-md-heading-2')?.textContent || '',
          hasRaw: [...document.querySelectorAll('.en-editor .cm-line')].some(l => l.textContent === '---')
        }))()`
      );
      if (setextLeft.h2Text !== '阶段复盘' || setextLeft.hasRaw) {
        throw Error('B6 EdgeNotes Setext underline did not hide when cursor moved below heading: ' + JSON.stringify(setextLeft));
      }
      // ArrowUp back from line below must reveal underline and allow reaching heading line without getting stuck.
      await pressKey(notesWin, 'Up');
      if (!(await page(notesWin, `document.querySelector('.en-md-heading.en-md-heading-2')?.nextElementSibling?.textContent === '---'`))) {
        throw Error('B6 EdgeNotes Setext underline did not reappear when navigating up from below');
      }
      // With the heading collapsed, clicking right of its text or pressing Up from the longer line below
      // must put the caret on the heading text, never after the hidden underline.
      const setextLines = `(() => {
        const h2 = document.querySelector('.en-md-heading.en-md-heading-2');
        return { h2Text: h2?.textContent || '', nextLine: h2?.nextElementSibling?.textContent || '' };
      })()`;
      const collapseSetext = async () => {
        const pt = await page(notesWin, `(() => { const r = document.querySelector('.en-md-heading.en-md-heading-1').getBoundingClientRect(); return { x: r.left + 12, y: r.top + r.height / 2 }; })()`);
        await clickAt(notesWin, pt.x, pt.y);
        if (await page(notesWin, `[...document.querySelectorAll('.en-editor .cm-line')].some(l => l.textContent === '---')`)) {
          throw Error('B6 EdgeNotes Setext underline should be hidden before the caret-placement checks');
        }
      };
      const typeAndUndo = async (ch, label) => {
        notesWin.webContents.sendInputEvent({ type: 'char', keyCode: ch });
        await wait(140);
        const typed = await page(notesWin, setextLines);
        if (typed.h2Text !== '阶段复盘' + ch || typed.nextLine !== '---') {
          throw Error(`B6 EdgeNotes ${label} must type into the Setext heading text: ` + JSON.stringify(typed));
        }
        await pressKey(notesWin, 'z', ['meta']);
        await wait(120);
      };
      await collapseSetext();
      const headingEnd = await page(notesWin, `(() => {
        const h2 = document.querySelector('.en-md-heading.en-md-heading-2');
        const range = document.createRange();
        range.selectNodeContents(h2);
        const r = range.getBoundingClientRect();
        return { x: r.right + 6, y: r.top + r.height / 2 };
      })()`);
      await clickAt(notesWin, headingEnd.x, headingEnd.y);
      await typeAndUndo('x', 'clicking right of a collapsed heading');
      await collapseSetext();
      const bodyEnd = await page(notesWin, `(() => {
        const line = [...document.querySelectorAll('.en-editor .cm-line')].find(l => l.textContent === '检查边界语法与光标移动体验');
        const range = document.createRange();
        range.selectNodeContents(line);
        const r = range.getBoundingClientRect();
        return { x: r.right + 2, y: r.top + r.height / 2 };
      })()`);
      await clickAt(notesWin, bodyEnd.x, bodyEnd.y);
      await pressKey(notesWin, 'Up');
      await typeAndUndo('y', 'ArrowUp from the longer line below a collapsed heading');
      // Return cursor to top line for remaining tests and confirm raw Markdown on disk is unchanged.
      const topPt = await page(notesWin, `(() => { const r = document.querySelector('.en-md-heading.en-md-heading-1').getBoundingClientRect(); return { x: r.left + 12, y: r.top + r.height / 2 }; })()`);
      await clickAt(notesWin, topPt.x, topPt.y);
      await ready(notesWin, `document.querySelector('.en-saved')?.textContent?.includes('已保存')`);
      if (fs.readFileSync(path.join(baseNotes.notesDir, 'Scratchpad.md'), 'utf8') !== notesPayload.content) {
        throw Error('B6 EdgeNotes live Markdown rendering must not alter saved plain Markdown on disk');
      }

      // Edits another app makes to the open note are picked up, and the next keystroke saves on top of them.
      const scratchPath = path.join(baseNotes.notesDir, 'Scratchpad.md');
      const diskHas = async (predicate, label) => {
        for (let pass = 0; pass < 60; pass++) {
          if (predicate(fs.readFileSync(scratchPath, 'utf8'))) return;
          await wait(60);
        }
        throw Error(label + ': ' + JSON.stringify(fs.readFileSync(scratchPath, 'utf8')));
      };
      const externalContent = notesPayload.content + '\n\n外部编辑器追加的段落';
      fs.writeFileSync(scratchPath, externalContent);
      await ready(notesWin, `document.querySelector('.cm-content')?.textContent?.includes('外部编辑器追加的段落')`);
      notesWin.webContents.sendInputEvent({ type: 'char', keyCode: 'x' });
      await diskHas(text => text.length === externalContent.length + 1 && text.endsWith('外部编辑器追加的段落'), 'B6 EdgeNotes must keep an external edit when saving the next keystroke');

      // Rich HTML pastes as Markdown; code copied from an editor (styled spans only) stays literal.
      await pressKey(notesWin, 'Down', ['meta']);
      await pressKey(notesWin, 'Enter');
      await pressKey(notesWin, 'Enter');
      const pasteHtml = (plain, html) => page(notesWin, `(() => {
        const data = new DataTransfer();
        data.setData('text/plain', ${JSON.stringify(plain)});
        data.setData('text/html', ${JSON.stringify(html)});
        document.querySelector('.en-editor .cm-content').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      })()`);
      await pasteHtml('会议要点\n第一项\n粗体 文档', '<h2>会议要点</h2><ol><li>第一项</li></ol><p><strong>粗体</strong> <a href="https://example.com/doc">文档</a></p>');
      await diskHas(text => text.includes('## 会议要点') && /1\.\s+第一项/.test(text) && text.includes('**粗体** [文档](https://example.com/doc)'), 'B6 EdgeNotes rich HTML paste must become Markdown');
      await pressKey(notesWin, 'Enter');
      await pasteHtml('my_var = a*b', '<meta charset="utf-8"><div style="font-family: Menlo"><div><span>my_var = a*b</span></div></div>');
      await diskHas(text => text.trimEnd().endsWith('my_var = a*b'), 'B6 EdgeNotes code pasted from an editor must stay literal');
      fs.writeFileSync(scratchPath, notesPayload.content);
      await ready(notesWin, `!document.querySelector('.cm-content')?.textContent?.includes('外部编辑器追加的段落')`);

      // A failed note write retains its draft through hide/reopen and retries with a fresh IPC request.
      const failedNoteContent = notesPayload.content + '\n\n保存失败后仍保留的草稿';
      const noteWriteBlocker = path.join(baseNotes.notesDir, 'Scratchpad.md.tmp');
      fs.mkdirSync(noteWriteBlocker);
      try {
        const failed = await page(notesWin, `window.island.saveNote('Scratchpad.md', ${JSON.stringify(failedNoteContent)}).then(() => false, () => true)`);
        if (!failed) throw Error('B6 note write failure fixture did not fail');
        await ready(notesWin, `Boolean(document.querySelector('button[aria-label="重试保存便签"]'))`);
        await page(notesWin, `document.querySelector('button[aria-label="重试保存便签"]').click()`);
        await ready(notesWin, `document.querySelector('.en-saved')?.textContent?.includes('保存失败')`);
        if (!(await page(notesWin, `(() => {
          const panel = document.querySelector('.en-save-error');
          return Boolean(panel && panel.textContent.includes('草稿还在') && [...panel.querySelectorAll('button')].some(b => b.textContent.includes('复制草稿')));
        })()`))) throw Error('B6 Note save failure must show the reason with retry and copy draft in place');
        names.push(await save(notesWin, 'v4-b6-notes-save-error'));
        await page(notesWin, `window.island.setNotesOpen(false); window.island.setNotesOpen(true)`);
        await ready(notesWin, `document.querySelector('.cm-content')?.textContent?.includes('保存失败后仍保留的草稿')`);
        const unsaved = await page(notesWin, `window.island.getNotesState()`);
        if (unsaved.content !== failedNoteContent || !unsaved.unsavedFiles?.includes('Scratchpad.md')) throw Error('B6 failed note draft was lost after reopen');
      } finally {
        fs.rmdirSync(noteWriteBlocker);
      }
      await page(notesWin, `document.querySelector('button[aria-label="重试保存便签"]').click()`);
      await ready(notesWin, `document.querySelector('.en-saved')?.textContent?.includes('已保存') && !document.querySelector('button[aria-label="重试保存便签"]')`);
      if (fs.readFileSync(path.join(baseNotes.notesDir, 'Scratchpad.md'), 'utf8') !== failedNoteContent) throw Error('B6 retry did not persist the retained draft');
      await page(notesWin, `window.island.saveNote('Scratchpad.md', ${JSON.stringify(notesPayload.content)})`);
      notesWin.webContents.send('notes:changed', { ...notesPayload, focused: false });
      await wait(250);
      if (!(await page(notesWin, `Boolean(document.querySelector('.cm-content[contenteditable="true"]'))`))) {
        throw Error('B6 EdgeNotes editor disappeared when focused=false');
      }
      names.push(await save(notesWin, 'v4-b6-notes-blurred'));

      // B6 EdgeNotes image paste/render + hover toolbar + lightbox
      const pngBytes = Array.from(global.uiShots.artImage.toPNG());
      const savedImg = await page(
        notesWin,
        `window.island.saveNoteImage({ bytes: new Uint8Array(${JSON.stringify(pngBytes)}), name: 'landscape.png', mimeType: 'image/png' })`
      );
      if (!savedImg?.relativePath?.startsWith('assets/')) {
        throw Error('B6 EdgeNotes saveNoteImage did not return assets/ path: ' + JSON.stringify(savedImg));
      }
      const imageNoteContent = `# 界面配色参考\n\n- 暖白纸面搭配陶土色强调\n![暖白纸面与陶土日落](${savedImg.relativePath})\n\n继续记录后续修改意见…`;
      await page(notesWin, `window.island.saveNote('Scratchpad.md', ${JSON.stringify(imageNoteContent)})`);
      notesWin.webContents.send('notes:changed', { ...notesPayload, focused: true, content: imageNoteContent });
      await ready(notesWin, `(() => { const img = document.querySelector('.en-img-frame img'); return Boolean(img && img.complete && img.naturalWidth > 0); })()`);
      if (!(await page(notesWin, `(() => { const f = document.querySelector('.en-foot'); const fr = f?.getBoundingClientRect(); return Boolean(f?.textContent?.includes('1 图') && [...f.children].every(el => { const r = el.getBoundingClientRect(); return r.height <= 24 && r.right <= fr.right + 1; })); })()`))) {
        throw Error('B6 EdgeNotes footer should display image count on a single line without clipping');
      }
      const cardRect = await page(notesWin, `(() => { const r = document.querySelector('.en-img-card').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      await global.uiShots.move(notesWin, cardRect.x, cardRect.y);
      await wait(200);
      names.push(await save(notesWin, 'v4-b6-notes-image'));
      await page(notesWin, `document.querySelector('.en-img-frame').click()`);
      await ready(notesWin, `(() => { const img = document.querySelector('.en-lightbox-stage img'); return Boolean(img && img.complete && img.naturalWidth > 0); })()`);
      await wait(150);
      names.push(await save(notesWin, 'v4-b6-notes-lightbox'));
      await page(notesWin, `document.querySelector('.en-lightbox-btn[aria-label="复制图片"]').click()`);
      await ready(notesWin, `document.querySelector('.en-lightbox-btn[aria-label="复制图片"]')?.textContent?.includes('已复制')`);
      await page(notesWin, `document.querySelector('.en-lightbox-close').click()`);
      await ready(notesWin, `!document.querySelector('.en-lightbox')`);
      await page(notesWin, `document.querySelector('.en-img-bar button[aria-label="删除图片"]').click()`);
      await ready(notesWin, `!document.querySelector('.en-img-card') && !document.querySelector('.en-foot')?.textContent?.includes('图')`);
      await ready(notesWin, `document.querySelector('.en-saved')?.textContent?.includes('已保存')`);

      // B6 EdgeNotes standard Markdown list behavior check (#3): bare '-' stays literal, '- ' turns into bullet
      await page(notesWin, `window.island.saveNote('Scratchpad.md', '-\\n')`);
      await ready(notesWin, `document.querySelector('.cm-content')?.textContent?.trim() === '-'`);
      if (await page(notesWin, `document.querySelectorAll('.en-md-bullet').length !== 0`)) {
        throw Error('B6 EdgeNotes bare "-" should stay literal in standard Markdown mode');
      }
      // B6 EdgeNotes boundary check (#27): tight --- is Setext H2 (not HR), fenced code ignores ---/1., non-rules stay literal
      const edgeCaseMd = '一级标题\n===\n\n紧贴文字\n---\n\n-- \n- - x\n\n```\n---\n1. 代码里的列表\n```\n\n***\n\n___\n\n末尾行';
      await page(notesWin, `window.island.saveNote('Scratchpad.md', ${JSON.stringify(edgeCaseMd)})`);
      await ready(notesWin, `document.querySelector('.cm-content')?.textContent?.includes('末尾行')`);
      await page(
        notesWin,
        `(() => {
          const lines = [...document.querySelectorAll('.en-editor .cm-line')];
          const last = lines[lines.length - 1];
          if (!last) return;
          const range = document.createRange();
          range.selectNodeContents(last);
          range.collapse(false);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        })()`
      );
      await wait(160);
      const edgeCheck = await page(
        notesWin,
        `(() => {
          const h1 = document.querySelector('.en-md-heading.en-md-heading-1');
          const h2 = document.querySelector('.en-md-heading.en-md-heading-2');
          const codeLines = [...document.querySelectorAll('.en-md-code-line')].map(el => el.textContent);
          const visibleLines = [...document.querySelectorAll('.en-editor .cm-line')].map(el => el.textContent);
          return {
            h1Text: h1?.textContent || '',
            h2Text: h2?.textContent || '',
            hrCount: document.querySelectorAll('.en-md-hr').length,
            orderCount: document.querySelectorAll('.en-md-order').length,
            codeLines,
            hasHiddenSetextEquals: visibleLines.some(t => t === '==='),
            hasDashDash: visibleLines.some(t => t === '-- '),
            hasRawStarsOrUnderscores: visibleLines.some(t => t === '***' || t === '___')
          };
        })()`
      );
      if (
        edgeCheck.h1Text !== '一级标题' ||
        edgeCheck.h2Text !== '紧贴文字' ||
        edgeCheck.hrCount !== 2 ||
        edgeCheck.orderCount !== 0 ||
        !edgeCheck.codeLines.includes('---') ||
        !edgeCheck.codeLines.includes('1. 代码里的列表') ||
        edgeCheck.hasHiddenSetextEquals ||
        !edgeCheck.hasDashDash ||
        edgeCheck.hasRawStarsOrUnderscores
      ) {
        throw Error('B6 EdgeNotes Markdown boundary check failed: ' + JSON.stringify(edgeCheck));
      }
      // Preserved ordered-list Enter continuation: Enter at end of "2. 乙" adds "3. ", Enter on empty "3. " exits list.
      notesWin.focus();
      await page(notesWin, `window.island.saveNote('Scratchpad.md', '1. 甲\\n2. 乙')`);
      await ready(notesWin, `document.querySelector('.cm-content')?.textContent?.includes('2. 乙')`);
      const secondOrderPt = await page(notesWin, `(() => { const lines = [...document.querySelectorAll('.en-editor .cm-line')]; const r = lines[1].getBoundingClientRect(); return { x: r.right - 4, y: r.top + r.height / 2 }; })()`);
      await clickAt(notesWin, secondOrderPt.x, secondOrderPt.y);
      await pressKey(notesWin, 'Return');
      const afterFirstEnter = await page(notesWin, `[...document.querySelectorAll('.en-editor .cm-line')].map(l => l.textContent)`);
      if (afterFirstEnter.length !== 3 || afterFirstEnter[2] !== '3. ') {
        throw Error('B6 EdgeNotes ordered list Enter did not continue with "3. ": ' + JSON.stringify(afterFirstEnter));
      }
      await pressKey(notesWin, 'Return');
      const afterSecondEnter = await page(notesWin, `[...document.querySelectorAll('.en-editor .cm-line')].map(l => l.textContent)`);
      if (afterSecondEnter.length !== 3 || afterSecondEnter[2] !== '') {
        throw Error('B6 EdgeNotes Enter on empty "3. " did not exit ordered list: ' + JSON.stringify(afterSecondEnter));
      }
      await ready(notesWin, `document.querySelector('.en-saved')?.textContent?.includes('已保存')`);
      // B6 EdgeNotes long content scrolling check (#6)
      const longLines = ['# 超长便签滚动验证', '', ...Array.from({ length: 64 }, (_, i) => `- 第 ${i + 1} 条记录：用于验证便签内容超出窗口高度后可顺畅上下滚动`)].join('\n');
      await page(notesWin, `window.island.saveNote('Scratchpad.md', ${JSON.stringify(longLines)})`);
      await ready(notesWin, `document.querySelector('.cm-content')?.textContent?.includes('第 1 条记录') && document.querySelectorAll('.en-md-bullet').length > 0`);
      const scrollCheck = await page(
        notesWin,
        `(() => {
          const scroller = document.querySelector('.en-editor .cm-scroller');
          if (!scroller) return { ok: false, reason: 'missing scroller' };
          const before = { clientHeight: scroller.clientHeight, scrollHeight: scroller.scrollHeight, scrollTop: scroller.scrollTop };
          scroller.scrollTop = 320;
          const afterTop = scroller.scrollTop;
          scroller.scrollTop = 0;
          return { ok: before.scrollHeight > before.clientHeight + 100 && afterTop >= 200, before, afterTop };
        })()`
      );
      if (!scrollCheck.ok) {
        throw Error('B6 EdgeNotes long note failed to scroll: ' + JSON.stringify(scrollCheck));
      }

      // B6 EdgeNotes dropdown picker & inline rename (#2): menu items must be non-draggable and switch/rename notes cleanly.
      await page(notesWin, `window.island.createNote('release-v4')`);
      await ready(notesWin, `document.querySelector('.en-switch')?.textContent?.includes('release-v4.md')`);
      await page(notesWin, `window.island.saveNote('release-v4.md', '# release-v4\\n\\n第二篇笔记内容')`);
      await page(notesWin, `document.querySelector('.en-switch').click()`);
      await ready(notesWin, `Boolean(document.querySelector('.en-menu .en-mi'))`);
      names.push(await save(notesWin, 'v4-b6-notes-menu'));
      if (!(await page(notesWin, `(() => {
        const menu = document.querySelector('.en-menu');
        const items = [...document.querySelectorAll('.en-menu-list .en-mi')];
        return Boolean(menu && items.length >= 2 && getComputedStyle(menu).webkitAppRegion === 'no-drag' && items.every(el => getComputedStyle(el).webkitAppRegion === 'no-drag'));
      })()`))) {
        throw Error('B6 EdgeNotes dropdown items must have -webkit-app-region: no-drag so clicks are not swallowed by window drag');
      }
      // Inline rename release-v4.md -> release-v5.md (filename only, body unchanged)
      await page(notesWin, `document.querySelector('button[aria-label="重命名 release-v4.md"]').click()`);
      await ready(notesWin, `Boolean(document.querySelector('.en-mi-edit input'))`);
      names.push(await save(notesWin, 'v4-b6-notes-rename'));
      await page(notesWin, `document.querySelector('.en-mi-edit button[aria-label="取消重命名"]').click()`);
      await ready(notesWin, `!document.querySelector('.en-mi-edit')`);
      const renameRes = await page(notesWin, `window.island.renameNote('release-v4.md', 'release-v5')`);
      if (renameRes.error || renameRes.state?.activeFile !== 'release-v5.md' || !renameRes.state?.content?.startsWith('# release-v4')) {
        throw Error('B6 EdgeNotes renameNote failed: ' + JSON.stringify(renameRes));
      }
      const scratchRenameErr = await page(notesWin, `window.island.renameNote('Scratchpad.md', 'Other')`);
      if (!scratchRenameErr.error) {
        throw Error('B6 EdgeNotes should reject renaming Scratchpad.md');
      }
      await ready(notesWin, `[...document.querySelectorAll('.en-menu-list .en-mi')].some(el => el.textContent.includes('release-v5.md'))`);
      await page(notesWin, `[...document.querySelectorAll('.en-menu-list .en-mi')].find(el => el.textContent.includes('Scratchpad.md')).click()`);
      await ready(notesWin, `!document.querySelector('.en-menu') && document.querySelector('.en-switch')?.textContent?.includes('Scratchpad.md')`);
      await page(notesWin, `document.querySelector('.en-switch').click()`);
      await ready(notesWin, `Boolean(document.querySelector('.en-menu .en-mi'))`);
      await page(notesWin, `[...document.querySelectorAll('.en-menu-list .en-mi')].find(el => el.textContent.includes('release-v5.md')).click()`);
      await ready(notesWin, `!document.querySelector('.en-menu') && document.querySelector('.en-switch')?.textContent?.includes('release-v5.md') && document.querySelector('.cm-content')?.textContent?.includes('第二篇笔记内容')`);
      notesWin.hide();

      // B7 Finder Action Panel (400px Ink)
      const finderWin = await waitForSurface('finder-panel', () => page(find('island'), `window.island.quickAction('open-finder-panel')`));
      await ready(finderWin, `Boolean(window.island && document.querySelector('.fp-stage'))`);
      finderWin.setSize(416, 600);
      finderWin.setOpacity(1);
      finderWin.showInactive();
      const baseFinder = await page(finderWin, `window.island.getFinderState()`);
      finderWin.webContents.send('finder:changed', {
        ...baseFinder,
        folder: '/Users/demo/Projects/lasso',
        selection: ['/Users/demo/Projects/lasso/docs/design/v4/preview.png'],
        hasImageSelection: true,
        cutPaths: ['/Users/demo/Downloads/sketch-notes.md', '/Users/demo/Downloads/diagram.png'],
        terminal: 'Ghostty',
        editor: 'Cursor',
        moveTargets: [
          { id: 'dir-notes', label: 'LassoNotes', path: '~/Documents/LassoNotes', kind: 'common' },
          { id: 'repo-lasso', label: 'Personal / lasso', path: '~/Developer/Repos/Personal/lasso', kind: 'repo' },
          { id: 'wt-v4', label: 'lasso · v4-overhaul', path: '~/Developer/Repos/Personal/lasso.worktrees/v4-overhaul', kind: 'worktree' }
        ]
      });
      await wait(350);
      const hasAskAi = await page(finderWin, `document.body.textContent.includes('发给 AI') && Boolean(document.querySelector('.fp-cutbar'))`);
      if (!hasAskAi) throw Error('B7 FinderPanel missing 发给 AI or cutbar');
      names.push(await save(finderWin, 'v4-b7-finder-panel'));
      finderWin.hide();

      return names;
    }))
  );

  /* ═══════════════ B8: Screenshot, Editor, Recording, Pin & QuickImage ═══════════════ */
  saved.push(
    ...(await main(async () => {
      const { find, page, wait, ready, move, save, ipcMain, BrowserWindow, path, fixtures, artImage, artDataUrl } = global.uiShots;
      const names = [];
      const m = find();

      // B8A & B8B/C: Screenshot RegionControls + 2-Row Ink Editor
      const W = 980,
        H = 580;
      const sel = { x: 180, y: 68, width: 620, height: 320 };
      const shellSettings = (await page(m, 'window.desktop.getState()')).settings;
      const shell = find('screenshot');
      if (shell) {
        throw Error('B8 editor must not prewarm a hidden window before capture starts');
      }
      const fullArt = artImage.resize({ width: W, height: H }).toDataURL();
      const shotState = {
        id: 'v4-shot-1',
        editId: 'v4-edit-1',
        phase: 'result',
        presentation: 'inline',
        mode: 'area',
        origin: 'screen',
        width: W,
        height: H,
        pixelWidth: W,
        pixelHeight: H,
        pixelScale: { x: 1, y: 1 },
        backdrop: fullArt,
        image: fullArt,
        imageCrop: { x: 0, y: 0, width: W, height: H },
        selection: sel,
        placement: sel,
        editableRegion: {
          display: { id: 1, bounds: { x: 0, y: 0, width: W, height: H }, scaleFactor: 1 },
          sourceSize: { width: W, height: H },
          initialCrop: sel,
          currentCrop: sel,
          ratio: null
        },
        candidates: [],
        saveFormat: 'png',
        screenshotSettings: shellSettings.screenshot,
        annotationMemory: shellSettings.screenshot.annotationMemory,
        editorShortcuts: shellSettings.editorShortcuts,
        mouseActions: shellSettings.mouseActions,
        toolbarTools: shellSettings.toolbarTools,
        regionPresets: [
          { id: 'p-16-9', name: '已保存', width: 1280, height: 720, ratio: 16 / 9, delay: 0 },
          { id: 'p-cover', name: '公众号头图', width: 900, height: 383, ratio: null, delay: 0 }
        ],
        presets: (await page(m, 'window.desktop.getState()')).presets
      };

      ipcMain.removeHandler('ui-shots:state');
      ipcMain.handle('ui-shots:state', () => shotState);
      ipcMain.removeHandler('ui-shots:pixels');
      ipcMain.handle('ui-shots:pixels', (_e, id) => {
        const img = id === 'fixture-retina'
          ? artImage.resize({ width: sel.width * 2, height: sel.height * 2 })
          : global.uiShots.nativeImage.createFromDataURL(id === 'fixture-backdrop' ? shotState.backdrop : shotState.image);
        const size = img.getSize();
        const data = img.toBitmap();
        for (let i = 0; i < data.length; i += 4) {
          const b = data[i],
            r = data[i + 2];
          data[i] = r;
          data[i + 2] = b;
        }
        return { ...size, data };
      });
      ipcMain.removeHandler('ui-shots:recognize');
      ipcMain.handle('ui-shots:recognize', (_e, req) => ({
        id: req.id,
        revision: req.revision,
        lines: [
          {
            x: 60,
            y: 60,
            width: 280,
            height: 28,
            text: '纸上的套索 · 截图选中文字直达翻译与 AI',
            confidence: 0.98,
            glyphs: [...'纸上的套索 · 截图选中文字直达翻译与 AI'].map((ch, idx) => ({
              x: 60 + idx * 13,
              y: 60,
              width: 13,
              height: 28,
              text: ch
            }))
          }
        ]
      }));
      ipcMain.removeHandler('ui-shots:screenshot-action');
      ipcMain.handle('ui-shots:screenshot-action', () => ({ error: null }));
      ipcMain.removeHandler('ui-shots:export');
      ipcMain.handle('ui-shots:export', () => ({ error: null }));
      ipcMain.removeHandler('ui-shots:region');
      ipcMain.handle('ui-shots:region', () => {});

      const sw = new BrowserWindow({
        x: 60,
        y: 60,
        width: W,
        height: H,
        frame: false,
        show: true,
        backgroundColor: '#222222',
        webPreferences: { preload: path.join(fixtures, 'screenshot-preload.cjs'), contextIsolation: true, sandbox: true }
      });
      await sw.loadFile(path.join(process.cwd(), 'dist/renderer/index.html'), { query: { surface: 'screenshot' } });
      await ready(sw, `Boolean(document.querySelector('.ed-primary'))`);
      await wait(450);

      // Open RegionControls preset menu for B8A shot
      await page(sw, `document.querySelector('button[aria-label="比例与固定尺寸预设"]')?.click()`);
      await wait(250);
      names.push(await save(sw, 'v4-b8a-region-controls'));
      await page(sw, `document.querySelector('button[aria-label="比例与固定尺寸预设"]')?.click()`);
      await wait(200);

      // B8B: Switch to clean confirmed selection (2-row compact editor)
      sw.webContents.send('ui-shots:changed', { ...shotState, editId: 'v4-edit-2', annotationMemory: { ...shotState.annotationMemory, lastTool: 'rectangle' }, editableRegion: undefined, imageFrame: 'fixture-image', backdropFrame: 'fixture-backdrop' });
      await ready(sw, `Boolean(document.querySelector('.cap-size'))`);
      await wait(350);
      if (!(await page(sw, `(() => {
        const out = document.querySelector('[role="toolbar"][aria-label="输出"]');
        const first = out?.querySelector('button');
        return Boolean(document.querySelector('.editor-text-layer.enabled') && first?.textContent.includes('复制') && !document.querySelector('[role="toolbar"][aria-label="标注工具"]') && document.querySelector('[aria-label="标注工具"][aria-expanded="false"]'));
      })()`))) throw Error('B8B Editor must lead with 复制 and keep annotation tools folded');
      names.push(await save(sw, 'v4-b8b-editor'));

      // Open "问 AI ▾" direct preset menu
      await page(sw, `[...document.querySelectorAll('.ed-bar button')].find(b => b.textContent.includes('问 AI'))?.click()`);
      await wait(300);
      names.push(await save(sw, 'v4-b8b-editor-ask-ai'));

      // Open 标注, then "更多特效 ▾" menu
      await page(sw, `document.querySelector('[aria-label="问 AI"]')?.click()`);
      await page(sw, `document.querySelector('button[aria-label="标注工具"]')?.click()`);
      await wait(300);
      if (!(await page(sw, `Boolean(document.querySelector('[role="toolbar"][aria-label="标注工具"]'))`))) throw Error('B8B Editor 标注 did not open the annotation tools');
      names.push(await save(sw, 'v4-b8b-editor-annotate'));
      await page(sw, `[...document.querySelectorAll('.ed-bar button')].find(b => b.textContent.includes('更多特效'))?.click()`);
      await wait(300);
      names.push(await save(sw, 'v4-b8c-editor-effects'));
      await page(sw, `[...document.querySelectorAll('.ed-bar button')].find(b => b.textContent.includes('更多特效'))?.click()`);
      await wait(200);

      // Return from a remembered drawing tool through the local OCR menu.
      await ready(sw, `Boolean(document.querySelector('[aria-label="矩形"][aria-pressed="true"]'))`);
      await ready(sw, `Boolean(document.querySelector('.editor-text-line'))`);
      await page(sw, `document.querySelector('[aria-label="文字识别与智能提取"]').click()`);
      await wait(300);
      if (!(await page(sw, `(() => {
        const menu = document.querySelector('.ed-recognize-menu');
        const bounds = menu.getBoundingClientRect();
        return bounds.top >= 0 && bounds.bottom <= innerHeight && bounds.left >= 0 && bounds.right <= innerWidth &&
          ['复制全部文字', '图上拖选文字'].every(label => [...menu.querySelectorAll('button')].some(b => b.textContent === label && !b.disabled));
      })()`))) throw Error('B8B local OCR actions must be visible and enabled');
      names.push(await save(sw, 'v4-b8b-editor-recognize'));
      const localAction = label => page(sw, `[...document.querySelectorAll('.ed-recognize-menu button')].find(b => b.textContent === '${label}').click()`);
      await localAction('复制全部文字');
      await ready(sw, `window.screenshot.copiedText() === document.querySelector('.editor-text-line').textContent && !document.querySelector('.ed-recognize-menu') &&
        document.querySelector('.ed-toast-success')?.textContent === '已复制全部识别文字'`);
      names.push(await save(sw, 'v4-b8b-editor-copied'));
      await ready(sw, `!document.querySelector('.ed-toast-success')`);
      await page(sw, `document.querySelector('[aria-label="文字识别与智能提取"]').click()`);
      await ready(sw, `Boolean(document.querySelector('.ed-recognize-menu'))`);
      await localAction('图上拖选文字');
      await ready(sw, `Boolean(document.querySelector('.editor-text-layer.enabled')) && !document.querySelector('.ed-recognize-menu')`);

      // Select OCR text on canvas to verify floating OCR action bar
      await ready(sw, `Boolean(document.querySelector('.editor-text-line'))`);
      await page(
        sw,
        `(() => {
          const line = document.querySelector('.editor-text-line');
          const range = document.createRange();
          range.selectNodeContents(line);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          document.dispatchEvent(new Event('selectionchange'));
        })()`
      );
      await wait(300);
      if (!(await page(sw, `Boolean(document.querySelector('.ed-ocr-bar'))`))) {
        throw Error('B8B Editor OCR selection action bar did not appear');
      }
      names.push(await save(sw, 'v4-b8b-editor-ocr-bar'));
      await page(sw, `document.querySelector('.ed-ocr-bar .ed-menu-anchor > button').click()`);
      await wait(150);
      await page(sw, `document.querySelector('.ed-ocr-ai-menu [role="menuitem"]').click()`);
      await wait(150);
      if (!(await page(sw, `/发送 .+ 字及预设提示到 .+/.test(document.querySelector('.ed-ocr-ai-menu')?.innerText)`))) {
        throw Error('OCR selection must show the recipient before sending');
      }
      names.push(await save(sw, 'v4-b8b-editor-ocr-confirm'));
      // A 2x canvas near its lower right previously positioned the IME outside the viewport.
      sw.webContents.send('ui-shots:changed', {
        ...shotState, editId: 'v4-retina', editableRegion: undefined, imageFrame: 'fixture-retina', backdropFrame: 'fixture-backdrop',
        imageCrop: { x: 0, y: 0, width: sel.width * 2, height: sel.height * 2 }, pixelScale: { x: 2, y: 2 }
      });
      await ready(sw, `window.screenshot.checkpoint()?.zoom === 0.5`);
      await page(sw, `document.querySelector('button[aria-label="标注工具"]').click()`);
      await ready(sw, `Boolean(document.querySelector('[aria-label="文字 · 点击添加"]'))`);
      await page(sw, `document.querySelector('[aria-label="文字 · 点击添加"]').click()`);
      const clickCanvas = async (x, y) => {
        for (const type of ['mouseDown', 'mouseUp']) sw.webContents.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
        await wait(120);
      };
      const textX = sel.x + sel.width - 32, textY = sel.y + sel.height - 32;
      await clickCanvas(textX, textY);
      await ready(sw, `Boolean(document.querySelector('textarea[data-fabric]'))`);
      if (!(await page(sw, `(() => {
        const input = document.querySelector('textarea[data-fabric]');
        const r = input.getBoundingClientRect(), root = document.documentElement;
        return !input.value && root.scrollWidth <= innerWidth && root.scrollHeight <= innerHeight &&
          Math.abs(r.x - ${textX}) < 4 && Math.abs(r.y - ${textY}) < 32 && r.x < innerWidth && r.y < innerHeight;
      })()`))) throw Error('B8B empty text input overflowed the 2x editor');
      await clickCanvas(sel.x + 100, sel.y + 100);
      if (!(await page(sw, `(() => {
        const saved = window.screenshot.checkpoint(), canvas = document.querySelector('.lower-canvas');
        return !document.querySelector('textarea[data-fabric]') && saved?.history.length === 1 &&
          JSON.parse(saved.history[saved.cursor]).objects.length === 0 &&
          !canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some(value => value);
      })()`))) throw Error('B8B empty text left a mark or history entry');
      await clickCanvas(sel.x + 100, sel.y + 100);
      await sw.webContents.insertText('标注 Lasso');
      await clickCanvas(sel.x + 300, sel.y + 100);
      if (!(await page(sw, `(() => {
        const saved = window.screenshot.checkpoint();
        return saved?.cursor === 1 && JSON.parse(saved.history[1]).objects[0]?.text === '标注 Lasso';
      })()`))) throw Error('B8B text was not committed with one blank click');
      await page(sw, `document.querySelector('[aria-label="撤销"]').click()`);
      await ready(sw, `window.screenshot.checkpoint()?.cursor === 0`);

      // Drawing inside a hollow shape creates a second mark. Dragging its edge moves it.
      const dragCanvas = async (x, y, toX, toY) => {
        sw.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        sw.webContents.sendInputEvent({ type: 'mouseMove', x: toX, y: toY, modifiers: ['leftButtonDown'] });
        sw.webContents.sendInputEvent({ type: 'mouseUp', x: toX, y: toY, button: 'left', clickCount: 1 });
        await wait(120);
      };
      const marks = async () => {
        const saved = await page(sw, 'window.screenshot.checkpoint()');
        return JSON.parse(saved.history[saved.cursor]).objects;
      };
      await page(sw, `document.querySelector('[aria-label="矩形"]').click()`);
      await dragCanvas(260, 120, 610, 290);
      await dragCanvas(320, 170, 460, 240);
      const beforeMove = await marks();
      if (beforeMove.length !== 2) throw Error('B8B hollow rectangle blocked drawing inside it');
      await dragCanvas(360, 120, 380, 120);
      const afterMove = await marks();
      if (afterMove.length !== 2 || afterMove[0].left <= beforeMove[0].left) throw Error('B8B rectangle edge did not move in drawing mode');
      await ready(sw, `Boolean(document.querySelector('.editor-text-line'))`);
      const revision = await page(sw, 'window.screenshot.checkpoint().revision');
      await clickCanvas(360, 170);
      await clickCanvas(700, 180);
      if (revision !== await page(sw, 'window.screenshot.checkpoint().revision')) throw Error('B8B selection or blank click invalidated OCR');
      await page(sw, `document.querySelector('[aria-label="文字识别与智能提取"]').click()`);
      await ready(sw, `Boolean(document.querySelector('.ed-recognize-menu'))`);
      await localAction('重新识别文字');
      await ready(sw, `Boolean(document.querySelector('.editor-text-layer.enabled .editor-text-line'))`);
      const windowsRect = {
        id: 'windows-rect', editId: 'pick', phase: 'selecting', windowsRect: true,
        width: W, height: H, pixelWidth: W, pixelHeight: H, selection: null,
        backdropFrame: 'fixture-backdrop', mode: 'rect', candidates: []
      };
      sw.webContents.send('ui-shots:changed', windowsRect);
      await ready(sw, `document.querySelector('.cap-selection canvas')?.width === ${W}`);
      names.push(await save(sw, 'windows-rect-selection'));
      ipcMain.once('ui-shots:select-region', (_event, editId, crop) => {
        if (editId !== windowsRect.editId || JSON.stringify(crop) !== JSON.stringify(sel)) throw Error('Windows drag selected the wrong crop');
        sw.webContents.send('ui-shots:changed', {
          ...windowsRect, editId: 'edit', phase: 'result', imageFrame: windowsRect.backdropFrame,
          selection: crop, placement: crop, imageCrop: crop
        });
      });
      await dragCanvas(sel.x + sel.width, sel.y + sel.height, sel.x, sel.y);
      await ready(sw, `Boolean(document.querySelector('.ed-primary:enabled'))`);
      if (await page(sw, `Boolean(document.querySelector('[aria-label="钉为贴图"],[aria-label="问 AI"],[aria-label="文字识别与智能提取"],[aria-label="保存格式与更多导出"]'))`)) {
        throw Error('Windows editor exposed unavailable output actions');
      }
      await wait(350);
      names.push(await save(sw, 'windows-rect-editor'));
      sw.webContents.send('ui-shots:changed', null);
      await ready(sw, `!document.querySelector('.ed, .ed-text-input-host, canvas')`);
      sw.destroy();

      // B8D: Recording Panel (live bar + review)
      const recChannels = ['shell:recording-state', 'shell:recording-action'];
      const recOrig = recChannels.map(ch => ipcMain._invokeHandlers.get(ch));
      let recState = {
        id: 'v4-rec-1',
        status: 'recording',
        mode: 'rect',
        bounds: { x: 0, y: 0, width: 640, height: 360 },
        countdownLeft: 0,
        durationMs: 12400,
        frameCount: 372,
        settings: { ...shellSettings.screenshot.recording, showKeystrokes: true, showMouseClicks: true, cameraOverlay: true },
        trimStartMs: 0,
        trimEndMs: 12400,
        previewFrames: [artDataUrl, artDataUrl, artDataUrl, artDataUrl],
        previewTimestampsMs: [0, 4100, 8200, 12400],
        recentKeys: [{ key: 'K', modifiers: ['Meta'], timestampMs: 12000 }],
        recentClicks: [{ x: 200, y: 140, button: 'left', timestampMs: 12200 }],
        message: ''
      };
      ipcMain.removeHandler(recChannels[0]);
      ipcMain.handle(recChannels[0], () => recState);
      ipcMain.removeHandler(recChannels[1]);
      ipcMain.handle(recChannels[1], async () => ({ state: recState, error: null }));

      await page(m, `window.desktop.recordingPanel(true)`);
      const rw = find('recording');
      rw.setSize(620, 190);
      await wait(450);
      names.push(await save(rw, 'v4-b8d-recording-live'));

      recState = { ...recState, status: 'review' };
      rw.setSize(640, 620);
      rw.webContents.send('shell:recording-changed', recState);
      await wait(450);
      names.push(await save(rw, 'v4-b8d-recording-review'));
      rw.destroy();
      recChannels.forEach((ch, idx) => {
        ipcMain.removeHandler(ch);
        if (recOrig[idx]) ipcMain.handle(ch, recOrig[idx]);
      });

      // B8E: Pin Hover Bar & Custom Border Options
      let pinData = {
        id: 'v4-pin-1',
        revision: 0,
        image: artImage.resize({ width: 380, height: 240 }).toDataURL(),
        width: 380,
        height: 240,
        lines: [],
        status: '',
        topmost: true,
        opacity: 1,
        passthrough: false,
        kind: 'image',
        title: '风景插画贴图',
        groupId: 'default',
        groups: [{ id: 'default', name: '默认分组', color: '#D97757', visible: true }],
        zoomPercent: 100,
        wheelAction: 'zoom',
        borderWidth: 0,
        borderColor: '#D97757',
        borderCustom: false,
        locked: false,
        thumbnail: false,
        presets: (await page(m, 'window.desktop.getState()')).presets
      };
      ipcMain.removeHandler('ui-shots:pin');
      ipcMain.handle('ui-shots:pin', () => pinData);
      ipcMain.removeHandler('ui-shots:pin-action');
      ipcMain.handle('ui-shots:pin-action', () => ({ error: null }));
      ipcMain.removeHandler('ui-shots:pin-update');
      ipcMain.handle('ui-shots:pin-update', (_event, field, value) => {
        if (field === 'border') {
          pinData = value
            ? { ...pinData, borderWidth: value.width, borderColor: value.color, borderCustom: true }
            : { ...pinData, borderWidth: 0, borderColor: '#D97757', borderCustom: false };
        }
        return { error: null };
      });
      const pw = new BrowserWindow({
        x: 100,
        y: 100,
        width: 380,
        height: 240,
        frame: false,
        show: true,
        webPreferences: { preload: path.join(fixtures, 'pin-preload.cjs'), contextIsolation: true, sandbox: true }
      });
      await pw.loadFile(path.join(process.cwd(), 'dist/renderer/index.html'), { query: { surface: 'pin' } });
      pw.focus();
      await wait(400);
      await move(pw, 190, 120);
      await move(pw, 195, 120);
      names.push(await save(pw, 'v4-b8e-pin-hover'));

      // Outward-expanded 4px custom border + options panel open
      pinData = { ...pinData, borderWidth: 4, borderColor: '#337CC1', borderCustom: true };
      pw.setBounds({ x: 96, y: 96, width: 388, height: 248 });
      pw.webContents.send('ui-shots:pin-changed', pinData);
      await wait(200);
      await page(pw, `document.querySelector('[aria-label="更多选项"]')?.click()`);
      await wait(350);
      names.push(await save(pw, 'v4-b8e-pin-border-options'));
      pw.destroy();

      // B8F: Standalone AI 生图 Window (560×680)
      const appearance = await page(m, `window.desktop.getState().then(s => ({ fonts: s.settings.fonts, importedFonts: s.settings.importedFonts }))`);
      const mediaState = {
        ...appearance,
        pinnedOnTop: false,
        presets: [{ id: 'illustrate', name: '内容配图' }],
        reference: { id: 'ref-1', width: 1536, height: 1024, thumbnail: artDataUrl },
        draft: {
          id: 'draft-v4',
          presetId: 'illustrate',
          presetName: '内容配图',
          prompt: '一张安静的风景插画：暖白天空、陶土色太阳，远处是起伏的燕麦色山丘，前景一片橄榄绿',
          options: {
            aspect: '3:2',
            count: 2,
            generationModel: 'gpt-image-1',
            editModel: 'gpt-image-1',
            quality: 'high',
            background: 'auto',
            outputFormat: 'png'
          }
        },
        jobs: [
          {
            id: 'job-run',
            requestId: 'req-4',
            prompt: '加入柔和晨雾',
            status: 'running',
            aspect: '3:2',
            generationModel: 'gpt-image-1',
            editModel: 'gpt-image-1',
            quality: 'high',
            background: 'auto',
            outputFormat: 'png'
          },
          {
            id: 'job-3',
            requestId: 'req-3',
            prompt: '一张安静的风景插画：暖白天空、陶土色太阳',
            status: 'succeeded',
            aspect: '3:2',
            generationModel: 'gpt-image-1',
            editModel: 'gpt-image-1',
            quality: 'high',
            background: 'auto',
            outputFormat: 'png',
            images: [{ id: 'img-v3', width: 1536, height: 1024, thumbnail: artDataUrl }]
          },
          {
            id: 'job-2',
            requestId: 'req-2',
            prompt: '初版山丘草图',
            status: 'succeeded',
            aspect: '3:2',
            generationModel: 'gpt-image-1',
            editModel: 'gpt-image-1',
            quality: 'high',
            background: 'auto',
            outputFormat: 'png',
            images: [{ id: 'img-v2', width: 1536, height: 1024, thumbnail: artDataUrl }]
          }
        ]
      };
      ipcMain.removeHandler('ui-shots:media-state');
      ipcMain.handle('ui-shots:media-state', () => mediaState);
      ipcMain.removeHandler('ui-shots:media-pin');
      ipcMain.handle('ui-shots:media-pin', (_e, pinned) => ({ ...mediaState, pinnedOnTop: pinned }));
      ipcMain.removeHandler('ui-shots:media-preset');
      ipcMain.handle('ui-shots:media-preset', () => mediaState);

      const qw = new BrowserWindow({
        width: 560,
        height: 680,
        frame: false,
        show: true,
        webPreferences: { preload: path.join(fixtures, 'media-preload.cjs'), contextIsolation: true, sandbox: true }
      });
      await qw.loadFile(path.join(process.cwd(), 'dist/renderer/index.html'), { query: { surface: 'quick-image' } });
      await ready(qw, `Boolean(document.querySelector('.qi-stage'))`);
      // Select the succeeded v2/v3 version so large artwork displays while running bar stays in strip
      await page(qw, `document.querySelectorAll('.qi-ver')[1]?.click()`);
      await wait(350);
      const qiOverflow = await page(qw, `document.documentElement.scrollWidth > innerWidth`);
      if (qiOverflow) throw Error('B8F QuickImage horizontal overflow');
      names.push(await save(qw, 'v4-b8f-quick-image'));
      qw.destroy();

      return names;
    }))
  );

  /* ═══════════════ B9: Standalone 760×560 Settings Window (All 8 Modules) ═══════════════ */
  saved.push(
    ...(await main(async () => {
      const { find, page, wait, ready, save } = global.uiShots;
      const m = find();
      const names = [];

      await page(m, `window.desktop.openSettings('general')`);
      let sw;
      for (let i = 0; i < 40 && !(sw = find('settings')); i++) await wait(100);
      if (!sw) throw Error('B9 Standalone SettingsWindow did not open');

      sw.setSize(760, 560);
      sw.show();
      sw.focus();
      await ready(sw, `document.querySelectorAll('.l-set-nav-item').length === 9`);

      const navCount = await page(sw, `document.querySelectorAll('.l-set-nav-item').length`);
      if (navCount !== 9) throw Error('Expected 9 settings modules, got ' + navCount);
      if (await page(sw, `Boolean(document.querySelector('.l-save-bar'))`)) {
        throw Error('Retired SaveBar leaked into standalone Settings window');
      }

      const sections = [
        ['通用与外观', 'v4-b9-1-general'],
        ['划词与动作条', 'v4-b9-2-selection'],
        ['AI 预设与生图', 'v4-b9-3-presets'],
        ['语音助手', 'v4-b9-9-voice'],
        ['翻译', 'v4-b9-4-translation'],
        ['模型与 API 连接', 'v4-b9-5-connections'],
        ['截图、贴图与录屏', 'v4-b9-6-capture'],
        ['桌面套件', 'v4-b9-7-suite'],
        ['快捷键与同步', 'v4-b9-8-shortcuts']
      ];

      for (const [label, shotName] of sections) {
        await page(
          sw,
          `[...document.querySelectorAll('.l-set-nav-item')].find(b => b.textContent.trim() === ${JSON.stringify(label)}).click()`
        );
        await wait(350);

        if (shotName === 'v4-b9-5-connections') {
          // Expand "New API 视觉网关" inline form just like B9-B mockup!
          await page(
            sw,
            `[...document.querySelectorAll('.l-set-row.clickable')].find(r => r.textContent.includes('New API 视觉网关'))?.click()`
          );
          await wait(250);
        }

        const overflow = await page(sw, `document.documentElement.scrollWidth > innerWidth`);
        if (overflow) throw Error(`${shotName}: horizontal overflow in standalone Settings`);
        names.push(await save(sw, shotName));

        if (shotName === 'v4-b9-9-voice') {
          const baseVoiceSnap = await page(sw, `window.desktop.voiceSnapshot()`);
          await page(sw, `[...document.querySelectorAll('.l-set-subnav button')].find(b => b.textContent.trim() === '定时播报').click()`);
          await ready(sw, `document.querySelector('.vs-sound-error')?.textContent.includes('catalog.json')`);
          names.push(await save(sw, 'v4-voice-sounds-empty'));

          // A short silent PCM fixture exercises the real file, loop and stop paths without using an audio device setting.
          const { fs } = global.uiShots;
          const { join } = process.mainModule.require('node:path');
          const soundsDir = globalThis.__lassoVoiceAssistant.storage.soundsDir;
          const wav = Buffer.alloc(44 + 1600);
          wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
          wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
          wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
          wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(1600, 40);
          fs.writeFileSync(join(soundsDir, 'silent.wav'), wav);
          const entries = [['wake', '林间晨鸟'], ['bedtime', '窗边细雨'], ['night', '远处海浪']];
          fs.writeFileSync(join(soundsDir, 'catalog.json'), JSON.stringify({
            version: 1, sounds: entries.map(([scene, title]) => ({
              id: scene, scene, title, file: 'silent.wav', source: 'https://example.org/silent', license: 'CC0'
            }))
          }));
          await page(sw, `document.querySelector('.vs-sound-error button').click()`);
          await ready(sw, `!document.querySelector('.vs-sound-error')`);
          for (const [index, [scene, title]] of entries.entries()) {
            const selector = `.vs-sound-row [aria-label="${['起床声', '睡前声', '夜间遮噪'][index]}"]`;
            await page(sw, `document.querySelector('${selector}').scrollIntoView({block:'center'})`);
            await wait(200);
            await page(sw, `document.querySelector('${selector}').click()`);
            await ready(sw, `document.querySelector('.l-select-menu')?.textContent.includes('${title}')`);
            const labels = await page(sw, `Array.from(document.querySelectorAll('.l-select-opt'), b => b.textContent.trim())`);
            if (labels.join() !== '关闭,' + title) throw Error('Unexpected scene sound options: ' + labels);
            await page(sw, `document.querySelectorAll('.l-select-opt')[1].click()`);
            await ready(sw, `document.querySelector('${selector}').textContent.includes('${title}')`);
            await wait(200);
            if (scene === 'bedtime') continue;
            await page(sw, `document.querySelector('${selector}').closest('.vs-sounds').scrollIntoView({block:'center'})`);
            if (scene === 'wake') {
              await page(sw, `document.querySelector('.vs-sound-row .l-btn').click()`);
              await ready(sw, `document.querySelector('.vs-sound-row .l-btn').textContent === '停止'`);
              await wait(600);
              if (!(await page(sw, `window.desktop.voiceSnapshot().then(s => s.playingSound?.preview && !s.soundError)`))) {
                throw Error('Silent voice sound preview failed');
              }
            }
            if (await page(sw, `[...document.querySelectorAll('.vs-sounds, .vs-sound-row, .vs-sound-fields')].some(el => el.scrollWidth > el.clientWidth + 1)`)) {
              throw Error('Scene sound controls overflow');
            }
            names.push(await save(sw, 'v4-voice-sounds-' + scene));
            if (scene === 'wake') {
              await page(sw, `document.querySelector('.vs-sound-row .l-btn').click()`);
              await ready(sw, `document.querySelector('.vs-sound-row .l-btn').textContent === '试听'`);
            }
          }
          // Exercise immediate playback with a cached, silent opening and no microphone.
          const voice = globalThis.__lassoVoiceAssistant;
          const scheduleConfig = voice.storage.getConfig();
          const bedtime = scheduleConfig.schedules.find(r => r.id === 'bedtime-reminder');
          bedtime.listenAfterSpeak = false;
          voice.storage.saveConfig(scheduleConfig);
          const day = new Date().toLocaleDateString('sv-SE');
          fs.writeFileSync(join(voice.storage.cacheDir, 'schedule-bedtime-reminder-' + day + '.wav'), wav);
          await page(sw, `document.querySelector('[data-scene="bedtime"]').closest('.l-set-card').querySelectorAll('.l-btn')[1].click()`);
          await ready(sw, `document.querySelector('[data-scene="bedtime"] .vs-sound-row .l-btn')?.textContent === '停止'
            && window.desktop.voiceSnapshot().then(s => s.playingSound?.scene === 'bedtime' && !s.playingSound.preview && !s.soundError)`);
          if (find('voice-capsule').isVisible()) throw Error('Bedtime sound should continue with capsule hidden');
          names.push(await save(sw, 'v4-voice-sounds-bedtime'));
          await page(sw, `document.querySelector('[data-scene="bedtime"] .vs-sound-row .l-btn').click()`);
          await ready(sw, `window.desktop.voiceSnapshot().then(s => !s.playingSound && !s.soundError)`);
          await page(sw, `window.desktop.voiceSaveConfig(${JSON.stringify(baseVoiceSnap.config)})`);
          await page(sw, `document.querySelector('.l-set-pane-body').scrollTop = 0`);
          await page(
            sw,
            `[...document.querySelectorAll('.l-set-subnav button')].find(b => b.textContent.trim() === '复盘与记录')?.click()`
          );
          await wait(300);

          sw.webContents.send('voice:snapshot-changed', {
            ...baseVoiceSnap,
            config: { ...baseVoiceSnap.config, defaultLanguage: 'zh' },
            history: []
          });
          await wait(250);
          const emptyOk = await page(
            sw,
            `document.body.textContent.includes('暂无复盘或英语对话记录；点上方按钮即可开始。') && document.documentElement.scrollWidth <= innerWidth`
          );
          if (!emptyOk) throw Error('v4-voice-review-history-empty: missing empty state or horizontal overflow');
          names.push(await save(sw, 'v4-voice-review-history-empty'));

          const syntheticHistory = [
            {
              id: 'hist-en-ready',
              kind: 'daily_review',
              language: 'en',
              reviewDate: '2026-12-14',
              reviewId: 'rev-2026-12-14',
              startedAt: '2026-12-14T22:30:00.000+08:00',
              endedAt: '2026-12-14T22:36:00.000+08:00',
              turns: [
                { role: 'assistant', text: 'You spent two hours on infra cleanup—was that planned, or did you get pulled off track?', timestamp: '2026-12-14T22:31:00.000+08:00' },
                { role: 'user', text: 'I used two hours to fix the build problem, it is not waste time.', timestamp: '2026-12-14T22:32:00.000+08:00' },
                { role: 'assistant', text: 'Makes sense. What is your top priority for tomorrow morning?', timestamp: '2026-12-14T22:33:00.000+08:00' },
                { role: 'user', text: 'Tomorrow I want to first finish the main link then look UI.', timestamp: '2026-12-14T22:34:00.000+08:00' }
              ],
              savedToReview: true,
              savedBullets: [
                '回应锐评：下午排查构建问题属于必要的环境债务清理，不算跑偏。',
                '明日优先：上午先跑通跨端协议测试，下午再推进界面样式微调。'
              ],
              memoryProposals: [],
              englishPolish: {
                status: 'ready',
                items: [
                  {
                    original: 'I used two hours to fix the build problem, it is not waste time.',
                    better: "I spent two hours fixing the build issue—it wasn't wasted time.",
                    reason: '花费时间习惯用 spend + doing；“不算浪费时间”用 wasn’t wasted time 更自然。'
                  },
                  {
                    original: 'Tomorrow I want to first finish the main link then look UI.',
                    better: "Tomorrow I'll wrap up the core flow first, then polish the UI.",
                    reason: '口语里收尾任务常用 wrap up，微调界面用 polish the UI 比 look UI 地道。'
                  }
                ]
              }
            },
            {
              id: 'hist-en-pending',
              kind: 'chat',
              language: 'en',
              startedAt: '2026-12-14T21:10:00.000+08:00',
              endedAt: '2026-12-14T21:14:00.000+08:00',
              turns: [
                { role: 'user', text: 'Can we practice a quick standup update for tomorrow?', timestamp: '2026-12-14T21:10:30.000+08:00' },
                { role: 'assistant', text: 'Sure, go ahead and give me the one-minute version.', timestamp: '2026-12-14T21:11:00.000+08:00' }
              ],
              savedToReview: false,
              savedBullets: [],
              memoryProposals: [],
              englishPolish: {
                status: 'pending',
                items: []
              }
            },
            {
              id: 'hist-en-error',
              kind: 'daily_review',
              language: 'en',
              reviewDate: '2026-12-13',
              reviewId: 'rev-2026-12-13',
              startedAt: '2026-12-13T22:40:00.000+08:00',
              endedAt: '2026-12-13T22:44:00.000+08:00',
              turns: [
                { role: 'user', text: 'Today was mostly reading docs and testing audio.', timestamp: '2026-12-13T22:41:00.000+08:00' },
                { role: 'assistant', text: 'Got it, sounds like a solid prep day.', timestamp: '2026-12-13T22:42:00.000+08:00' }
              ],
              savedToReview: false,
              savedBullets: [],
              memoryProposals: [],
              englishPolish: {
                status: 'error',
                items: [],
                error: '模型接口超时，原文已保存'
              }
            }
          ];

          sw.setSize(760, 1060);
          sw.webContents.send('voice:snapshot-changed', {
            ...baseVoiceSnap,
            config: { ...baseVoiceSnap.config, defaultLanguage: 'en' },
            history: syntheticHistory
          });
          await wait(300);
          const historyOk = await page(
            sw,
            `(() => {
              const txt = document.body.textContent || '';
              return (
                document.documentElement.scrollWidth <= innerWidth &&
                txt.includes('每日复盘 · 2026-12-14') &&
                txt.includes('已写入复盘补充') &&
                txt.includes('英语表达润色') &&
                txt.includes('正在用模型接口整理') &&
                txt.includes('模型接口超时，原文已保存') &&
                txt.includes('重试') &&
                txt.includes('完整对话记录')
              );
            })()`
          );
          if (!historyOk) throw Error('v4-voice-review-history: missing expected history cards, polish states, or overflowed');
          names.push(await save(sw, 'v4-voice-review-history'));

          sw.setSize(760, 560);
          sw.webContents.send('voice:snapshot-changed', baseVoiceSnap);
          await page(
            sw,
            `[...document.querySelectorAll('.l-set-subnav button')].find(b => b.textContent.trim() === '网页与渠道')?.click()`
          );
          await wait(200);
        }

        if (shotName === 'v4-b9-3-presets') {
          await page(sw, `document.querySelector('.l-set-row.clickable')?.click()`);
          await wait(250);
          names.push(await save(sw, 'v4-b9-3b-preset-editor'));
        }

        if (shotName === 'v4-b9-2-selection') {
          await page(sw, `document.querySelector('.l-icon-slot')?.click()`);
          await wait(400);
          await page(sw, `document.querySelector('.l-icon-grid')?.scrollIntoView({ block: 'center' })`);
          await wait(150);
          names.push(await save(sw, 'v4-b9-2b-selection-icon-picker'));
          await page(sw, `document.querySelector('.l-icon-slot')?.click()`);
          await wait(300);
        }

        if (shotName === 'v4-b9-6-capture') {
          await page(
            sw,
            `[...document.querySelectorAll('.l-set-subnav button')].find(b => b.textContent.trim() === '贴图空间')?.click()`
          );
          await wait(300);
          const pinsOverflow = await page(sw, `document.documentElement.scrollWidth > innerWidth`);
          if (pinsOverflow) throw Error('v4-b9-6b-capture-pins: horizontal overflow in standalone Settings');
          names.push(await save(sw, 'v4-b9-6b-capture-pins'));
        }

        if (shotName === 'v4-b9-7-suite') {
          if (!(await page(sw, `document.body.textContent.includes('番茄钟') && document.body.textContent.includes('结束提示音')`))) {
            throw Error('B9 suite pane missing pomodoro group');
          }
          await page(sw, `(() => {
            const row = [...document.querySelectorAll('.l-set-row')].find(r => r.querySelector('.l-set-row-name')?.textContent === '专注时长');
            [...row.querySelectorAll('.l-seg button')].find(b => b.textContent.includes('自定义')).click();
          })()`);
          await wait(300);
          await page(sw, `(() => {
            const input = document.querySelector('.l-set-minutes input');
            input.focus();
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
            setter.call(input, '50');
            input.dispatchEvent(new Event('input', { bubbles: true }));
          })()`);
          await wait(250);
          await page(sw, `document.querySelector('.l-set-minutes input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
          // Enter commits via blur; an inactive window never fires blur, so deliver the focus loss directly.
          await page(sw, `document.querySelector('.l-set-minutes input')?.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))`);
          await wait(300);
          const customFocus = await page(sw, `window.desktop.getState().then(s => s.settings.pomodoro.focusMinutes)`);
          if (customFocus !== 50) throw Error('B9 suite custom focus minutes did not persist: ' + customFocus);
          await page(sw, `document.querySelector('[aria-label="番茄钟结束提示音"]').click()`);
          await wait(250);
          const soundOff = await page(sw, `window.desktop.getState().then(s => s.settings.pomodoro.soundEnabled)`);
          if (soundOff !== false) throw Error('B9 suite end-sound switch did not persist off state');
          await page(sw, `document.querySelector('[aria-label="番茄钟结束提示音"]').click()`);
          await wait(250);
          await page(sw, `[...document.querySelectorAll('.l-set-row')].find(r => r.querySelector('.l-set-row-name')?.textContent === '结束提示音')?.scrollIntoView({ block: 'end' })`);
          await wait(250);
          names.push(await save(sw, 'v4-b9-7b-suite-pomodoro-custom'));
          await page(sw, `(() => {
            const row = [...document.querySelectorAll('.l-set-row')].find(r => r.querySelector('.l-set-row-name')?.textContent === '专注时长');
            [...row.querySelectorAll('.l-seg button')].find(b => b.textContent.includes('25 分钟')).click();
          })()`);
          await wait(250);
        }

        if (shotName === 'v4-b9-8-shortcuts') {
          const voiceEnShortcutOk = await page(sw, `Boolean(document.getElementById('shortcut-voice-talk-en'))`);
          if (!voiceEnShortcutOk) throw Error('B9 shortcuts pane missing voice-talk-en shortcut row');
          await page(sw, `[...document.querySelectorAll('.l-set-lbl')].find(el => el.textContent.includes('触控板手势'))?.scrollIntoView({ block: 'center' })`);
          await wait(250);
          const gesturesOK = await page(
            sw,
            `(() => {
              const txt = document.body.textContent || '';
              return txt.includes('触控板手势') && txt.includes('双指捏合放大') && txt.includes('⌘⌥=') && txt.includes('⌘⌥-') && txt.includes('⌘⌥0');
            })()`
          );
          if (!gesturesOK) throw Error('B9 shortcuts pane missing trackpad gesture group or formatted labels');
          names.push(await save(sw, 'v4-b9-8b-shortcuts-gestures'));

          const baseLanSnap = await page(sw, `window.desktop.lanSyncSnapshot()`);
          await page(
            sw,
            `[...document.querySelectorAll('.l-set-subnav button')].find(b => b.textContent.trim() === '跨设备与同步')?.click()`
          );
          await wait(300);
          const lanQrSvg =
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 41 41" shape-rendering="crispEdges"><path fill="white" d="M0 0h41v41H0z"/><path d="M4 4h1v1h-1zM5 4h1v1h-1zM6 4h1v1h-1zM7 4h1v1h-1zM8 4h1v1h-1zM9 4h1v1h-1zM10 4h1v1h-1zM13 4h1v1h-1zM16 4h1v1h-1zM18 4h1v1h-1zM19 4h1v1h-1zM22 4h1v1h-1zM23 4h1v1h-1zM25 4h1v1h-1zM26 4h1v1h-1zM27 4h1v1h-1zM30 4h1v1h-1zM31 4h1v1h-1zM32 4h1v1h-1zM33 4h1v1h-1zM34 4h1v1h-1zM35 4h1v1h-1zM36 4h1v1h-1zM4 5h1v1h-1zM10 5h1v1h-1zM14 5h1v1h-1zM15 5h1v1h-1zM16 5h1v1h-1zM17 5h1v1h-1zM19 5h1v1h-1zM23 5h1v1h-1zM26 5h1v1h-1zM27 5h1v1h-1zM28 5h1v1h-1zM30 5h1v1h-1zM36 5h1v1h-1zM4 6h1v1h-1zM6 6h1v1h-1zM7 6h1v1h-1zM8 6h1v1h-1zM10 6h1v1h-1zM12 6h1v1h-1zM13 6h1v1h-1zM14 6h1v1h-1zM16 6h1v1h-1zM20 6h1v1h-1zM22 6h1v1h-1zM24 6h1v1h-1zM30 6h1v1h-1zM32 6h1v1h-1zM33 6h1v1h-1zM34 6h1v1h-1zM36 6h1v1h-1zM4 7h1v1h-1zM6 7h1v1h-1zM7 7h1v1h-1zM8 7h1v1h-1zM10 7h1v1h-1zM13 7h1v1h-1zM14 7h1v1h-1zM15 7h1v1h-1zM18 7h1v1h-1zM19 7h1v1h-1zM20 7h1v1h-1zM23 7h1v1h-1zM24 7h1v1h-1zM26 7h1v1h-1zM30 7h1v1h-1zM32 7h1v1h-1zM33 7h1v1h-1zM34 7h1v1h-1zM36 7h1v1h-1zM4 8h1v1h-1zM6 8h1v1h-1zM7 8h1v1h-1zM8 8h1v1h-1zM10 8h1v1h-1zM14 8h1v1h-1zM18 8h1v1h-1zM19 8h1v1h-1zM20 8h1v1h-1zM23 8h1v1h-1zM24 8h1v1h-1zM26 8h1v1h-1zM27 8h1v1h-1zM30 8h1v1h-1zM32 8h1v1h-1zM33 8h1v1h-1zM34 8h1v1h-1zM36 8h1v1h-1zM4 9h1v1h-1zM10 9h1v1h-1zM13 9h1v1h-1zM19 9h1v1h-1zM20 9h1v1h-1zM22 9h1v1h-1zM23 9h1v1h-1zM24 9h1v1h-1zM27 9h1v1h-1zM28 9h1v1h-1zM30 9h1v1h-1zM36 9h1v1h-1zM4 10h1v1h-1zM5 10h1v1h-1zM6 10h1v1h-1zM7 10h1v1h-1zM8 10h1v1h-1zM9 10h1v1h-1zM10 10h1v1h-1zM12 10h1v1h-1zM14 10h1v1h-1zM16 10h1v1h-1zM18 10h1v1h-1zM20 10h1v1h-1zM22 10h1v1h-1zM24 10h1v1h-1zM26 10h1v1h-1zM28 10h1v1h-1zM30 10h1v1h-1zM31 10h1v1h-1zM32 10h1v1h-1zM33 10h1v1h-1zM34 10h1v1h-1zM35 10h1v1h-1zM36 10h1v1h-1zM12 11h1v1h-1zM13 11h1v1h-1zM14 11h1v1h-1zM16 11h1v1h-1zM17 11h1v1h-1zM19 11h1v1h-1zM21 11h1v1h-1zM22 11h1v1h-1zM23 11h1v1h-1zM24 11h1v1h-1zM25 11h1v1h-1zM28 11h1v1h-1zM4 12h1v1h-1zM5 12h1v1h-1zM6 12h1v1h-1zM8 12h1v1h-1zM9 12h1v1h-1zM10 12h1v1h-1zM11 12h1v1h-1zM12 12h1v1h-1zM14 12h1v1h-1zM15 12h1v1h-1zM17 12h1v1h-1zM18 12h1v1h-1zM19 12h1v1h-1zM21 12h1v1h-1zM22 12h1v1h-1zM24 12h1v1h-1zM25 12h1v1h-1zM27 12h1v1h-1zM28 12h1v1h-1zM29 12h1v1h-1zM30 12h1v1h-1zM34 12h1v1h-1zM6 13h1v1h-1zM14 13h1v1h-1zM15 13h1v1h-1zM17 13h1v1h-1zM18 13h1v1h-1zM21 13h1v1h-1zM22 13h1v1h-1zM24 13h1v1h-1zM30 13h1v1h-1zM31 13h1v1h-1zM33 13h1v1h-1zM34 13h1v1h-1zM36 13h1v1h-1zM5 14h1v1h-1zM8 14h1v1h-1zM9 14h1v1h-1zM10 14h1v1h-1zM13 14h1v1h-1zM17 14h1v1h-1zM18 14h1v1h-1zM20 14h1v1h-1zM21 14h1v1h-1zM22 14h1v1h-1zM26 14h1v1h-1zM30 14h1v1h-1zM36 14h1v1h-1zM5 15h1v1h-1zM8 15h1v1h-1zM9 15h1v1h-1zM11 15h1v1h-1zM15 15h1v1h-1zM17 15h1v1h-1zM18 15h1v1h-1zM20 15h1v1h-1zM21 15h1v1h-1zM22 15h1v1h-1zM23 15h1v1h-1zM25 15h1v1h-1zM26 15h1v1h-1zM27 15h1v1h-1zM28 15h1v1h-1zM32 15h1v1h-1zM33 15h1v1h-1zM35 15h1v1h-1zM5 16h1v1h-1zM8 16h1v1h-1zM9 16h1v1h-1zM10 16h1v1h-1zM16 16h1v1h-1zM17 16h1v1h-1zM18 16h1v1h-1zM20 16h1v1h-1zM21 16h1v1h-1zM25 16h1v1h-1zM30 16h1v1h-1zM36 16h1v1h-1zM4 17h1v1h-1zM5 17h1v1h-1zM6 17h1v1h-1zM9 17h1v1h-1zM15 17h1v1h-1zM16 17h1v1h-1zM17 17h1v1h-1zM18 17h1v1h-1zM20 17h1v1h-1zM21 17h1v1h-1zM29 17h1v1h-1zM30 17h1v1h-1zM31 17h1v1h-1zM34 17h1v1h-1zM36 17h1v1h-1zM5 18h1v1h-1zM9 18h1v1h-1zM10 18h1v1h-1zM11 18h1v1h-1zM14 18h1v1h-1zM15 18h1v1h-1zM16 18h1v1h-1zM20 18h1v1h-1zM29 18h1v1h-1zM32 18h1v1h-1zM33 18h1v1h-1zM35 18h1v1h-1zM36 18h1v1h-1zM4 19h1v1h-1zM5 19h1v1h-1zM6 19h1v1h-1zM7 19h1v1h-1zM8 19h1v1h-1zM11 19h1v1h-1zM16 19h1v1h-1zM17 19h1v1h-1zM21 19h1v1h-1zM23 19h1v1h-1zM25 19h1v1h-1zM29 19h1v1h-1zM30 19h1v1h-1zM31 19h1v1h-1zM32 19h1v1h-1zM33 19h1v1h-1zM35 19h1v1h-1zM4 20h1v1h-1zM7 20h1v1h-1zM8 20h1v1h-1zM10 20h1v1h-1zM11 20h1v1h-1zM12 20h1v1h-1zM14 20h1v1h-1zM15 20h1v1h-1zM17 20h1v1h-1zM21 20h1v1h-1zM22 20h1v1h-1zM23 20h1v1h-1zM25 20h1v1h-1zM30 20h1v1h-1zM31 20h1v1h-1zM35 20h1v1h-1zM36 20h1v1h-1zM5 21h1v1h-1zM7 21h1v1h-1zM8 21h1v1h-1zM9 21h1v1h-1zM12 21h1v1h-1zM14 21h1v1h-1zM15 21h1v1h-1zM17 21h1v1h-1zM21 21h1v1h-1zM22 21h1v1h-1zM25 21h1v1h-1zM30 21h1v1h-1zM31 21h1v1h-1zM34 21h1v1h-1zM36 21h1v1h-1zM4 22h1v1h-1zM9 22h1v1h-1zM10 22h1v1h-1zM11 22h1v1h-1zM17 22h1v1h-1zM18 22h1v1h-1zM28 22h1v1h-1zM30 22h1v1h-1zM33 22h1v1h-1zM35 22h1v1h-1zM36 22h1v1h-1zM4 23h1v1h-1zM5 23h1v1h-1zM6 23h1v1h-1zM9 23h1v1h-1zM11 23h1v1h-1zM12 23h1v1h-1zM13 23h1v1h-1zM15 23h1v1h-1zM17 23h1v1h-1zM18 23h1v1h-1zM19 23h1v1h-1zM20 23h1v1h-1zM21 23h1v1h-1zM22 23h1v1h-1zM25 23h1v1h-1zM26 23h1v1h-1zM33 23h1v1h-1zM35 23h1v1h-1zM6 24h1v1h-1zM9 24h1v1h-1zM10 24h1v1h-1zM11 24h1v1h-1zM16 24h1v1h-1zM17 24h1v1h-1zM20 24h1v1h-1zM21 24h1v1h-1zM22 24h1v1h-1zM24 24h1v1h-1zM25 24h1v1h-1zM26 24h1v1h-1zM30 24h1v1h-1zM31 24h1v1h-1zM33 24h1v1h-1zM35 24h1v1h-1zM36 24h1v1h-1zM6 25h1v1h-1zM8 25h1v1h-1zM9 25h1v1h-1zM11 25h1v1h-1zM14 25h1v1h-1zM15 25h1v1h-1zM16 25h1v1h-1zM17 25h1v1h-1zM20 25h1v1h-1zM21 25h1v1h-1zM22 25h1v1h-1zM24 25h1v1h-1zM30 25h1v1h-1zM31 25h1v1h-1zM33 25h1v1h-1zM36 25h1v1h-1zM4 26h1v1h-1zM6 26h1v1h-1zM7 26h1v1h-1zM9 26h1v1h-1zM10 26h1v1h-1zM11 26h1v1h-1zM12 26h1v1h-1zM13 26h1v1h-1zM14 26h1v1h-1zM15 26h1v1h-1zM16 26h1v1h-1zM20 26h1v1h-1zM21 26h1v1h-1zM24 26h1v1h-1zM25 26h1v1h-1zM31 26h1v1h-1zM32 26h1v1h-1zM33 26h1v1h-1zM34 26h1v1h-1zM35 26h1v1h-1zM36 26h1v1h-1zM5 27h1v1h-1zM6 27h1v1h-1zM7 27h1v1h-1zM11 27h1v1h-1zM12 27h1v1h-1zM16 27h1v1h-1zM17 27h1v1h-1zM19 27h1v1h-1zM20 27h1v1h-1zM21 27h1v1h-1zM25 27h1v1h-1zM26 27h1v1h-1zM27 27h1v1h-1zM29 27h1v1h-1zM31 27h1v1h-1zM33 27h1v1h-1zM35 27h1v1h-1zM4 28h1v1h-1zM6 28h1v1h-1zM7 28h1v1h-1zM8 28h1v1h-1zM9 28h1v1h-1zM10 28h1v1h-1zM14 28h1v1h-1zM15 28h1v1h-1zM18 28h1v1h-1zM21 28h1v1h-1zM25 28h1v1h-1zM26 28h1v1h-1zM28 28h1v1h-1zM29 28h1v1h-1zM30 28h1v1h-1zM31 28h1v1h-1zM32 28h1v1h-1zM33 28h1v1h-1zM12 29h1v1h-1zM13 29h1v1h-1zM15 29h1v1h-1zM21 29h1v1h-1zM26 29h1v1h-1zM28 29h1v1h-1zM32 29h1v1h-1zM33 29h1v1h-1zM34 29h1v1h-1zM35 29h1v1h-1zM36 29h1v1h-1zM4 30h1v1h-1zM5 30h1v1h-1zM6 30h1v1h-1zM7 30h1v1h-1zM8 30h1v1h-1zM9 30h1v1h-1zM10 30h1v1h-1zM12 30h1v1h-1zM13 30h1v1h-1zM17 30h1v1h-1zM20 30h1v1h-1zM22 30h1v1h-1zM24 30h1v1h-1zM26 30h1v1h-1zM27 30h1v1h-1zM28 30h1v1h-1zM30 30h1v1h-1zM32 30h1v1h-1zM33 30h1v1h-1zM34 30h1v1h-1zM35 30h1v1h-1zM36 30h1v1h-1zM4 31h1v1h-1zM10 31h1v1h-1zM12 31h1v1h-1zM14 31h1v1h-1zM15 31h1v1h-1zM19 31h1v1h-1zM21 31h1v1h-1zM22 31h1v1h-1zM24 31h1v1h-1zM25 31h1v1h-1zM27 31h1v1h-1zM28 31h1v1h-1zM32 31h1v1h-1zM33 31h1v1h-1zM4 32h1v1h-1zM6 32h1v1h-1zM7 32h1v1h-1zM8 32h1v1h-1zM10 32h1v1h-1zM12 32h1v1h-1zM13 32h1v1h-1zM16 32h1v1h-1zM19 32h1v1h-1zM21 32h1v1h-1zM22 32h1v1h-1zM24 32h1v1h-1zM25 32h1v1h-1zM28 32h1v1h-1zM29 32h1v1h-1zM30 32h1v1h-1zM31 32h1v1h-1zM32 32h1v1h-1zM33 32h1v1h-1zM36 32h1v1h-1zM4 33h1v1h-1zM6 33h1v1h-1zM7 33h1v1h-1zM8 33h1v1h-1zM10 33h1v1h-1zM13 33h1v1h-1zM14 33h1v1h-1zM15 33h1v1h-1zM16 33h1v1h-1zM17 33h1v1h-1zM21 33h1v1h-1zM22 33h1v1h-1zM24 33h1v1h-1zM25 33h1v1h-1zM29 33h1v1h-1zM32 33h1v1h-1zM33 33h1v1h-1zM35 33h1v1h-1zM4 34h1v1h-1zM6 34h1v1h-1zM7 34h1v1h-1zM8 34h1v1h-1zM10 34h1v1h-1zM12 34h1v1h-1zM13 34h1v1h-1zM14 34h1v1h-1zM15 34h1v1h-1zM16 34h1v1h-1zM18 34h1v1h-1zM22 34h1v1h-1zM24 34h1v1h-1zM26 34h1v1h-1zM27 34h1v1h-1zM28 34h1v1h-1zM29 34h1v1h-1zM32 34h1v1h-1zM35 34h1v1h-1zM36 34h1v1h-1zM4 35h1v1h-1zM10 35h1v1h-1zM12 35h1v1h-1zM13 35h1v1h-1zM14 35h1v1h-1zM16 35h1v1h-1zM17 35h1v1h-1zM18 35h1v1h-1zM21 35h1v1h-1zM22 35h1v1h-1zM23 35h1v1h-1zM24 35h1v1h-1zM25 35h1v1h-1zM26 35h1v1h-1zM28 35h1v1h-1zM29 35h1v1h-1zM30 35h1v1h-1zM31 35h1v1h-1zM32 35h1v1h-1zM33 35h1v1h-1zM35 35h1v1h-1zM4 36h1v1h-1zM5 36h1v1h-1zM6 36h1v1h-1zM7 36h1v1h-1zM8 36h1v1h-1zM9 36h1v1h-1zM10 36h1v1h-1zM12 36h1v1h-1zM13 36h1v1h-1zM14 36h1v1h-1zM15 36h1v1h-1zM18 36h1v1h-1zM20 36h1v1h-1zM21 36h1v1h-1zM25 36h1v1h-1zM26 36h1v1h-1zM28 36h1v1h-1zM31 36h1v1h-1zM35 36h1v1h-1zM36 36h1v1h-1z"/></svg>';
          sw.setSize(760, 1060);
          sw.webContents.send('lan:changed', {
            selfDeviceId: baseLanSnap?.selfDeviceId || 'self-mac-pro',
            fingerprintShort: baseLanSnap?.fingerprintShort || 'A4:19:7C:0E:55:B2',
            listeningPort: 51234,
            prefs: {
              enabled: true,
              deviceName: 'MacBook Pro · 工作室',
              recentLimit: 30,
              autoWriteClipboard: true,
              syncClipboard: true,
              syncNotes: true,
              syncPresets: false,
              receiveDirectory: '/Users/demo/Downloads',
              mobileWebEnabled: true
            },
            trustedPeers: [
              {
                deviceId: 'peer-air',
                deviceName: 'MacBook Air',
                fingerprint: 'B8:42:9D:10:6E:C1:3F:A9:77:01:22:33',
                address: '192.168.1.22:51234',
                pairedAt: Date.now() - 86400_000 * 3,
                lastConnectedAt: Date.now() - 30_000,
                connected: true
              },
              {
                deviceId: 'peer-studio',
                deviceName: 'Mac Studio',
                fingerprint: 'C3:7F:1A:88:4B:D0:91:E2:44:55:66:77',
                address: '192.168.1.35:51234',
                pairedAt: Date.now() - 86400_000 * 12,
                lastConnectedAt: Date.now() - 3600_000 * 5,
                connected: false
              }
            ],
            discoveredPeers: [
              {
                deviceId: 'peer-air',
                deviceName: 'MacBook Air',
                host: '192.168.1.22',
                port: 51234,
                paired: true,
                connected: true,
                lastSeenAt: Date.now()
              },
              {
                deviceId: 'peer-mini',
                deviceName: 'Mac mini',
                host: '192.168.1.48',
                port: 51234,
                paired: false,
                connected: false,
                lastSeenAt: Date.now()
              }
            ],
            activePairing: {
              sessionId: 'pair-shot-1',
              peerDeviceId: 'peer-mini',
              peerDeviceName: 'Mac mini',
              code: '482915',
              direction: 'incoming',
              expiresAt: Date.now() + 90_000
            },
            mobileWeb: {
              enabled: true,
              url: 'http://192.168.1.18:51235/mobile/8a4f2c91e0b73d56a1c84e2f90ab34cd',
              qrSvg: lanQrSvg
            },
            lastError: null
          });
          await ready(sw, `(() => { const img = document.querySelector('.l-lan-qr-img'); return Boolean(img && img.src.startsWith('data:image/svg+xml;utf8,') && img.complete && img.naturalWidth > 0); })()`);
          await page(sw, `(() => { const b = document.querySelector('.l-set-pane-body'); if (b) b.scrollTop = 0; })()`);
          await wait(250);
          const lanSyncOk = await page(
            sw,
            `(() => {
              const txt = document.body.textContent || '';
              return (
                document.documentElement.scrollWidth <= innerWidth &&
                txt.includes('482 915') &&
                txt.includes('确认配对') &&
                txt.includes('MacBook Air') &&
                txt.includes('已连接') &&
                txt.includes('Mac Studio') &&
                txt.includes('离线') &&
                txt.includes('Mac mini') &&
                txt.includes('192.168.1.48:51234') &&
                txt.includes('http://192.168.1.18:51235/mobile/8a4f2c91e0b73d56a1c84e2f90ab34cd')
              );
            })()`
          );
          if (!lanSyncOk) throw Error('v4-b9-8c-shortcuts-lan-sync: missing expected LAN sync cards or horizontal overflow');
          names.push(await save(sw, 'v4-b9-8c-shortcuts-lan-sync'));
          await page(sw, `document.querySelector('.l-lan-qr')?.scrollIntoView({ block: 'end' })`);
          await wait(200);
          names.push(await save(sw, 'v4-b9-8d-shortcuts-lan-sync-mobile'));
          sw.setSize(760, 560);
          if (baseLanSnap) sw.webContents.send('lan:changed', baseLanSnap);
          await page(
            sw,
            `[...document.querySelectorAll('.l-set-subnav button')].find(b => b.textContent.trim() === '全局与局部快捷键')?.click()`
          );
          await wait(200);
        }
      }

      // Verify true shortcut unbinding persistence (`""` stays unbound)
      await page(sw, `window.desktop.saveActionShortcut('open-translator', '')`);
      const afterUnbind = await page(sw, `window.desktop.getState().then(s => s.settings.actionShortcuts['open-translator'])`);
      if (afterUnbind !== '') throw Error('Shortcut unbinding did not persist empty string: ' + JSON.stringify(afterUnbind));

      // Verify NotchIsland mouse-passthrough handoff when opening Settings + Pomodoro + click sync
      const isl = find('island');
      let lastIgnore = null;
      const origSetIgnore = isl.setIgnoreMouseEvents.bind(isl);
      isl.setIgnoreMouseEvents = (ignore, options) => {
        lastIgnore = { ignore, forward: Boolean(options?.forward) };
        return origSetIgnore(ignore, options);
      };
      try {
        // 1) Open Settings from NotchIsland quick action ("设置")
        await page(m, `window.desktop.act('open-island-board')`);
        await wait(120);
        if (!lastIgnore || lastIgnore.ignore !== false) {
          throw Error('Expected NotchIsland board open to enable mouse capture, got ' + JSON.stringify(lastIgnore));
        }
        await page(isl, `window.island.quickAction('open-settings')`);
        await wait(150);
        if (!lastIgnore.ignore || !lastIgnore.forward) {
          throw Error('NotchIsland blocked Settings after quickAction(open-settings): ' + JSON.stringify(lastIgnore));
        }

        // 2) Open Settings directly while NotchIsland board is open
        await page(m, `window.desktop.act('open-island-board')`);
        await wait(120);
        await page(m, `window.desktop.openSettings('general')`);
        await wait(150);
        if (!lastIgnore.ignore || !lastIgnore.forward) {
          throw Error('NotchIsland did not collapse / restore passthrough when openSettings() ran: ' + JSON.stringify(lastIgnore));
        }

        // 3) Start & stop Pomodoro from board restores passthrough
        await page(m, `window.desktop.act('open-island-board')`);
        await wait(120);
        await page(isl, `window.island.startPomodoro({ id: null, title: '验证' }, 25, 'focus')`);
        await wait(120);
        if (!lastIgnore.ignore || !lastIgnore.forward) {
          throw Error('NotchIsland did not restore passthrough after startPomodoro: ' + JSON.stringify(lastIgnore));
        }
        await page(isl, `window.island.stopPomodoro()`);
        await wait(120);
        if (!lastIgnore.ignore || !lastIgnore.forward) {
          throw Error('NotchIsland did not restore passthrough after stopPomodoro: ' + JSON.stringify(lastIgnore));
        }
      } finally {
        isl.setIgnoreMouseEvents = origSetIgnore;
      }

      // Verify TranslationPane non-provider toggles save even when incomplete DeepL provider is drafted
      await page(sw, `[...document.querySelectorAll('.l-set-nav-item')].find(b => b.textContent.trim() === '翻译').click()`);
      await wait(250);
      const translationBeforeDraft = await page(sw, `window.desktop.getState().then(s => s.settings.translation)`);
      await page(sw, `[...document.querySelectorAll('.l-seg button')].find(b => b.textContent.includes('DeepL')).click()`);
      await wait(150);
      await page(sw, `document.querySelector('button[role="switch"][aria-label="复制即译"]').click()`);
      await wait(150);
      await page(sw, `[...document.querySelectorAll('.l-seg button')].find(b => b.textContent.includes('每次复制')).click()`);
      await wait(150);
      const transSaved = await page(sw, `window.desktop.getState().then(s => s.settings.translation)`);
      if (transSaved.copyTranslateEnabled !== false || transSaved.copyTranslateTrigger !== 'every-copy' || transSaved.provider !== translationBeforeDraft.provider) {
        throw Error('TranslationPane general controls failed to save with incomplete DeepL draft: ' + JSON.stringify(transSaved));
      }
      const stillShowsDeepL = await page(sw, `Boolean(document.getElementById('translation-deepl-key'))`);
      if (!stillShowsDeepL) {
        throw Error('TranslationPane lost incomplete DeepL draft state after saving copyTranslateEnabled');
      }
      // Restore defaults
      await page(sw, `[...document.querySelectorAll('.l-seg button')].find(b => b.textContent.includes('有道中英互译')).click()`);
      await page(sw, `document.querySelector('button[role="switch"][aria-label="复制即译"]').click()`);
      await page(sw, `[...document.querySelectorAll('.l-seg button')].find(b => b.textContent.includes('连按两次')).click()`);
      await wait(150);
      names.push(await save(sw, 'v4-b9-translation-youdao'));
      await page(sw, `document.querySelector('button[aria-label="默认翻译目标语言"]').click()`);
      await wait(100);
      const youdaoLangCount = await page(sw, `document.querySelectorAll('[role="listbox"][aria-label="默认翻译目标语言"] [role="option"]').length`);
      if (youdaoLangCount !== 3) throw Error('Youdao must offer only automatic, Chinese and English target languages');
      names.push(await save(sw, 'v4-b9-translation-youdao-languages'));
      await page(sw, `document.querySelector('button[aria-label="默认翻译目标语言"]').click()`);
      const translationBeforeCredentials = await page(sw, `window.desktop.getState().then(s => s.settings.translation)`);
      await page(sw, `window.desktop.saveTranslationSettings({ ...${JSON.stringify(translationBeforeCredentials)}, provider: 'deepl', deeplApiKey: 'ui-shot-deepl', googleApiKey: 'ui-shot-google' })`);
      await wait(120);
      const redactedTranslation = await page(sw, `window.desktop.getState().then(s => s.settings.translation)`);
      if (!redactedTranslation.hasDeepLCredential || !redactedTranslation.hasGoogleCredential || 'deeplApiKey' in redactedTranslation || 'googleApiKey' in redactedTranslation) throw Error('Translation credentials leaked to renderer or were not saved');
      if (await page(sw, `document.getElementById('translation-deepl-key').value`)) throw Error('Saved DeepL credential must not populate its input');
      names.push(await save(sw, 'v4-b9-translation-credentials-saved'));
      await page(sw, `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '清除已保存密钥').click()`);
      await wait(120);
      if (await page(sw, `window.desktop.getState().then(s => s.settings.translation.hasDeepLCredential)`)) throw Error('DeepL credential clear did not persist');
      names.push(await save(sw, 'v4-b9-translation-credentials-cleared'));
      await page(sw, `window.desktop.saveTranslationSettings({ ...${JSON.stringify(translationBeforeCredentials)}, deeplApiKey: '', googleApiKey: '' })`);
      await wait(150);

      // Verify Switch stays in sync when ScreenshotSettings rejects unchecking the last enabled action
      await page(sw, `[...document.querySelectorAll('.l-set-nav-item')].find(b => b.textContent.trim() === '截图、贴图与录屏').click()`);
      await ready(sw, `Boolean(document.querySelector('.l-shot-actions'))`);
      await wait(150);
      const initialActions = await page(
        sw,
        `[...document.querySelector('.l-shot-actions').querySelectorAll('button[role="switch"]')].map(b => b.getAttribute('aria-checked'))`
      );
      for (const idx of [1, 2]) {
        if (initialActions[idx] === 'true') {
          await page(sw, `document.querySelector('.l-shot-actions').querySelectorAll('button[role="switch"]')[${idx}].click()`);
          await wait(100);
        }
      }
      const remaining = await page(
        sw,
        `[...document.querySelector('.l-shot-actions').querySelectorAll('button[role="switch"]')].map(b => b.getAttribute('aria-checked'))`
      );
      const soleIdx = remaining.indexOf('true');
      if (soleIdx < 0) throw Error('Unexpected all-false screenshot actions: ' + JSON.stringify(remaining));
      await page(sw, `document.querySelector('.l-shot-actions').querySelectorAll('button[role="switch"]')[${soleIdx}].click()`);
      await wait(120);
      const afterSoleClick = await page(
        sw,
        `document.querySelector('.l-shot-actions').querySelectorAll('button[role="switch"]')[${soleIdx}].getAttribute('aria-checked')`
      );
      if (afterSoleClick !== 'true') {
        throw Error('Switch drifted out of sync when ScreenshotSettings prevented unchecking last action: ' + afterSoleClick);
      }
      // Restore initial action switches
      for (const idx of [1, 2]) {
        if (initialActions[idx] === 'true') {
          await page(
            sw,
            `(() => { const b = document.querySelector('.l-shot-actions').querySelectorAll('button[role="switch"]')[${idx}]; if (b.getAttribute('aria-checked') !== 'true') b.click(); })()`
          );
          await wait(100);
        }
      }

      sw.hide();

      // Voice Assistant floating capsule preview shots (chat + review + invite + confirm)
      const voice = globalThis.__lassoVoiceAssistant;
      if (voice) {
        const cap = voice.previewCapsuleForShots({
          phase: 'speaking',
          level: 0.72,
          personaName: '小伴',
          sessionTitle: '工作日早安叫醒',
          activeChannelLabel: 'Gemini 网页端',
          subtitle: '八点二十了，先把上午最顺手的那件事处理掉，顺便听两条今天的科技要闻吧。',
          isScheduledSession: true,
          sessionMode: 'chat',
          sessionLanguage: 'zh',
          reviewProgress: null,
          pendingReviewSummary: null,
          lastError: null
        });
        cap.showInactive();
        await ready(cap, `document.body.textContent.includes('工作日早安叫醒')`);
        await wait(200);
        names.push(await save(cap, 'v4-voice-capsule'));

        voice.previewCapsuleForShots({
          phase: 'speaking',
          level: 0.68,
          personaName: '小伴',
          sessionTitle: '每日复盘',
          subtitle: 'You spent two hours on infra cleanup—was that planned, or did you get pulled off track?',
          isScheduledSession: false,
          sessionMode: 'review',
          sessionLanguage: 'en',
          reviewProgress: { kind: 'daily', date: '2026-12-14', step: 2, stepLabel: '锐评对账' },
          pendingReviewSummary: null,
          lastError: null
        });
        await wait(250);
        const reviewOk = await page(
          cap,
          `(() => {
            const txt = document.body.textContent || '';
            const langBtn = document.querySelector('button.vc-lang[aria-label="切换中文或英语模式"]');
            return Boolean(langBtn) && txt.includes('每日复盘 · 2/3 锐评对账') && txt.includes('EN') && txt.includes('跳过此项') && txt.includes('立刻收尾') && txt.includes('结束');
          })()`
        );
        if (!reviewOk) throw Error('Voice capsule review state missing expected controls or badges');
        names.push(await save(cap, 'v4-voice-capsule-review'));

        voice.previewCapsuleForShots({
          phase: 'speaking',
          level: 0.48,
          personaName: '小伴',
          sessionTitle: '晚间复盘邀约',
          subtitle: '今天的复盘刚写好，要不要花 5 分钟语音过一遍？可以直接开口答我。',
          isScheduledSession: true,
          sessionMode: 'review_invite',
          sessionLanguage: 'zh',
          reviewProgress: null,
          pendingReviewSummary: null,
          lastError: null
        });
        await wait(250);
        const inviteOk = await page(
          cap,
          `(() => {
            const txt = document.body.textContent || '';
            return txt.includes('晚间复盘邀约') && txt.includes('用英语聊') && txt.includes('明天再说') && txt.includes('开始聊聊');
          })()`
        );
        if (!inviteOk) throw Error('Voice capsule invite state missing expected controls or badges');
        names.push(await save(cap, 'v4-voice-capsule-invite'));

        voice.previewCapsuleForShots({
          phase: 'thinking',
          level: 0.14,
          personaName: '小伴',
          sessionTitle: '确认写入补充',
          subtitle: '整理了 3 条要点，写进今天复盘的语音补充里行吗？',
          isScheduledSession: false,
          sessionMode: 'review_confirm',
          sessionLanguage: 'zh',
          reviewProgress: null,
          pendingReviewSummary: {
            reviewId: 'rev-demo-1',
            kind: 'daily',
            date: '2026-12-14',
            bullets: ['明天先完成语音复盘与服务端的联调，逐项核对写入结果、失败重试和取消流程；遇到阻塞先记录具体原因，午前同步进展，再安排后续开发，避免晚上临时补验收；如果接口返回失败，要保留尚未写入的内容供重试，并确认同一次补充不会重复写入，最后再检查另一台电脑上的复盘是否显示最新结果。', '晚间不再临时增加需求，收尾后留出半小时休息。', '本周先把已开始的功能验收完成，再安排下一批工作。'],
            memoryCandidates: ['偏好在上午完成最重要的联调与验收工作'],
            clientSessionId: 'demo-session-1',
            saving: false,
            saveError: null
          },
          lastError: null
        });
        await wait(250);
        const confirmOk = await page(
          cap,
          `(() => {
            const txt = document.body.textContent || '';
            const list = document.querySelector('.vc-review-bullets');
            const style = list && getComputedStyle(list);
            return window.innerWidth === 420 && window.innerHeight === 272 && list?.children.length === 3 && style.overflowY === 'auto' && style.webkitLineClamp === 'none' && list.scrollHeight > list.clientHeight && txt.includes('另提议 1 条待确认记忆') && txt.includes('确认写入补充') && txt.includes('继续补充') && txt.includes('不写入') && txt.includes('确认写入');
          })()`
        );
        if (!confirmOk) throw Error('Voice capsule confirm state missing expected controls, scrollable bullets or 420×272 bounds: ' + await page(cap, `JSON.stringify({ width: innerWidth, height: innerHeight, text: document.body.textContent, list: (() => { const el = document.querySelector('.vc-review-bullets'); return el && { count: el.children.length, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, clamp: getComputedStyle(el).webkitLineClamp, overflow: getComputedStyle(el).overflowY }; })() })`));
        const scrollOk = await page(cap, `(() => {
          const list = document.querySelector('.vc-review-bullets');
          list.scrollTop = list.scrollHeight;
          const bottom = list.lastElementChild.getBoundingClientRect().bottom;
          const ok = list.scrollTop > 0 && bottom <= list.getBoundingClientRect().bottom + 1;
          list.scrollTop = 0;
          return ok;
        })()`);
        if (!scrollOk) throw Error('Voice capsule confirmation cannot scroll to the final bullet');
        names.push(await save(cap, 'v4-voice-capsule-confirm'));

        // Verify confirm error & saving states briefly without altering saved shot list
        voice.previewCapsuleForShots({
          sessionMode: 'review_confirm',
          pendingReviewSummary: {
            reviewId: 'rev-demo-1',
            kind: 'daily',
            date: '2026-12-14',
            bullets: ['明日优先完成联调验证'],
            memoryCandidates: [],
            clientSessionId: 'demo-session-1',
            saving: false,
            saveError: '复盘服务暂不可用，请重试'
          }
        });
        await wait(150);
        const retryOk = await page(
          cap,
          `(() => {
            const txt = document.body.textContent || '';
            return txt.includes('复盘服务暂不可用，请重试') && txt.includes('重试写入');
          })()`
        );
        if (!retryOk) throw Error('Voice capsule confirm error state did not show error or 重试写入');

        cap.hide();
      }
      return names;
    }))
  );

  console.log('Desktop isolation', await main(() => global.uiShotsQuiet.verify()));
  console.log(`Saved ${saved.length} v4 shots to ${out}:\n` + saved.map(name => `  ${name}.png`).join('\n'));
  rmSync(join(out, 'runtime.log'), { force: true });
} finally {
  if (ws?.readyState === WebSocket.OPEN) {
    await Promise.race([
      main(({ app }) => {
        setTimeout(() => app.quit(), 50);
        return global.uiShotsQuiet?.verify();
      }).then(audit => { if (audit) console.log('Exit isolation', audit); }).catch(error => console.error(error.message)),
      sleep(1000)
    ]);
  }
  ws?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    await new Promise(resolve => {
      const terminate = setTimeout(() => child.kill('SIGKILL'), 3000);
      child.once('exit', () => {
        clearTimeout(terminate);
        resolve();
      });
      child.kill();
    });
  }
  rmSync(runtime, { recursive: true, force: true });
}
