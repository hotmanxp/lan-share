# lan-share

局域网文件共享 + 终端服务。零依赖,只用 Node 内置模块。

一个端口同时提供:

- **文件下载** —— `share/` 目录挂成站点,支持 Range 断点续传
- **流式上传** —— 请求体原样落盘,边收边写,不进内存
- **bash/zsh 终端** —— 手机、平板在同一局域网里直接开一个真 PTY 终端

## 启动

```bash
node server.js
```

macOS 上也可以直接双击 `start.command`。

默认监听 `0.0.0.0:8876`,启动后终端里会打印本机局域网地址和二维码。

```
lan-share 已启动
  共享目录: /path/to/lan-share/share
  本机访问: http://localhost:8876
  局域网:   http://192.168.x.x:8876
  终端:     已启用(backend: node-pty)
  可用shell: /bin/zsh, /bin/bash
  ⚠️  终端未做鉴权:同一局域网内的任何设备都能执行命令
```

## 选项

```
  -p, --port <n>    监听端口(默认 8876;PORT 环境变量同效)
      --host <h>    监听地址(默认 0.0.0.0,所有网卡)
  -r, --root <dir>  共享目录(默认 ./share)
      --shell <p>   终端默认 shell 路径(默认取 $SHELL)
      --commands <f> 常用命令清单文件(默认 data/commands.json)
      --no-terminal 关掉终端功能,只做文件共享
  -h, --help        显示本帮助
```

> 同一台机器上跑多个实例时,给它们各自的 `--commands <file>`
> (或 `LAN_SHARE_COMMANDS_FILE` 环境变量),否则几个进程会互相覆盖对方的命令清单。

## 终端

页面底部是 dock,两个 tab:**文件** / **终端**。

终端是真 PTY(`node-pty`),不是伪终端:

- 多个终端 tab 并存,各自独立
- shell 状态(`export` / 别名 / 函数)与工作目录跨命令保持
- `vim` / `htop` 这类全屏程序能正常跑
- 终端尺寸跟着浏览器窗口走,`tput cols` 会跟着变

手机上点终端区域唤起键盘(也可以点标签条右侧的键盘图标按钮)。

### 手机端操作

手机上没物理键盘,所以终端面板把常用操作直接摆在拇指够得着的地方:

- **状态在标签条右侧** —— cwd、`● 运行`、`● 已连接` 都在终端面板顶部那一行,不再单独占一条底部状态栏
- **按键条**(终端画面正下方)—— `Ctrl+C` / `Ctrl+D` / `Ctrl+Z` / `Ctrl+L` / `Ctrl+A` / `Ctrl+E` /
  `Ctrl+U` / `Ctrl+K` / `Ctrl+W` / `Ctrl+R` / `Tab` / `Esc` / 上下左右 / `Home` / `End` /
  `PgUp` / `PgDn`,外加 `/` `|` `-` `~` 几个常用符号。
  手机上(竖屏窄 / 横屏矮)会**换行铺开成多行**,不用横滑就能点全;宽屏才是单行横向滚动
- **常用命令**(按键条上面一行)—— 自己存一批命令,点一下就执行(先 `Ctrl+U` 清行,再打命令回车)。
  点 `+` 打开弹窗增删改。清单存在服务端 `data/commands.json`,在 Mac 上存一次,
  手机扫码就能用,换设备、刷新页面都不丢

软键盘弹起时 dock 会按 `visualViewport` 自动顶上来,按键条不会被键盘盖住。
dock 右下角的 `⛶` 可以把面板拉满屏,终端画面能占更多高度。

常用命令的 HTTP 接口:

```
GET    /api/terminal/commands        列出全部
POST   /api/terminal/commands        新增 { label, command }
POST   /api/terminal/commands/<id>   修改 { label, command }
DELETE /api/terminal/commands/<id>   删除
```

### PTY 后端

| 后端 | 何时使用 | 说明 |
|---|---|---|
| `node-pty` | 默认 | 原生模块,支持 resize。仓库里已 vendor  darwin-arm64 / darwin-x64 两个 prebuild |
| `script` | node-pty 装不上时自动回退 | 用系统自带 `script` 命令分配 PTY,零依赖。**不支持 resize**,PTY 固定 80×24 |

换平台需要重新编译原生模块:

```bash
npm install node-pty
```

### ⚠️ 安全

终端**不做鉴权** —— 同一局域网内的任何设备扫码就能拿到这台机器的 shell。
只在可信网络里用;需要的话用 `--no-terminal` 关掉终端,或用防火墙限制端口来源。

## 打包

```bash
./pack-lan-share.sh
```

产出 `share/lan-share-YYYYMMDD.zip`(不含 `share/` 本身),解压到另一台机器、
装好 Node 18+ 即可运行。

## 目录

```
server.js          HTTP 服务与路由
lib/pty.js         PTY 抽象(node-pty 优先 / script 回退)
lib/terminal.js    终端会话与服务
lib/commands.js    常用命令清单(存 data/commands.json)
lib/shells.js      本机 shell 探测
lib/qr.js          二维码生成
public/index.html  页面(底部 dock:文件 / 终端)
public/terminal.js 终端客户端(xterm.js)
public/vendor/     vendored 的 xterm.js(未压缩 UMD 构建)
node_modules/      vendored 的 node-pty
data/              运行时数据(常用命令清单),不进版本库
```
