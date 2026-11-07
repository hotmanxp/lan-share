'use strict';

/**
 * 持久 PTY 终端会话与服务。
 *
 * 移植自 opencc-web `packages/zai/src/server/services/terminal/`:
 *   - TerminalService  ↔ TerminalService.ts
 *   - TerminalSession  ↔ PtySession.ts
 *   - Follower         ↔ TerminalFollower.ts
 *
 * 与 zai 的关键差异:zai 服务端跑 headless-xterm + serialize addon 生成「整屏快照」,
 * 断线重连时把屏幕序列化成一段 ANSI 字符串。这里没有那两个依赖,改成
 * **raw 字节环形缓冲 + 客户端重放**:客户端收到 snapshot 帧后 term.reset() 再把
 * 缓冲里的原始字节喂给 xterm,重连后的可见屏幕一致。
 */

const crypto = require('node:crypto');
const pty = require('./pty.js');
const { discoverShells, resolveDefaultShell, resolveShellPath } = require('./shells.js');

/** 服务端与前端共用的上限(前端从 /api/terminal/environment 拿)。 */
const TERMINAL_LIMITS = {
  /** 同时存活的终端数上限。 */
  maxTerminals: 8,
  minCols: 2,
  maxCols: 500,
  minRows: 1,
  maxRows: 200,
  /** 单次输入(含粘贴)的 UTF-8 字节上限。 */
  maxInputBytes: 64 * 1024,
  /** xterm 回滚行数。 */
  scrollback: 1000,
  /** 关闭终端时 SIGTERM → SIGKILL 的宽限期。 */
  disposeGraceMs: 1000,
  /** 服务端保留的原始输出字节上限(用于断线重放)。 */
  rawBufferBytes: 512 * 1024,
  /** 单个 follower 的待发队列上限,超限直接断开(绝不阻塞 PTY 读数)。 */
  maxFollowerBytes: 2 * 1024 * 1024,
};

const TERMINAL_ID_PATTERN = /^[\w-]{1,128}$/;

/** 终端不存在 / 已被回收。 */
class TerminalNotFoundError extends Error {
  constructor(id) {
    super(`terminal not found: ${id}`);
    this.name = 'TerminalNotFoundError';
  }
}

/** 终端已关闭,不能再写。 */
class TerminalClosedError extends Error {
  constructor(message) {
    super(message || 'terminal is not running');
    this.name = 'TerminalClosedError';
  }
}

/** 单次输入超过上限。 */
class TerminalInputTooLargeError extends Error {
  constructor(bytes) {
    super(`terminal input exceeds ${TERMINAL_LIMITS.maxInputBytes} bytes (got ${bytes})`);
    this.name = 'TerminalInputTooLargeError';
  }
}

/** 终端数量超限。 */
class TerminalLimitError extends Error {
  constructor() {
    super(`too many terminals (max ${TERMINAL_LIMITS.maxTerminals})`);
    this.name = 'TerminalLimitError';
  }
}

/**
 * 一个 follower 的待发队列。
 * 消费过慢时宁可断开这个连接,也不能反过来卡住 PTY 读数。
 */
class Follower {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.queue = [];
    this.bytes = 0;
    this.waiter = null;
    this.closed = false;
    this.overflow = false;
  }

  push(frame) {
    if (this.closed) return;
    this.queue.push(frame);
    if (typeof frame.data === 'string') this.bytes += Buffer.byteLength(frame.data, 'utf8');
    if (this.bytes > this.maxBytes) {
      this.overflow = true;
      this.finish();
      return;
    }
    this.wake();
  }

  wake() {
    if (!this.waiter) return;
    const waiter = this.waiter;
    this.waiter = null;
    waiter();
  }

  finish() {
    this.closed = true;
    this.wake();
  }

  /** 逐帧吐出;队列空了且已关闭则结束。 */
  async *read(signal) {
    // abort 只注册一次:唤醒等待者,让循环在下一轮检查 aborted 时退出。
    if (signal) signal.addEventListener('abort', () => this.wake(), { once: true });
    for (;;) {
      if (signal && signal.aborted) return;
      if (this.queue.length > 0) {
        const frame = this.queue.shift();
        if (typeof frame.data === 'string') {
          this.bytes -= Buffer.byteLength(frame.data, 'utf8');
        }
        yield frame;
        continue;
      }
      if (this.closed) return;
      await new Promise((resolve) => {
        this.waiter = resolve;
      });
    }
  }
}

