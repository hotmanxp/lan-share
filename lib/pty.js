'use strict';

/**
 * PTY 抽象:node-pty 优先,系统 `script` 命令回退。
 *
 * 为什么要有回退:node-pty 是原生模块(带 .node 二进制),换平台/换 Node 大版本
 * 可能装不上,而 lan-share 的卖点是「解压即用」。系统 `script` 也能分配真 PTY,
 * macOS/BSD 自带,零依赖 —— 代价是不支持 resize(PTY 尺寸固定 80x24)。
 *
 * 两个后端对外是同一套接口,调用方不需要知道底下用的是哪个:
 *   onData(cb) / onExit(cb) / write(str) / resize(cols,rows) / kill(signal)
 *
 * 参考 opencc-web `packages/zai/src/server/services/terminal/PtySession.ts`。
 */

const { spawn: spawnChild } = require('node:child_process');
const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');

/** node-pty 只加载一次;缺失时降级而不是抛错。 */
let nodePtyModule;

/** @returns {object|null} node-pty 模块;不可用返回 null。 */
function loadNodePty() {
  if (nodePtyModule === undefined) {
    try {
      // eslint-disable-next-line global-require
      nodePtyModule = require('node-pty');
    } catch {
      nodePtyModule = null;
    }
  }
  return nodePtyModule;
}

/** 系统 script 命令的位置(BSD/macOS 与 Linux 都在 /usr/bin)。 */
function findScript() {
  for (const candidate of ['/usr/bin/script', '/bin/script']) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* 试下一个 */
    }
  }
  return undefined;
}

/**
 * 终端环境变量:透传完整登录环境,用户的 shell 必须拿到 nvm/pyenv/PATH。
 * 额外补 TERM/COLORTERM,否则 shell 只给最朴素的输出。
 */
function ptyEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  return env;
}

/**
 * 能力探测。
 * @returns {{available: boolean, backend: string|null, reason?: string, hint?: string, supportsResize: boolean}}
 */
function availability() {
  const nodePty = loadNodePty();
  if (nodePty) {
    return { available: true, backend: 'node-pty', supportsResize: true };
  }
  const scriptPath = findScript();
  if (scriptPath) {
    return {
      available: true,
      backend: 'script',
      supportsResize: false,
      reason: 'node-pty 未安装,已回退到系统 script 命令',
      hint: '想要终端自适应窗口宽度,可在 lan-share 目录执行 npm install node-pty 装上原生模块',
    };
  }
  return {
    available: false,
    backend: null,
    supportsResize: false,
    reason: '既没有 node-pty,系统也没有 script 命令',
    hint: '请安装 node-pty(npm install node-pty),或换一台有 script 命令的机器',
  };
}

/** node-pty 后端:真正的 PTY,支持 resize 与全屏程序。 */
function spawnNodePty(pty, options) {
  const child = pty.spawn(options.shell.path, options.shell.args, {
    name: 'xterm-256color',
    cols: options.cols,
    rows: options.rows,
    cwd: options.cwd,
    env: ptyEnv(),
  });
  return {
    backend: 'node-pty',
    supportsResize: true,
    pid: child.pid,
    onData: (cb) => child.onData(cb),
    onExit: (cb) => child.onExit(cb),
    write: (data) => child.write(data),
    resize: (cols, rows) => child.resize(cols, rows),
    kill: (signal) => child.kill(signal),
  };
}

/** shell 单引号转义(拼 bash -c 命令行用)。 */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * script 后端:零依赖真 PTY,但尺寸固定。
 *
 * 为什么绕一层 bash:`script` 会对自己 stdin 做 tcgetattr,只有「终端」和
 * **真 pipe**(errno=ENOTTY)能过。Node 的 child_process 管道在 macOS 上是
 * socketpair(ENOTSUP),FIFO 也是 ENOTSUP —— 两者都会被 script 判死。
 * `cat | script ...` 让 bash 在中间造一根真 pipe,script 才肯跑。
 */
function spawnScript(scriptPath, options) {
  const isBsd = process.platform === 'darwin';
  const command = isBsd
    ? `cat | ${shellQuote(scriptPath)} -q /dev/null ${shellQuote(options.shell.path)} ${options.shell.args.map(shellQuote).join(' ')}`
    : `cat | ${shellQuote(scriptPath)} -q -c ${shellQuote([options.shell.path, ...options.shell.args].join(' '))} /dev/null`;
  const child = spawnChild('/bin/bash', ['-c', command], {
    cwd: options.cwd,
    env: ptyEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // script 把会话内容写到 stdout;stderr(报错之类)并进来,免得丢消息。
  child.stderr.on('data', (chunk) => child.stdout.emit('data', chunk));
  // 进程退出后再写 stdin 会 EPIPE,吞掉即可(退出状态由 onExit 报)。
  child.stdin.on('error', () => {});
  // 用 StringDecoder 解码,避免多字节字符被 chunk 边界切坏。
  const decoder = new StringDecoder('utf8');
  return {
    backend: 'script',
    supportsResize: false,
    pid: child.pid,
    onData: (cb) =>
      child.stdout.on('data', (chunk) => {
        const text = decoder.write(chunk);
        if (text) cb(text);
      }),
    onExit: (cb) =>
      child.on('exit', (code, signal) => cb({ exitCode: code === null ? null : code, signal })),
    write: (data) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.stdin.write(data);
    },
    resize: () => {
      /* script 分配的 PTY 尺寸不可改,忽略 */
    },
    kill: (signal) => {
      try {
        child.kill(signal);
      } catch {
        /* 已经死了 */
      }
    },
  };
}

/**
 * 起一个 PTY 会话。
 * @param {{shell: {path: string, name: string, args: string[]}, cwd: string, cols: number, rows: number}} options
 */
function spawn(options) {
  const nodePty = loadNodePty();
  if (nodePty) return spawnNodePty(nodePty, options);
  const scriptPath = findScript();
  if (!scriptPath) {
    throw new Error('PTY 不可用:既没有 node-pty,系统也没有 script 命令');
  }
  return spawnScript(scriptPath, options);
}

module.exports = { availability, spawn };
