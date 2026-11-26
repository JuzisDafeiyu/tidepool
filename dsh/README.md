# dsh 环境同步（跨机器）

## 为什么需要这个

dsh 的 profile 在 `~/.dsh/profiles/desktop`，**不在仓库里**，git 同步不到。  
所以两台电脑会出现「家里装了这个插件、外地没装」的环境漂移。

这个目录把 profile 的**声明**纳入仓库，用一条命令还原：

| 文件 | 作用 |
|---|---|
| `cordis.patch.yml` | profile 的 patch 层（模型、UI 偏好；机器无关） |
| `setup.mjs` | 生成 `package.json` + 复制 patch + `pnpm install` + 重建 junction |

`node_modules` 不入库（太大），由 `pnpm install` 现场还原。

## 用法（换机器 / 换路径后都跑一次）

```bash
git pull
node dsh/setup.mjs
```

然后**重启 DeepSeek Harness**（host 侧插件是启动时加载的；**`setup.mjs` 不会替我重启**）。

> **⚠ `setup.mjs` 会用仓库的 `dsh/cordis.patch.yml` 覆盖活 profile 的 `cordis.patch.yml`**，而两份现在**已经不一样**：活档里有一段「本机追加」（baidu 模型路由、`permission` 默认 full-access、38090 的 web 代理、`session-query-sqlite`、`xi-dialog`/`xi-phone` 的 `privateSessionId`、`xi-live2d`、`xi-stickers` 等），仓库源里没有。直接跑会把它们冲掉（模型可能不可用、每个工具都要审批、`recall_past` 索引配置丢失）。**换机前先比对两份、把活档追加段回写进 `dsh/cordis.patch.yml`，或先备份 `~/.dsh/profiles/desktop/cordis.patch.yml`；只在真正换机 / 换克隆路径时跑。** 详见 `README.md` §2 注。

dsh 装在候选目录之外时（例如 `D:\A大肥鱼\home\dsh`），先指给脚本：

```bash
set DSH_HOME=D:\A大肥鱼\home\dsh
node dsh/setup.mjs
```

## 它会做什么

1. 自动找 dsh 安装目录（`D:/deepseek`、`Program Files` 等），用 dsh 自带的 Node / pnpm——**不受本机 Node 版本影响**（系统 Node 现在是 **v24.16.0**，20261126 实测；但脚本仍一律用 dsh 自带 Node/pnpm，不依赖系统 Node 版本）。
2. 生成 `~/.dsh/profiles/desktop/package.json`，依赖路径按**当前仓库位置**算（所以换盘、换目录都不用改）。
3. 复制 `cordis.patch.yml`（旧文件备份为 `.bak-setup`，可随时回退）。
4. `pnpm install` 装 npm 依赖，再**重建 xi-\* 的 junction**（兜住 pnpm 的跨盘 `link:` 路径 bug）。
5. `[2b/4]` 把 `xi-bundle/profiles/xi.cordis.patch.yml` 部署成 `~/.dsh/profiles/xi/cordis.patch.yml`（`xi` 档；当前宿主跑的是 `desktop` 档，这步只是留档）。

## 当前环境声明

| 依赖 | 形式 | 说明 |
|---|---|---|
| `xi-bundle` | `link:<repo>/xi-plugins/xi-bundle` | 汐的整包：**43 个 `file:` 依赖**（`selfcheck.mjs [3]` 20261126 实测） |
| `xi-config-ui` | `link:<repo>/xi-plugins/xi-config-ui` | 配置面板（左侧栏「汐设置」入口 / 输入框按钮兜底） |
| `xi-files` | `file:<repo>/xi-plugins/xi-files` | 文件读写域（profile 里单独依赖，必须挂全局，否则新会话建不出来） |
| `dsh-video-storyboard` | npm `0.6.3` | 视频抽帧 / 分镜 |

> profile 的 `dsh.profile.bundles` 现在是 5 条：`dsh-base`、`dsh-web-app`、`xi-bundle`、`xi-config-ui`、`dsh-video-storyboard`。

> `dsh-better-sidebar` 已于 20261102 从本 profile 卸载（右侧工作台整套不要了；「汐设置」改走 dsh 自带的 `sidebar.panellist` + `main`，不再依赖它）。要装回来：`dsh plugin --profile desktop add dsh-better-sidebar@<与 dsh 版本匹配的版本>`。

## 机器相关的部分（不入库）

- **`.env` / 账号凭据**：`agent-default-model` 的 provider/model 在 patch 里是通用的，但登录态存在 `~/.dsh` 的凭据文件里，需要各自登录。
- **`data/`**（记忆、心情、日志）：不入库，各自独立。
- **旧栈桥接 `dsh-bridge`**：新栈（xi-\*）不需要它；如果家里还在跑旧栈机器人，把那台机器的 `dsh-bridge` 挂载行手动加回它自己的 patch。**仓库里 `dsh-bridge/` 目录仍在、`~/.dsh/dsh-bridge` 是软链**（可作清理候选，删前确认没有别的机器在跑旧栈）。注意 setup 会覆盖 patch 文件，本机追加内容要写进仓库的 `dsh/cordis.patch.yml` 才会在同步后留下（见上面的警告）。

## 已知坑

| 坑 | 现象 | 处理 |
|---|---|---|
| 系统 Node 太老（旧的 v14 说法已过期） | 系统 Node 现为 v24.16.0；真遇到 `??=` 报错说明跑的不是 dsh 自带 Node | 一律用 dsh 自带 Node（setup 已处理） |
| `NODE_OPTIONS` 被 IDE 插件注入 shim | pnpm 报 `--file parameter is required` | setup 里已清空 `NODE_OPTIONS` |
| pnpm 跨盘 `link:` 路径 bug | symlink 指向 `C:\...\xi\D:\...` | setup 事后重建 junction |
| schemastery 缺失 | 插件 `import z` 失败 | **`setup.mjs` 现在会自己从 `app.asar` 提取并 vendored 到 `xi-plugins/node_modules/@deepseek-ai/schemastery`，重跑 setup 即可**（`data/tmp/vendor-schemastery.mjs` 已不存在） |
| pnpm 无 TTY | `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`，node_modules 没重装 | 先 `set CI=true` 再跑 setup |
| 锁文件与 package.json 不一致 | 带 `CI=true` 时默认 frozen-lockfile，报 `specifiers in the lockfile don't match` | 在 profile 目录用 dsh 自带 pnpm 跑一次 `install --no-frozen-lockfile`，之后 setup 就正常 |