/** 一个持久 PTY 会话。 */
class TerminalSession {
  constructor(options) {
    const { id, shell, cwd, cols, rows } = options;
    this.info = {
      id,
      title: shell.name,
      shell,
      cwd,
      cols,
      rows,
      state: 'running',
      exitCode: null,
    };
    this.pty = pty.spawn({ shell, cwd, cols, rows });
    this.followers = new Set();
    /** 原始输出环形缓冲(按字节裁剪)。 */
    this.buffer = [];
    this.bufferBytes = 0;
    this.truncated = false;
    /** 串行化「快照 + 挂 follower」与「广播输出」,避免中间漏帧。 */
    this.operations = Promise.resolve();
    this.exited = false;
    this.closing = undefined;
    this.exitSettled = new Promise((resolve) => {
      this.resolveExit = resolve;
    });

    this.pty.onData((chunk) => this.output(chunk));
    this.pty.onExit(({ exitCode }) => this.finish(exitCode));
  }

  get running() {
    return this.info.state === 'running';
  }

  /**
   * 接入一个 follower:先给整屏快照(raw 字节),再按序推 output / state。
   * 断开只解绑,**不**杀终端进程 —— 收起面板/切 tab/刷新页面终端都还活着。
   */
  async *follow(signal) {
    const follower = new Follower(TERMINAL_LIMITS.maxFollowerBytes);
    const snapshot = await this.enqueue(() => {
      const frame = {
        type: 'snapshot',
        screen: this.buffer.join(''),
        truncated: this.truncated,
        info: this.info,
      };
      // 已退出的终端:交付快照后立即结束这条流,不让连接悬挂。
      if (this.exited || this.closing !== undefined) follower.finish();
      else this.followers.add(follower);
      return frame;
    });
    try {
      yield snapshot;
      yield* follower.read(signal);
      if (follower.overflow) {
        yield { type: 'error', message: '输出过快,连接已断开(重连可恢复当前屏幕)' };
      }
    } finally {
      this.followers.delete(follower);
      follower.finish();
    }
  }

  /** 原样写入 PTY 输入(含 Tab 补全、控制字符、粘贴)。 */
  write(data) {
    if (!this.running) throw new TerminalClosedError();
    const bytes = Buffer.byteLength(data, 'utf8');
    if (bytes > TERMINAL_LIMITS.maxInputBytes) throw new TerminalInputTooLargeError(bytes);
    this.pty.write(data);
  }

  /** 同步 PTY 尺寸;后端不支持时忽略。 */
  resize(cols, rows) {
    if (this.exited) return;
    this.pty.resize(cols, rows);
    this.info = { ...this.info, cols, rows };
    this.broadcast({ type: 'state', info: this.info });
  }

  /** 改展示名(不动 shell)。 */
  rename(title) {
    this.info = { ...this.info, title };
    this.broadcast({ type: 'state', info: this.info });
  }

  /** 幂等关闭:SIGTERM → 宽限期 → SIGKILL。 */
  close() {
    if (this.closing !== undefined) return this.closing;
    this.closing = (async () => {
      try {
        if (!this.exited) {
          try {
            this.pty.kill('SIGTERM');
          } catch {
            /* 已经退出 */
          }
          if (!(await this.settle(TERMINAL_LIMITS.disposeGraceMs))) {
            try {
              this.pty.kill('SIGKILL');
            } catch {
              /* 已经退出 */
            }
            await this.settle(TERMINAL_LIMITS.disposeGraceMs);
          }
        }
        await this.exitSettled;
      } finally {
        this.finish(this.info.exitCode);
      }
    })();
    return this.closing;
  }

  /** 等 exitSettled,超时返回 false。 */
  settle(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      timer.unref?.();
      void this.exitSettled.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  output(data) {
    if (!data || data.length === 0) return;
    // 环形缓冲:超过上限就丢最老的字节(重连后的屏幕可能不完整,靠 truncated 标记告知)。
    this.buffer.push(data);
    this.bufferBytes += Buffer.byteLength(data, 'utf8');
    while (this.bufferBytes > TERMINAL_LIMITS.rawBufferBytes && this.buffer.length > 1) {
      const dropped = this.buffer.shift();
      this.bufferBytes -= Buffer.byteLength(dropped, 'utf8');
      this.truncated = true;
    }
    void this.enqueue(() => {
      this.broadcast({ type: 'output', data });
    });
  }

  /** 进程退出收尾:保证「最后一段 output」先于 state 帧发出。 */
  finish(exitCode) {
    if (this.exited) return;
    this.exited = true;
    void this.enqueue(() => {
      this.info = { ...this.info, state: 'exited', exitCode: exitCode ?? null };
      this.broadcast({ type: 'state', info: this.info });
      for (const follower of this.followers) follower.finish();
      this.followers.clear();
      this.resolveExit();
    });
  }

  broadcast(frame) {
    for (const follower of this.followers) follower.push(frame);
  }

  enqueue(operation) {
    const pending = this.operations.then(operation);
    this.operations = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }
}

/** 全局终端服务:会话表 + 能力查询。 */
class TerminalService {
  constructor(options = {}) {
    this.sessions = new Map();
    this.cwd = options.cwd || process.cwd();
    // --shell 指定的是本机某个 shell 的路径;不在已安装清单里就退回默认 shell。
    const requested = options.shellPath ? resolveShellPath(options.shellPath) : undefined;
    this.defaultShell = requested || resolveDefaultShell();
  }

