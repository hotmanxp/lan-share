/* global Terminal, FitAddon */
/**
 * 局域网终端前端。
 *
 * 参考 opencc-web `packages/zai/src/web/src/components/splitPane/`:
 *   - BashTab.tsx     → 这里的终端标签条(多终端 tab + 新建 + shell 选择)
 *   - TerminalView.tsx → 这里的 xterm 生命周期(SSE 合帧写屏、fit + resize 上报)
 *
 * 与 zai 的差异:服务端不跑 headless-xterm,断线重连时给的是 **raw 字节**,
 * 客户端 term.reset() 后把字节重放给 xterm,可见屏幕与服务端一致。
 */
(() => {
  const $ = (id) => document.getElementById(id);
  const dock = $('dock');
  const paneTerminal = $('paneTerminal');
  const termHost = $('termHost');
  const termTabs = $('termTabs');
  const termStatus = $('termStatus');
  const termCommands = $('termCommands');
  const termKeys = $('termKeys');

  /** 环境能力(可用性/上限);拉不到时终端面板禁用。 */
  let env = null;
  /** 本机可用 shell,给「新建终端」下拉用。 */
  let shells = [];
  /** id → session */
  const sessions = new Map();
  let activeId = null;
  /** 常用命令清单(服务端存,跨设备共享)。 */
  let commands = [];
  /** 服务端是否支持常用命令接口(旧版服务端没有这个路由)。 */
  let commandsOk = false;

  const THEME = {
    background: '#0b0d11',
    foreground: '#e6e8ee',
    cursor: '#4c8dff',
    cursorAccent: '#0b0d11',
    selectionBackground: 'rgba(76,141,255,0.35)',
  };

  async function api(path, options) {
    const res = await fetch(path, options);
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      /* 非 JSON 响应:交给下面的 status 判断 */
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  const postJson = (path, body) =>
    api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });

  /** 往 PTY 写原始字节(按键条和 xterm 的键盘输入走同一条路)。 */
  function sendData(sess, data) {
    if (!sess || !data) return Promise.resolve();
    return postJson(`/api/terminal/${encodeURIComponent(sess.info.id)}/write`, { data }).catch(() => {
      /* 终端可能刚退出,忽略:后续 state 帧会把 UI 切到 exited */
    });
  }

  /**
   * 手机上没物理键盘,把这些控制键直接摆在屏幕底部。
   * 序列按普通光标模式给(readline 默认),bash/zsh 都认。
   */
  const KEYS = [
    { label: 'Ctrl+C', seq: '\x03', title: '中断当前命令' },
    { label: 'Ctrl+D', seq: '\x04', title: 'EOF / 退出' },
    { label: 'Ctrl+Z', seq: '\x1a', title: '挂起' },
    { label: 'Ctrl+L', seq: '\x0c', title: '清屏' },
    { label: 'Ctrl+A', seq: '\x01', title: '移到行首' },
    { label: 'Ctrl+E', seq: '\x05', title: '移到行尾' },
    { label: 'Ctrl+U', seq: '\x15', title: '删到行首' },
    { label: 'Ctrl+K', seq: '\x0b', title: '删到行尾' },
    { label: 'Ctrl+W', seq: '\x17', title: '删前一个词' },
    { label: 'Ctrl+R', seq: '\x12', title: '反向历史搜索' },
    { label: 'Tab', seq: '\t', title: '补全' },
    { label: 'Esc', seq: '\x1b', title: '取消 / 退出编辑' },
    { label: '↑', seq: '\x1b[A', title: '上一条历史' },
    { label: '↓', seq: '\x1b[B', title: '下一条历史' },
    { label: '←', seq: '\x1b[D', title: '光标左移' },
    { label: '→', seq: '\x1b[C', title: '光标右移' },
    { label: 'Home', seq: '\x1b[H', title: '行首' },
    { label: 'End', seq: '\x1b[F', title: '行尾' },
    { label: 'PgUp', seq: '\x1b[5~', title: '上翻' },
    { label: 'PgDn', seq: '\x1b[6~', title: '下翻' },
    { label: '/', seq: '/', title: '路径分隔符' },
    { label: '|', seq: '|', title: '管道' },
    { label: '-', seq: '-', title: '选项前缀' },
    { label: '~', seq: '~', title: '家目录' },
  ];

  function buildKeyRow() {
    for (const key of KEYS) {
      const btn = document.createElement('button');
      btn.className = 'key-btn';
      btn.type = 'button';
      btn.textContent = key.label;
      btn.title = key.title;
      btn.addEventListener('click', () => {
        btn.blur();
        sendData(sessions.get(activeId), key.seq);
      });
      termKeys.append(btn);
    }
  }

  // ── 终端标签条 ────────────────────────────────────────────────

  /**
   * 标签条**增量更新**,不整条重建。
   *
   * 之前每次 state 帧都把 chip 全销毁重建,正在被点的 × 按钮会在
   * mousedown 与 mouseup 之间被换掉,click 事件随旧元素一起消失 ——
   * 表现为「点了关闭,终端没关」。
   */
  const chipEls = new Map();
  let shellSelect = null;
  let chipsBox = null;

  function buildChip(sess) {
    const chip = document.createElement('div');
    chip.className = 'term-chip';
    chip.title = sess.info.shell.path;
    const label = document.createElement('span');
    label.className = 'label';
    const close = document.createElement('span');
    close.className = 'x';
    close.textContent = '×';
    close.title = '关闭终端';
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      closeTerminal(sess.info.id);
    });
    chip.append(label, close);
    chip.addEventListener('click', () => setActive(sess.info.id));
    return chip;
  }

  function renderTabs() {
    if (!shellSelect && shells.length > 0) {
      shellSelect = document.createElement('select');
      shellSelect.className = 'term-shell';
      shellSelect.title = '选择 shell 新建终端';
      for (const shell of shells) {
        const option = document.createElement('option');
        option.value = shell.path;
        option.textContent = shell.name;
        shellSelect.append(option);
      }
      shellSelect.addEventListener('change', () => {
        const picked = shellSelect.value;
        shellSelect.selectedIndex = 0;
        createTerminal(picked);
      });
      termTabs.append(shellSelect);
    }
    if (!chipsBox) {
      chipsBox = document.createElement('div');
      chipsBox.className = 'term-chips';
      termTabs.append(chipsBox);
    }

    // 已关掉的终端:摘掉 chip。
    for (const [id, el] of chipEls) {
      if (!sessions.has(id)) {
        el.remove();
        chipEls.delete(id);
      }
    }
    // 其余 chip 只改文案与选中态,DOM 节点保持不动(点了才不会丢)。
    for (const sess of sessions.values()) {
      let chip = chipEls.get(sess.info.id);
      if (!chip) {
        chip = buildChip(sess);
        chipEls.set(sess.info.id, chip);
        chipsBox.append(chip);
      }
      chip.classList.toggle('is-active', sess.info.id === activeId);
      const label = chip.querySelector('.label');
      if (label.textContent !== sess.info.title) label.textContent = sess.info.title;
    }
  }

  /** cwd 太长时只留最后一段(窄屏用),完整路径挂 title 上。 */
  function shortPath(cwd) {
    const parts = String(cwd || '').split('/').filter(Boolean);
    if (!parts.length) return '/';
    if (parts.length === 1) return '/' + parts[0];
    return '…/' + parts[parts.length - 1];
  }

  function renderStatus() {
    termStatus.textContent = '';
    const add = (text, cls) => {
      const span = document.createElement('span');
      span.textContent = text;
      if (cls) span.className = cls;
      termStatus.append(span);
      return span;
    };

    if (!env) {
      add('终端未初始化');
    } else if (!env.available) {
      add('终端不可用:' + (env.unavailableReason || 'PTY 未就绪'), 'err');
      if (env.hint) add(env.hint);
    } else {
      const sess = sessions.get(activeId);
      if (!sess) {
        add('还没有终端,用左上角下拉新建一个');
      } else {
        const cwd = add('', 'cwd');
        cwd.title = sess.info.cwd;
        const full = document.createElement('span');
        full.className = 'cwd-full';
        full.textContent = sess.info.cwd;
        const short = document.createElement('span');
        short.className = 'cwd-short';
        short.textContent = shortPath(sess.info.cwd);
        cwd.append(full, short);
        add(sess.info.state === 'running' ? '● 运行' : `● 退出(${sess.info.exitCode ?? '—'})`,
          sess.info.state === 'running' ? 'ok' : '');
        if (sess.conn === 'live') add('● 已连接', 'ok');
        else if (sess.conn === 'error') add('● 断开', 'err');
        if (env.backend === 'script') add('script 后端,不支持自适应宽度');
      }
    }
    // 窄屏上状态条会被裁掉,完整文案挂 title 上。
    termStatus.title = termStatus.textContent;
  }

  // ── 会话 ──────────────────────────────────────────────────────

  /** 高频输出攒到下一帧一次性写入,避免每 chunk 一次重排。 */
  function scheduleFlush(sess, callback) {
    if (typeof requestAnimationFrame === 'function') {
      const handle = requestAnimationFrame(callback);
      return () => cancelAnimationFrame(handle);
    }
    const handle = setTimeout(callback, 16);
    return () => clearTimeout(handle);
  }

  function applyInfo(sess, info) {
    sess.info = info;
    if (sess.term && (sess.term.cols !== info.cols || sess.term.rows !== info.rows)) {
      sess.term.resize(info.cols, info.rows);
    }
    if (sess.term) sess.term.options.disableStdin = info.state !== 'running';
    renderTabs();
    renderStatus();
  }

  function openSession(info) {
    const host = document.createElement('div');
    host.className = 'term-host is-hidden';
    termHost.append(host);

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Menlo, Consolas, monospace',
      scrollback: (env && env.scrollback) || 1000,
      minimumContrastRatio: 4.5,
      theme: THEME,
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(host);
    fit.fit();

    const sess = {
      info,
      term,
      fit,
      host,
      es: null,
      conn: 'connecting',
      pending: '',
      cancelFlush: null,
      resizeTimer: null,
    };

    term.onData((data) => {
      sendData(sess, data);
    });

    const observer = new ResizeObserver(() => fitAndReport(sess));
    observer.observe(host);

    sessions.set(info.id, sess);
    sess.observer = observer;
    connect(sess);
    return sess;
  }

  function connect(sess) {
    if (sess.es) sess.es.close();
    const source = new EventSource(`/api/terminal/${encodeURIComponent(sess.info.id)}/events`);
    sess.es = source;
    source.onopen = () => {
      sess.conn = 'live';
      renderStatus();
    };
    source.onerror = () => {
      // 终端正常退出时浏览器也会报 error,别把已退出误报成连接故障。
      sess.conn = sess.info.state === 'running' ? 'error' : 'exited';
      renderStatus();
    };
    source.onmessage = (event) => {
      let frame;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }
      if (frame.type === 'snapshot') {
        sess.term.reset();
        applyInfo(sess, frame.info);
        sess.term.write(frame.screen || '');
        if (frame.truncated) {
          sess.term.write('\r\n\x1b[33m[输出缓冲已截断,当前屏幕可能不完整]\x1b[0m\r\n');
        }
        return;
      }
      if (frame.type === 'output') {
        sess.pending += frame.data;
        if (sess.cancelFlush) return;
        sess.cancelFlush = scheduleFlush(sess, () => {
          sess.cancelFlush = null;
          const buffered = sess.pending;
          sess.pending = '';
          if (buffered) sess.term.write(buffered);
        });
        return;
      }
      if (frame.type === 'state') {
        applyInfo(sess, frame.info);
        return;
      }
      sess.conn = 'error';
      renderStatus();
    };
  }

  /** 按容器尺寸调整 xterm,并把新尺寸上报服务端(防抖 120ms)。 */
  function fitAndReport(sess) {
    if (!sess || !sess.fit || !sess.term) return;
    if (sess.info.id !== activeId) return;
    if (!paneTerminal.classList.contains('is-active')) return;
    // script 后端的 PTY 尺寸固定,前端跟着改会把 80 列的输出拉成两行。
    if (env && env.supportsResize === false) return;
    const dims = sess.fit.proposeDimensions();
    if (!dims) return;
    const cols = Math.min(dims.cols, (env && env.maxCols) || 500);
    const rows = Math.min(dims.rows, (env && env.maxRows) || 200);
    if (cols < 2 || rows < 1) return;
    if (cols === sess.term.cols && rows === sess.term.rows) return;
    sess.term.resize(cols, rows);
    clearTimeout(sess.resizeTimer);
    sess.resizeTimer = setTimeout(() => {
      postJson(`/api/terminal/${encodeURIComponent(sess.info.id)}/resize`, { cols, rows }).catch(() => {
        /* 已退出 / 被别处关闭:忽略 */
      });
    }, 120);
  }

  function fitActive() {
    const sess = sessions.get(activeId);
    if (sess) fitAndReport(sess);
  }

  function setActive(id, focus = true) {
    activeId = id;
    for (const sess of sessions.values()) {
      sess.host.classList.toggle('is-hidden', sess.info.id !== id);
    }
    renderTabs();
    renderStatus();
    const sess = sessions.get(id);
    if (sess) {
      // 刚显示出来的终端要重绘一次,否则渲染器还停在隐藏时的 0 尺寸。
      sess.term.refresh();
      fitActive();
      if (focus) sess.term.focus();
    }
  }

  async function createTerminal(shellPath) {
    try {
      const info = await postJson('/api/terminal/create', {
        id: `t-${Math.random().toString(36).slice(2, 10)}`,
        shellPath,
        cols: 100,
        rows: 30,
      });
      const sess = openSession(info);
      setActive(info.id);
      return sess;
    } catch (err) {
      termStatus.textContent = '新建终端失败:' + err.message;
      return null;
    }
  }

  async function closeTerminal(id) {
    const sess = sessions.get(id);
    if (!sess) return;
    // 先把关闭请求发出去,服务端才尽早结束 shell 进程;UI 的清理不等它。
    const closing = postJson(`/api/terminal/${encodeURIComponent(id)}/close`, {}).catch(() => {
      /* 服务端可能已经回收了 */
    });
    sessions.delete(id);
    if (sess.es) sess.es.close();
    if (sess.observer) sess.observer.disconnect();
    sess.term.dispose();
    sess.host.remove();
    if (activeId === id) {
      const next = sessions.keys().next();
      activeId = next.done ? null : next.value;
      if (activeId) setActive(activeId, false);
    }
    renderTabs();
    renderStatus();
    await closing;
  }

  // ── 常用命令 ──────────────────────────────────────────────────

  async function loadCommands() {
    try {
      const data = await api('/api/terminal/commands');
      commands = data.commands || [];
      commandsOk = true;
    } catch {
      commands = [];
      commandsOk = false;
    }
    renderCommands();
  }

  function renderCommands() {
    termCommands.textContent = '';
    // 服务端还没重启(新接口不存在)时,如实说明,别摆一个点不动的 + 按钮。
    if (!commandsOk) {
      const note = document.createElement('span');
      note.className = 'cmd-note';
      note.textContent = '常用命令不可用(服务端需要重启)';
      termCommands.append(note);
      return;
    }
    const add = document.createElement('button');
    add.className = 'cmd-chip is-add';
    add.type = 'button';
    add.textContent = '+';
    add.title = '管理常用命令';
    add.addEventListener('click', openCommandModal);
    termCommands.append(add);
    for (const cmd of commands) {
      const chip = document.createElement('button');
      chip.className = 'cmd-chip';
      chip.type = 'button';
      chip.textContent = cmd.label;
      chip.title = cmd.command;
      chip.addEventListener('click', () => runCommand(cmd));
      termCommands.append(chip);
    }
  }

  /** 点一下就跑:先 Ctrl+U 清掉当前行,再打命令 + 回车。 */
  function runCommand(cmd) {
    const sess = sessions.get(activeId);
    if (!sess) return;
    sendData(sess, '\x15' + cmd.command + '\r');
  }

  const cmdModal = $('cmdModal');
  let editingId = null;

  function openCommandModal() {
    editingId = null;
    $('cmdLabel').value = '';
    $('cmdText').value = '';
    $('cmdSave').textContent = '添加';
    $('cmdError').textContent = '';
    renderCommandList();
    cmdModal.classList.add('is-open');
  }

  function closeCommandModal() {
    cmdModal.classList.remove('is-open');
  }

  function startEditCommand(cmd) {
    editingId = cmd.id;
    $('cmdLabel').value = cmd.label;
    $('cmdText').value = cmd.command;
    $('cmdSave').textContent = '保存';
    $('cmdError').textContent = '';
    $('cmdText').focus();
  }

  function renderCommandList() {
    const list = $('cmdList');
    list.textContent = '';
    if (!commands.length) {
      const empty = document.createElement('div');
      empty.className = 'modal-empty';
      empty.textContent = '还没有命令,在上面填一条。';
      list.append(empty);
      return;
    }
    for (const cmd of commands) {
      const row = document.createElement('div');
      row.className = 'modal-row';
      const main = document.createElement('div');
      main.className = 'modal-row-main';
      const name = document.createElement('b');
      name.textContent = cmd.label;
      const text = document.createElement('span');
      text.className = 'modal-row-sub';
      text.textContent = cmd.command;
      main.append(name, text);
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.textContent = '编辑';
      edit.addEventListener('click', () => startEditCommand(cmd));
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'err';
      del.textContent = '删除';
      del.addEventListener('click', () => deleteCommand(cmd));
      row.append(main, edit, del);
      list.append(row);
    }
  }

  async function saveCommand() {
    const label = $('cmdLabel').value.trim();
    const text = $('cmdText').value.trim();
    $('cmdError').textContent = '';
    try {
      if (editingId) {
        await postJson(`/api/terminal/commands/${encodeURIComponent(editingId)}`, { label, command: text });
      } else {
        await postJson('/api/terminal/commands', { label, command: text });
      }
      await loadCommands();
      closeCommandModal();
    } catch (err) {
      $('cmdError').textContent = err.message;
    }
  }

  async function deleteCommand(cmd) {
    $('cmdError').textContent = '';
    try {
      await api(`/api/terminal/commands/${encodeURIComponent(cmd.id)}`, { method: 'DELETE' });
      if (editingId === cmd.id) {
        editingId = null;
        $('cmdLabel').value = '';
        $('cmdText').value = '';
        $('cmdSave').textContent = '添加';
      }
      await loadCommands();
      renderCommandList();
    } catch (err) {
      $('cmdError').textContent = err.message;
    }
  }

  $('cmdModalClose').addEventListener('click', closeCommandModal);
  $('cmdSave').addEventListener('click', saveCommand);
  $('cmdReset').addEventListener('click', () => {
    editingId = null;
    $('cmdLabel').value = '';
    $('cmdText').value = '';
    $('cmdSave').textContent = '添加';
    $('cmdError').textContent = '';
  });
  $('cmdText').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveCommand();
    }
  });
  cmdModal.addEventListener('click', (event) => {
    if (event.target === cmdModal) closeCommandModal();
  });

  // ── dock 交互 ─────────────────────────────────────────────────

  document.querySelectorAll('.dock-tab').forEach((button) => {
    button.addEventListener('click', () => {
      const pane = button.dataset.pane;
      document.querySelectorAll('.dock-tab').forEach((other) => {
        other.classList.toggle('is-active', other === button);
      });
      document.querySelectorAll('.pane').forEach((other) => {
        other.classList.toggle('is-active', other.id === `pane${pane[0].toUpperCase()}${pane.slice(1)}`);
      });
      if (pane === 'terminal') {
        // 第一次打开终端面板时,顺手建一个,省一次点击。
        if (sessions.size === 0 && env && env.available) createTerminal(shells[0] && shells[0].path);
        setTimeout(fitActive, 0);
      }
    });
  });

  $('dockToggle').addEventListener('click', () => {
    const collapsed = dock.classList.toggle('collapsed');
    document.body.classList.toggle('dock-collapsed', collapsed);
    $('dockToggle').textContent = collapsed ? '⌃' : '⌄';
    if (!collapsed) setTimeout(fitActive, 0);
  });

  $('dockFull').addEventListener('click', () => {
    dock.classList.toggle('fullscreen');
    setTimeout(fitActive, 0);
  });

  // 手机上没有物理键盘,点这个按钮唤起系统键盘(xterm 的隐藏 textarea)。
  $('termKeyboard').addEventListener('click', () => {
    const sess = sessions.get(activeId);
    if (sess && sess.term) sess.term.focus();
  });

  /**
   * 手机软键盘弹起时,fixed 的 dock 会被键盘盖住 —— 底部的按键条正好是最需要
   * 看见的东西。按 visualViewport 算出被遮住的高度写进 --kb,把 dock 顶上来。
   */
  function syncKeyboardInset() {
    const vv = window.visualViewport;
    if (!vv) return;
    const apply = () => {
      const overlap = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop));
      const inset = Math.min(overlap, window.innerHeight * 0.6);
      document.documentElement.style.setProperty('--kb', `${Math.round(inset)}px`);
    };
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
    apply();
  }

  // ── 启动 ──────────────────────────────────────────────────────

  async function init() {
    try {
      env = await api('/api/terminal/environment');
    } catch (err) {
      env = { available: false, unavailableReason: err.message || '终端不可用' };
    }
    try {
      shells = (await api('/api/terminal/shells')).shells || [];
    } catch {
      shells = [];
    }
    buildKeyRow();
    loadCommands();
    syncKeyboardInset();
    renderTabs();
    renderStatus();
    if (!env.available) return;

    // 刷新页面后把服务端还活着的终端恢复出来。
    try {
      const list = (await api('/api/terminal/list')).terminals || [];
      for (const info of list) {
        const sess = openSession(info);
        sess.conn = 'connecting';
      }
      // 恢复出来的终端不抢焦点(免得手机上直接弹出键盘)。
      if (list.length > 0) setActive(list[0].id, false);
    } catch {
      /* 恢复失败不阻塞使用 */
    }
  }

  init();
})();
