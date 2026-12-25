import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import type { LanMobileWebState } from '../../shared/lan-sync';
import type { ClipboardHistoryPanel } from '../island-clipboard';
import { MiB } from './wire';
import { qrSvg } from './qr';

const page = `<!doctype html><html lang="zh-Hans"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Lasso · 手机互传</title><style>
:root{--bg:#faf9f5;--ink:#141413;--clay:#d97757;--font-ui:system-ui,sans-serif;--font-display:serif;--line:#dedbd2}
body{background:var(--bg);color:var(--ink);font:16px/1.5 var(--font-ui);max-width:36rem;margin:auto;padding:24px}
h1,h2{font:normal 23px var(--font-display)}h2{margin-top:32px;font-size:19px}
button,label,textarea{font:inherit;padding:10px 14px;border:1px solid var(--line);border-radius:9px;color:inherit;background:white}
textarea{box-sizing:border-box;width:100%;resize:vertical}button,label{display:inline-block;cursor:pointer;margin:8px 6px 0 0}
#send{background:var(--clay);color:white;border-color:var(--clay)}article{border-top:1px solid var(--line);padding:14px 0;overflow-wrap:anywhere;white-space:pre-wrap}
img{max-width:100%;max-height:240px}output{display:block;margin-top:10px}
</style><h1>Lasso · 手机互传</h1><textarea id="draft" rows="4" placeholder="输入要发到电脑的文字"></textarea>
<button id="send">发送文字</button><label>发送图片<input id="photo" hidden type="file" accept="image/png,image/jpeg,image/webp,image/gif"></label>
<output role="status"></output><h2>电脑剪贴板</h2><button id="refresh">刷新</button><main></main>
<script>
const $=s=>document.querySelector(s),root=location.pathname,statusLine=$('output');
async function request(path,body){
  const r=await fetch(root+path,body?{method:'POST',body}:{});if(!r.ok)throw Error(r.status===403?'链接已失效，请重新扫码':'操作失败，请检查内容或网络');return r;
}
async function refresh(){
  const list=await (await request('/recent')).json(),main=$('main');main.replaceChildren();
  for(const item of list){
    const row=document.createElement('article');
    if(item.kind==='text'){
      const text=document.createElement('div');text.textContent=item.text;row.append(text);
      const btn=document.createElement('button');btn.textContent='复制';btn.onclick=async()=>{
        try{if(navigator.clipboard)await navigator.clipboard.writeText(item.text);
        else{const r=document.createRange();r.selectNodeContents(text);const sel=getSelection();sel.removeAllRanges();sel.addRange(r);if(!document.execCommand('copy'))throw Error();}
        statusLine.textContent='已复制';}catch{statusLine.textContent='请长按文字复制';}};row.append(btn);
    }else{
      const a=document.createElement('a'),img=document.createElement('img');a.href=root+'/image/'+item.id;img.src=root+'/thumb/'+item.id;img.loading='lazy';img.alt='查看原图';a.append(img);row.append(a);
    }
    main.append(row);
  }
}
function run(job){job().catch(e=>statusLine.textContent=e.message);}
async function send(path,body){await request(path,body);statusLine.textContent='已发送到电脑剪贴板';await refresh();}
$('#send').onclick=()=>run(async()=>{if($('#draft').value.trim()){await send('/text',$('#draft').value);$('#draft').value='';}});
$('#photo').onchange=e=>run(async()=>{const file=e.target.files[0];if(file)await send('/image',file);e.target.value='';});
$('#refresh').onclick=()=>run(refresh);run(refresh);
</script></html>`;

export class MobileWeb {
  private server?: Server;
  private path = '';
  state: LanMobileWebState = { enabled: false, url: null, qrSvg: null };
  constructor(
    private history: ClipboardHistoryPanel,
    private limit: () => number,
    private receive: (kind: 'text' | 'image', bytes: Buffer) => Promise<void>,
    private host?: string
  ) {}
  async start() {
    if (this.server) return;
    const server = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; img-src 'self'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'"
      );
      this.handle(req, res).catch(() => {
        res.writeHead(400).end();
      });
    });
    server.maxConnections = 16;
    server.listen(0, this.host ?? '0.0.0.0');
    await once(server, 'listening');
    this.server = server;
    try {
      this.refresh();
    } catch (error) {
      this.close();
      throw error;
    }
  }
  refresh() {
    const address = this.server?.address();
    if (!address || typeof address === 'string') throw Error('请先启用手机互传');
    const interfaces = Object.entries(networkInterfaces()).sort(
      ([a], [b]) => Number(b.startsWith('en')) - Number(a.startsWith('en'))
    );
    const host =
      this.host ??
      interfaces.flatMap(([, entries]) => entries ?? []).find((x) => x.family === 'IPv4' && !x.internal)?.address;
    if (!host) throw Error('未找到局域网地址');
    this.path = '/mobile/' + randomBytes(16).toString('hex');
    const url = 'http://' + host + ':' + address.port + this.path;
    this.state = { enabled: true, url, qrSvg: qrSvg(url) };
  }
  close() {
    this.path = '';
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
    this.state = { enabled: false, url: null, qrSvg: null };
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = req.url ?? '',
      token = this.path;
    if (!token || (url !== token && !url.startsWith(token + '/'))) return res.writeHead(403).end();
    const route = url.slice(token.length);
    if (req.method === 'GET') {
      if (!route) return res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' }).end(page);
      const rows = [...this.history.syncEntries(this.limit(), false).values()];
      if (route === '/recent')
        return res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(rows.map(({ id, kind, text }) => ({ id, kind, text }))));
      const match = route.match(/^\/(image|thumb)\/([\da-f-]+)$/);
      const entry = match && rows.find((e) => e.id === match[2] && e.kind === 'image');
      if (entry) {
        const bytes = await this.history.syncBytes(entry, match[1] === 'thumb');
        return res.writeHead(200, { 'Content-Type': 'image/png' }).end(bytes);
      }
    }
    if (req.method === 'POST' && (route === '/text' || route === '/image')) {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > (route === '/image' ? 32 : 1) * MiB) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      if (token !== this.path) return res.writeHead(403).end();
      const data = Buffer.concat(chunks);
      if (!data.length) return res.writeHead(400).end();
      await this.receive(route === '/image' ? 'image' : 'text', data);
      return res.writeHead(200).end('ok');
    }
    res.writeHead(404).end();
  }
}
