#!/usr/bin/env node
'use strict';

/**
 * lan-share —— 局域网文件共享 + 终端服务
 *
 * 把一个目录(默认脚本同级的 share/)挂成局域网可访问的站点:
 *   - 下载:GET  /d/<文件名>      流式下发,支持 Range 断点续传
 *   - 上传:POST /api/upload      请求体原样落盘,边收边写,不进内存
 *   - 列表:GET  /api/files       JSON
 *   - 页面:GET  /                自带上传 UI,手机浏览器直接用
 *   - 终端:GET  /api/terminal/*  局域网 bash/zsh 终端(REST 下发命令 + SSE 回流输出)
 *
 * 零依赖,只用 node 内置模块:
 *   node server.js
 *   node server.js -p 9000 --root /some/dir
 *
 * 终端依赖 node-pty(原生模块,已随包 vendor);装不上时自动回退到系统 script 命令,
 * 见 lib/pty.js。
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { encode: encodeQr, renderSvg: renderQrSvg } = require('./lib/qr.js');
const {
  TerminalService,
  TerminalNotFoundError,
  TerminalClosedError,
  TerminalInputTooLargeError,
  TerminalLimitError,
} = require('./lib/terminal.js');
const { CommandStore } = require('./lib/commands.js');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.bz2': 'application/x-bzip2',
  '.xz': 'application/x-xz',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.apk': 'application/vnd.android.package-archive',
  '.dmg': 'application/x-apple-diskimage',
  '.iso': 'application/x-iso9660-image',
  '.sh': 'text/x-shellscript',
  '.log': 'text/plain; charset=utf-8',
};

function usage() {
  console.log(`lan-share —— 局域网文件共享 + 终端服务

用法:
  node server.js [选项]

选项:
  -p, --port <n>    监听端口(默认 8876;PORT 环境变量同效)
      --host <h>    监听地址(默认 0.0.0.0,所有网卡)
  -r, --root <dir>  共享目录(默认 ./share)
      --shell <p>   终端默认 shell 路径(默认取 $SHELL)
      --commands <f> 常用命令清单文件(默认 data/commands.json)
      --no-terminal 关掉终端功能,只做文件共享
  -h, --help        显示本帮助`);
}

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT) || 8876,
    host: process.env.HOST || '0.0.0.0',
    root: null,
    shell: null,
    commandsFile: null,
    terminal: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-p' || arg === '--port') opts.port = Number(argv[(i += 1)]);
    else if (arg === '--host') opts.host = argv[(i += 1)];
    else if (arg === '-r' || arg === '--root') opts.root = argv[(i += 1)];
    else if (arg === '--shell') opts.shell = argv[(i += 1)];
    else if (arg === '--commands') opts.commandsFile = argv[(i += 1)];
    else if (arg === '--no-terminal') opts.terminal = false;
    else if (arg === '-h' || arg === '--help') {
      usage();
      process.exit(0);
    } else {
      console.error(`未知参数: ${arg}`);
      usage();
      process.exit(2);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    console.error('端口不合法');
    process.exit(2);
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const ROOT = path.resolve(opts.root || path.join(__dirname, 'share'));
const PUBLIC_DIR = path.join(__dirname, 'public');

/** 终端服务;--no-terminal 时为 null,相关路由直接 404。 */
let terminalService = null;

/**
 * 常用命令清单(手机端终端的「点一下就跑」按钮)。
 * 落在服务端 data/commands.json,换设备、刷新页面都不丢。
 * 同一台机器上跑多个实例时用 --commands / LAN_SHARE_COMMANDS_FILE 分开,
 * 否则两个进程会互相覆盖对方的清单。
 */
const commandStore = new CommandStore(
  path.resolve(
    opts.commandsFile || process.env.LAN_SHARE_COMMANDS_FILE || path.join(__dirname, 'data', 'commands.json'),
  ),
);

/** URL 里的 id 解码;非法编码返回 null。 */
function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** 文件名净化:去路径分隔符、去控制字符、去前导点,截断到合理长度 */
function safeName(raw) {
  let name = String(raw ?? '');
  try {
    name = decodeURIComponent(name);
  } catch {
    /* 不是合法百分号编码就按原样处理 */
  }
  name = name.replace(/[\\/]/g, '_').replace(/[\x00-\x1f\x7f]/g, '').trim();
  name = name.replace(/^\.+/, '');
  if (!name) return null;
  if (name.length > 180) {
    const ext = path.extname(name);
    name = name.slice(0, 180 - ext.length) + ext;
  }
  return name;
}

