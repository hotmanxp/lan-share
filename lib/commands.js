'use strict';

/**
 * 常用命令清单:手机端终端的「点一下就跑」按钮。
 *
 * 存服务端而不是 localStorage —— 在 Mac 上存一次,手机扫码就能用;
 * 换设备、清缓存都不会丢。
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const COMMAND_LIMITS = {
  /** 清单条数上限。 */
  maxCommands: 60,
  /** 名称长度上限。 */
  maxLabel: 40,
  /** 命令长度上限。 */
  maxCommand: 400,
};

/** 去掉控制字符(命令必须是单行)。 */
function cleanText(value, max) {
  return String(value ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, max);
}

class CommandStore {
  /** @param {string} filePath 落盘位置 */
  constructor(filePath) {
    this.file = filePath;
    this.commands = [];
    this.ready = null;
  }

  /** 首次访问时读一次文件;缺失或损坏都当空清单。 */
  async load() {
    if (!this.ready) {
      this.ready = this.readFile().catch(() => {
        // 读失败(文件正被删、写到一半、磁盘抖了一下)不要把空清单缓存住,
        // 否则这一整个进程生命周期都返回空。下次访问会再读一次。
        this.ready = null;
        this.commands = [];
      });
    }
    await this.ready;
    return this.commands;
  }

  /** 读文件并填 commands;读不了或 JSON 坏了就抛,交给 load() 处理。 */
  async readFile() {
    const raw = await fsp.readFile(this.file, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed && parsed.commands) ? parsed.commands : [];
    this.commands = list
      .filter((item) => item && typeof item.command === 'string')
      .map((item) => ({
        id: String(item.id || crypto.randomUUID()),
        label: cleanText(item.label, COMMAND_LIMITS.maxLabel),
        command: cleanText(item.command, COMMAND_LIMITS.maxCommand),
        createdAt: item.createdAt || new Date().toISOString(),
      }))
      .filter((item) => item.command)
      .slice(0, COMMAND_LIMITS.maxCommands);
  }

  list() {
    return this.commands.map((item) => ({ ...item }));
  }

  async create({ label, command }) {
    await this.load();
    const text = this.validate(command);
    if (this.commands.length >= COMMAND_LIMITS.maxCommands) {
      throw new Error(`最多 ${COMMAND_LIMITS.maxCommands} 条命令`);
    }
    const item = {
      id: crypto.randomUUID(),
      label: cleanText(label, COMMAND_LIMITS.maxLabel) || text.slice(0, COMMAND_LIMITS.maxLabel),
      command: text,
      createdAt: new Date().toISOString(),
    };
    this.commands.push(item);
    await this.persist();
    return { ...item };
  }

  async update(id, { label, command }) {
    await this.load();
    const item = this.commands.find((entry) => entry.id === id);
    if (!item) throw new Error('命令不存在');
    const text = this.validate(command);
    const nextLabel = cleanText(label, COMMAND_LIMITS.maxLabel);
    if (nextLabel) item.label = nextLabel;
    item.command = text;
    await this.persist();
    return { ...item };
  }

  async remove(id) {
    await this.load();
    const before = this.commands.length;
    this.commands = this.commands.filter((entry) => entry.id !== id);
    if (this.commands.length === before) throw new Error('命令不存在');
    await this.persist();
  }

  /** 命令必须是非空单行文本。 */
  validate(command) {
    const raw = String(command ?? '');
    if (/[\r\n]/.test(raw)) throw new Error('命令不能换行');
    const text = cleanText(raw, COMMAND_LIMITS.maxCommand);
    if (!text) throw new Error('命令不能为空');
    return text;
  }

  /** 原子落盘:先写临时文件再 rename,中途断电不会留半个 JSON。 */
  async persist() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ commands: this.commands }, null, 2), 'utf8');
    await fsp.rename(tmp, this.file);
  }
}

module.exports = { CommandStore, COMMAND_LIMITS };