  /** 能力与上限(前端据此决定要不要禁用面板)。 */
  environment(cwd) {
    const available = pty.availability();
    return {
      cwd: cwd || this.cwd,
      available: available.available,
      backend: available.backend,
      unavailableReason: available.available ? undefined : available.reason,
      /** 后端降级时的说明(如「node-pty 未安装,已回退到 script」)。 */
      note: available.reason,
      hint: available.hint,
      supportsResize: available.supportsResize,
      maxCols: TERMINAL_LIMITS.maxCols,
      maxRows: TERMINAL_LIMITS.maxRows,
      maxInputBytes: TERMINAL_LIMITS.maxInputBytes,
      maxTerminals: TERMINAL_LIMITS.maxTerminals,
      scrollback: TERMINAL_LIMITS.scrollback,
    };
  }

  /** 本机已安装的 shell(`+` 菜单用)。 */
  shells() {
    const list = [];
    const seen = new Set();
    const add = (shell) => {
      if (!shell || seen.has(shell.path)) return;
      seen.add(shell.path);
      list.push(shell);
    };
    add(this.defaultShell);
    for (const shell of discoverShells()) add(shell);
    return list;
  }

  list() {
    return [...this.sessions.values()].map((session) => session.info);
  }

  get(id) {
    const session = this.sessions.get(id);
    if (!session) throw new TerminalNotFoundError(id);
    return session;
  }

  /**
   * 新建终端。
   * @param {{id?: string, shellPath?: string, cwd?: string, cols: number, rows: number}} options
   */
  create(options) {
    const id = options.id || `t-${crypto.randomBytes(6).toString('hex')}`;
    if (!TERMINAL_ID_PATTERN.test(id)) throw new Error('invalid terminal id');
    if (this.sessions.has(id)) {
      throw new Error(`terminal already exists: ${id}`);
    }
    if (this.sessions.size >= TERMINAL_LIMITS.maxTerminals) throw new TerminalLimitError();

    // shellPath 只接受本机已安装清单里的路径,不白名单之外的路径。
    const shell = options.shellPath ? resolveShellPath(options.shellPath) : this.defaultShell;
    if (!shell) throw new Error('no shell available on this machine');

    const cols = clamp(options.cols, TERMINAL_LIMITS.minCols, TERMINAL_LIMITS.maxCols);
    const rows = clamp(options.rows, TERMINAL_LIMITS.minRows, TERMINAL_LIMITS.maxRows);
    const cwd = options.cwd || this.cwd;

    // script 后端分配的 PTY 尺寸固定 80x24 且改不了:如实上报,
    // 前端才不会按容器宽度重排,导致 shell 在 80 列换行、屏幕上每行占两行。
    const resizable = pty.availability().supportsResize;
    const session = new TerminalSession({
      id,
      shell,
      cwd,
      cols: resizable ? cols : 80,
      rows: resizable ? rows : 24,
    });
    this.sessions.set(id, session);
    return session.info;
  }

  write(id, data) {
    this.get(id).write(data);
  }

  resize(id, cols, rows) {
    this.get(id).resize(
      clamp(cols, TERMINAL_LIMITS.minCols, TERMINAL_LIMITS.maxCols),
      clamp(rows, TERMINAL_LIMITS.minRows, TERMINAL_LIMITS.maxRows),
    );
  }

  rename(id, title) {
    this.get(id).rename(title);
  }

  async close(id) {
    const session = this.get(id);
    this.sessions.delete(id);
    await session.close();
  }

  /** 服务退出时统一收尾。 */
  async closeAll() {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(all.map((session) => session.close().catch(() => {})));
  }
}

function clamp(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

module.exports = {
  TerminalService,
  TerminalSession,
  TERMINAL_LIMITS,
  TerminalNotFoundError,
  TerminalClosedError,
  TerminalInputTooLargeError,
  TerminalLimitError,
};