/** 把名字解析到共享根目录内,越界返回 null */
function resolveInside(name) {
  const full = path.resolve(ROOT, name);
  const rel = path.relative(ROOT, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

function asciiFallback(name) {
  // Content-Disposition 的 filename= 只能是 ASCII,中文名走 filename*=UTF-8'' 那份
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return ascii || 'download';
}

async function listFiles() {
  const entries = await fsp.readdir(ROOT, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(ROOT, entry.name);
    let st;
    try {
      st = await fsp.stat(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    files.push({ name: entry.name, size: st.size, mtime: st.mtime.toISOString() });
  }
  files.sort((a, b) => b.mtime.localeCompare(a.mtime));
  return files;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

/** 读 JSON 请求体;超过 limit 字节直接断,不让恶意请求把内存吃满。 */
function readJsonBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error(`invalid json body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 静态文件(public/ 下的 vendor 资源等)。
 * 路径解析后必须仍在 PUBLIC_DIR 内,防目录穿越。
 */
async function serveStatic(res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    return sendText(res, 400, 'bad path');
  }
  const full = path.resolve(PUBLIC_DIR, rel);
  const inside = path.relative(PUBLIC_DIR, full);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
    return sendText(res, 403, 'forbidden');
  }
  let st;
  try {
    st = await fsp.stat(full);
  } catch {
    return sendText(res, 404, 'not found');
  }
  if (!st.isFile()) return sendText(res, 404, 'not found');
  const type = MIME[path.extname(full).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': st.size,
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(full).pipe(res);
}

async function serveIndex(res) {
  const html = await fsp.readFile(path.join(PUBLIC_DIR, 'index.html'));
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': html.length,
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

/**
 * 页面对外可达的地址:优先用请求里的 Host(用户已经是从某个地址打开的),
 * 走 localhost 时回落到本机局域网 IP —— 二维码要的是手机能打开的那个地址。
 */
function publicUrl(req) {
  const host = req.headers.host || '';
  const hostname = host.replace(/:\d+$/, '');
  const loopback = !hostname || /^(localhost|127(\.\d+){3}|\[::1\]|::1)$/i.test(hostname);
  if (!loopback) return `http://${host}`;
  const lan = lanAddresses()[0];
  return lan ? `http://${lan}:${opts.port}` : `http://localhost:${opts.port}`;
}

function serveQr(req, res) {
  const target = publicUrl(req);
  const { matrix } = encodeQr(target, { ecl: 'M' });
  const svg = renderQrSvg(matrix, { scale: 8, margin: 4 });
  res.writeHead(200, {
    'Content-Type': 'image/svg+xml; charset=utf-8',
    'Content-Length': Buffer.byteLength(svg),
    'Cache-Control': 'no-store',
  });
  res.end(svg);
}

async function handleDownload(req, res, rawName) {
  const name = safeName(rawName);
  if (!name) return sendText(res, 400, '文件名不合法');
  const full = resolveInside(name);
  if (!full) return sendText(res, 400, '文件名不合法');

  let st;
  try {
    st = await fsp.stat(full);
  } catch {
    return sendText(res, 404, '文件不存在');
  }
  if (!st.isFile()) return sendText(res, 404, '文件不存在');

  const type = MIME[path.extname(full).toLowerCase()] || 'application/octet-stream';
  const disposition =
    `attachment; filename="${asciiFallback(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`;

  let start = 0;
  let end = st.size - 1;
  let status = 200;
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (m) {
      if (m[1] === '' && m[2] !== '') {
        start = Math.max(0, st.size - Number(m[2]));
        end = st.size - 1;
      } else if (m[1] !== '') {
        start = Number(m[1]);
        end = m[2] === '' ? st.size - 1 : Math.min(Number(m[2]), st.size - 1);
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return res.end();
      }
      status = 206;
    }
  }

  res.writeHead(status, {
    'Content-Type': type,
    'Content-Disposition': disposition,
    'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes',
    ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${st.size}` } : {}),
    'Cache-Control': 'no-store',
  });

  const stream = fs.createReadStream(full, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

async function handleUpload(req, res, url) {
  const raw =
    req.headers['x-file-name'] || url.searchParams.get('name') || url.searchParams.get('filename');
  const name = safeName(raw);
  if (!name) return sendJson(res, 400, { ok: false, error: '缺少文件名' });
  const finalPath = resolveInside(name);
  if (!finalPath) return sendJson(res, 400, { ok: false, error: '文件名不合法' });

  const existed = await fsp
    .stat(finalPath)
    .then(() => true)
    .catch(() => false);

  // 先写临时文件,收完再改名:中途断线不会留下半个文件占用共享目录
  const tmpPath = path.join(ROOT, `.upload-${crypto.randomBytes(6).toString('hex')}.part`);
  const out = fs.createWriteStream(tmpPath);
  try {
    await pipeline(req, out);
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    return sendJson(res, 500, { ok: false, error: `写入失败: ${err.message}` });
  }

  const size = out.bytesWritten;
  if (size === 0) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    return sendJson(res, 400, { ok: false, error: '空文件' });
  }

  await fsp.rename(tmpPath, finalPath);
  console.log(
    `[upload] ${name}  ${(size / 1048576).toFixed(2)} MB  ${existed ? '(覆盖)' : '(新建)'}  from ${req.socket.remoteAddress}`,
  );
  return sendJson(res, 200, { ok: true, name, size, replaced: existed });
}

/** 终端路由的错误 → HTTP 状态码。 */
function terminalError(res, err) {
  if (err instanceof TerminalNotFoundError) return sendJson(res, 404, { error: err.message });
  if (err instanceof TerminalClosedError) return sendJson(res, 409, { error: err.message });
  if (err instanceof TerminalInputTooLargeError) return sendJson(res, 400, { error: err.message });
  if (err instanceof TerminalLimitError) return sendJson(res, 409, { error: err.message });
  const message = (err && err.message) || String(err);
  if (message.includes('not available') || message.includes('PTY 不可用')) {
    return sendJson(res, 503, { error: message });
  }
  return sendJson(res, 400, { error: message });
}

/**
 * 终端路由。路径与 opencc-web 的 /api/terminal/* 对齐,方便以后同步上游。
 * @returns {Promise<boolean>} 是否已处理该请求。
 */
async function handleTerminal(req, res, url) {
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments[0] !== 'api' || segments[1] !== 'terminal') return false;
  if (!terminalService) {
    sendJson(res, 404, { error: '终端功能未启用(--no-terminal)' });
    return true;
  }

  // 集合级路由是 /api/terminal/<action>,单项路由是 /api/terminal/<id>/<sub>。
  const action = segments[2] || '';
  const sub = segments[3] || '';

  if (req.method === 'GET' && action === 'environment') {
    sendJson(res, 200, terminalService.environment(url.searchParams.get('cwd') || undefined));
    return true;
  }
  if (req.method === 'GET' && action === 'shells') {
    sendJson(res, 200, { shells: terminalService.shells() });
    return true;
  }
  if (req.method === 'GET' && action === 'list') {
    sendJson(res, 200, { terminals: terminalService.list() });
    return true;
  }
  if (req.method === 'POST' && action === 'create') {
    try {
      const body = await readJsonBody(req);
      const info = terminalService.create({
        id: typeof body.id === 'string' ? body.id : undefined,
        shellPath: typeof body.shellPath === 'string' ? body.shellPath : undefined,
        cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
        cols: Number(body.cols) || 80,
        rows: Number(body.rows) || 24,
      });
      sendJson(res, 200, info);
    } catch (err) {
      terminalError(res, err);
    }
    return true;
  }
  // 常用命令清单:集合级路由,与具体终端无关。
  if (action === 'commands') {
    const cmdId = safeDecode(sub);
    try {
      if (req.method === 'GET' && !cmdId) {
        await commandStore.load();
        sendJson(res, 200, { commands: commandStore.list() });
        return true;
      }
      if (req.method === 'POST' && !cmdId) {
        const body = await readJsonBody(req);
        const item = await commandStore.create({ label: body.label, command: body.command });
        sendJson(res, 200, { ok: true, command: item });
        return true;
      }
      if (req.method === 'POST' && cmdId) {
        const body = await readJsonBody(req);
        const item = await commandStore.update(cmdId, { label: body.label, command: body.command });
        sendJson(res, 200, { ok: true, command: item });
        return true;
      }
      if (req.method === 'DELETE' && cmdId) {
        await commandStore.remove(cmdId);
        sendJson(res, 200, { ok: true });
        return true;
      }
    } catch (err) {
      sendJson(res, 400, { error: (err && err.message) || String(err) });
      return true;
    }
    sendText(res, 404, 'not found');
    return true;
  }
  if (!sub) {
    sendText(res, 404, 'not found');
    return true;
  }
  const id = safeDecode(action);
  if (!id) {
    sendText(res, 400, 'bad terminal id');
    return true;
  }
  if (req.method === 'POST' && sub === 'write') {
    try {
      const body = await readJsonBody(req);
      terminalService.write(id, typeof body.data === 'string' ? body.data : '');
      sendJson(res, 200, { ok: true });
    } catch (err) {
      terminalError(res, err);
    }
    return true;
  }
  if (req.method === 'POST' && sub === 'resize') {
    try {
      const body = await readJsonBody(req);
      terminalService.resize(id, Number(body.cols), Number(body.rows));
      sendJson(res, 200, { ok: true });
    } catch (err) {
      terminalError(res, err);
    }
    return true;
  }
  if (req.method === 'POST' && sub === 'rename') {
    try {
      const body = await readJsonBody(req);
      const title = String(body.title || '').trim();
      if (!title || title.length > 120) throw new Error('title 长度需在 1-120 之间');
      terminalService.rename(id, title);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      terminalError(res, err);
    }
    return true;
  }
  if (req.method === 'POST' && sub === 'close') {
    try {
      await terminalService.close(id);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      terminalError(res, err);
    }
    return true;
  }
  if (req.method === 'GET' && sub === 'events') {
    await streamTerminalEvents(req, res, id);
    return true;
  }
  sendText(res, 404, 'not found');
  return true;
}

/** SSE 输出流:首帧 snapshot,随后 output / state。断开不杀终端。 */
async function streamTerminalEvents(req, res, id) {
  let session;
  try {
    session = terminalService.get(id);
  } catch (err) {
    terminalError(res, err);
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  const send = (frame) => {
    if (res.writableEnded) return;
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  };
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(`: ping ${Date.now()}\n\n`);
  }, 15000);
  heartbeat.unref?.();
  const controller = new AbortController();
  // 用 res 的 close 判断客户端断开;req 的 close 在请求体读完时就会来,会误杀长连接。
  res.on('close', () => controller.abort());
  try {
    for await (const frame of session.follow(controller.signal)) send(frame);
  } catch (err) {
    send({ type: 'error', message: (err && err.message) || String(err) });
  } finally {
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const route = async () => {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return await serveIndex(res);
    }
    if (await handleTerminal(req, res, url)) return;
    if (req.method === 'GET' && url.pathname === '/api/files') {
      return sendJson(res, 200, { ok: true, files: await listFiles() });
    }
    if (req.method === 'GET' && url.pathname === '/qr.svg') {
      return serveQr(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/api/info') {
      return sendJson(res, 200, { ok: true, url: publicUrl(req), port: opts.port });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/d/')) {
      return await handleDownload(req, res, url.pathname.slice(3));
    }
    if (req.method === 'POST' && url.pathname === '/api/upload') {
      return await handleUpload(req, res, url);
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'HEAD' && url.pathname.startsWith('/d/')) {
      res.writeHead(200, { 'Accept-Ranges': 'bytes' });
      return res.end();
    }
    // 其余 GET 走 public/ 静态资源(/vendor/xterm/* 等)。
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      return await serveStatic(res, url.pathname);
    }
    return sendText(res, 404, 'not found');
  };

  route().catch((err) => {
    console.error('[error]', err);
    if (!res.headersSent) sendText(res, 500, 'server error');
    else res.destroy();
  });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${opts.port} 已被占用,换个端口试试: node server.js -p ${opts.port + 1}`);
  } else if (err.code === 'EACCES') {
    console.error(`没有权限监听端口 ${opts.port},1024 以下需要特权`);
  } else {
    console.error('服务启动失败:', err.message);
  }
  process.exit(1);
});

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

async function main() {
  await fsp.mkdir(ROOT, { recursive: true });

  if (opts.terminal) {
    // 终端默认落在 lan-share 自己的目录(不是 share/),提示符形如
    // `ethan@xxx lan-share %`;要进共享目录自己 cd 过去。
    terminalService = new TerminalService({ cwd: __dirname, shellPath: opts.shell });
    const env = terminalService.environment(__dirname);
    if (!env.available) {
      console.error(`  终端不可用: ${env.unavailableReason}`);
      console.error(`  ${env.hint}`);
    }
  }

  server.listen(opts.port, opts.host, () => {
    const addrs = lanAddresses();
    console.log('lan-share 已启动');
    console.log(`  共享目录: ${ROOT}`);
    console.log(`  本机访问: http://localhost:${opts.port}`);
    for (const addr of addrs) console.log(`  局域网:   http://${addr}:${opts.port}`);
    if (addrs.length === 0) console.log('  (没找到局域网 IPv4 地址,检查一下网络连接)');

    if (opts.terminal && terminalService) {
      const env = terminalService.environment(__dirname);
      if (env.available) {
        console.log(`  终端:     已启用(backend: ${env.backend})`);
        const shells = terminalService.shells();
        if (shells.length > 0) {
          console.log(`  可用shell: ${shells.map((s) => s.path).join(', ')}`);
        }
        if (env.backend === 'script') {
          console.log(`  (${env.note};${env.hint})`);
        }
        console.log('  ⚠️  终端未做鉴权:同一局域网内的任何设备都能执行命令');
      }
    } else if (opts.terminal) {
      console.log('  终端:     不可用');
    } else {
      console.log('  终端:     已关闭(--no-terminal)');
    }
  });
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log('\n收到退出信号,关闭服务…');
    const done = () => process.exit(0);
    if (terminalService) {
      terminalService.closeAll().catch(() => {}).finally(done);
    } else {
      done();
    }
    server.close(() => {});
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

main().catch((err) => {
  console.error('启动失败:', err.message);
  process.exit(1);
});
