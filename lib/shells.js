'use strict';

/**
 * 本机 shell 发现。
 *
 * 移植自 opencc-web `packages/zai/src/server/services/terminal/shells.ts`:
 * POSIX 用 `-i` 起交互式 shell —— **读用户自己的 rc**(oh-my-zsh 主题、别名、
 * 补全、PATH 都在里面),要的是用户熟悉的环境,不是干净沙箱。
 */

const fs = require('node:fs');
const path = require('node:path');

/** 新建终端时可选的 shell 候选。 */
const SHELL_CANDIDATES = ['zsh', 'bash', 'fish', 'pwsh'];

/** 路径存在且可执行。 */
function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 在 PATH 里解析命令名(已是绝对路径的直接用)。 */
function which(command) {
  if (command.includes('/')) return isExecutable(command) ? command : undefined;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/** 从可执行文件路径推导 profile。 */
function profile(file, name) {
  const base = name || path.basename(file);
  const kind = base.toLowerCase().replace(/\.exe$/u, '');
  const args = kind === 'cmd' ? [] : kind === 'pwsh' ? ['-NoLogo'] : ['-i'];
  return { path: file, name: kind, args };
}

/** 归一化去重 key(realpath 优先)。 */
function dedupeKey(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

/** 系统默认 shell:优先 `$SHELL`,否则回退到常见位置。 */
function resolveDefaultShell() {
  const declared = process.env.SHELL;
  if (declared && isExecutable(declared)) return profile(declared);
  for (const candidate of ['/bin/zsh', '/bin/bash', '/bin/sh']) {
    const resolved = which(candidate);
    if (resolved) return profile(resolved);
  }
  return undefined;
}

/** 已安装的 shell,默认 shell 排第一。 */
function discoverShells() {
  const shells = new Map();
  const add = (shell) => {
    if (!shell) return;
    const key = dedupeKey(shell.path);
    if (!shells.has(key)) shells.set(key, shell);
  };
  add(resolveDefaultShell());
  for (const candidate of SHELL_CANDIDATES) {
    const resolved = which(candidate);
    if (resolved) add(profile(resolved));
  }
  return [...shells.values()];
}

/**
 * 解析前端 `+` 菜单传来的 shellPath。
 * @returns 位于候选清单内的 profile;否则 undefined(不白名单之外的路径)。
 */
function resolveShellPath(shellPath) {
  if (!shellPath) return undefined;
  return discoverShells().find((shell) => shell.path === shellPath);
}

module.exports = { discoverShells, resolveDefaultShell, resolveShellPath };
