# xi-plugins/tools —— 什么时候跑哪个

> 20261105 起。这些是**开发期工具**，不是她的能力；跑它们不会改她的记忆、日记、心情。
> **会写的只有三处**：`profile-from-env.mjs --write`（重写 preset）、`preflight.mjs --save`（写指纹到 `data/tmp/preflight/`）、`clean-*` 与 `db-*` 那几个（清会话 / 动测试库）。其余默认只读。

## 一、先看这张表

| 想知道什么 | 跑哪个 | 会不会写盘 |
|---|---|---|
| **能不能切主了**（6.8 清单的机器可验部分） | `preflight.mjs` | 默认不写；`--save` 写一份指纹到 `data/tmp/preflight/` |
| **插件接线对不对**（**44 个** junction 都指向本仓库吗；20261126 实测 `link-profile --check` = **44/44 全就位**） | `preflight.mjs`（第 5 节）或 `link-profile.mjs --check` | 不写 |
| **运行时开关跟她看到的是不是一回事** | `preflight.mjs`（第 6 节，每个值括注「来自哪层」） | 不写 |
| **preset 有没有被 `.env` 带偏** | ~~`preset-vs-oldenv.mjs`~~ **已失效**（它读的 `src/config.ts` 已随旧栈删除，跑会 ENOENT；要看 preset 漂移就直接对 `xi-preset/index.js` 与活 patch） | 不写 |
| **`.env` → preset 会生成什么** | `profile-from-env.mjs`（预览） | 预览不写；加 `--write` 就重写 |
| **本地环境齐不齐**（Mongo / 嵌入服务 / 宿主命令） | `doctor.mjs` | 不写 |
| **最近有没有在偷偷报错**（每批收尾扫一眼） | `log-scan.mjs` | 不写 |
| **她整体自检 / 插件盘点** | `selfcheck.mjs` / `audit.mjs` | 不写 |
| **单测现状** | 旧的 `data/tmp/*-test.mjs` 与总闸 `run-all-tests.mjs` 已清掉（`selfcheck.mjs [8]` 实测「找到 0 个单测文件」）；**目前没有离线单测**，验证靠 `selfcheck` + 各包 selftest + 重启真跑 | 不写 |

## 二、每个常用脚本

### `preflight.mjs` —— 切主预检

```
node xi-plugins/tools/preflight.mjs            # 人看的：✅ / ⚠ / ❌
node xi-plugins/tools/preflight.mjs --json     # 机器读
node xi-plugins/tools/preflight.mjs --save     # 存指纹 → data/tmp/preflight/fingerprint-<时间>.json
node xi-plugins/tools/preflight.mjs --diff <那份>   # 跟上次比的差异（切完对比用）
```

查什么：git 干不干净、`data/backups` 新不新、Mongo 计数、她的真实档指纹（日记行数 / 经历行数 / mood 哈希 / 会话文件数 / `data` 体积）、44 个插件接线、五个开关（dryRun / writeEnabled / xi-doc / tool-web.search / emergencyCompact / groupEnabled）、`.env` 在不在。

**退出码**：`0` 没有 ❌（有 ⚠ 也是 0）/ `2` 有 ❌ / `1` 运行时出错（比如找不到仓库）。所以**别只看退出码**，⚠ 要人读。

**它读配置的顺序**（20261105 修正过一次，记这里免得再踩）：`xi-bundle patch`（profile 层）→ **`~/.dsh/profiles/desktop/cordis.patch.yml`（当前实际生效的那层：本机追加段优先级最高）** → `.env`。~~`xi-bundle/profiles/xi.cordis.patch.yml`~~ 那层是 `xi` 档的（`setup.mjs [2b/4]` 部署到 `~/.dsh/profiles/xi/`，**当前宿主没用这个档，别按它查现值**）。输出里每个开关都括注来自哪层；写「来自插件默认」就说明前几层都没给。

### `preset-vs-oldenv.mjs` —— **已失效**

基线文件 `src/config.ts` 已随旧栈删除（脚本 L28/L103 还在读它，跑会 ENOENT）。要看 preset 漂移请直接对 `xi-preset/index.js` 与活 patch。旧背景（20261105：64 项里 10 项不同，各有理由，记在旧 `md/migrate/待办.md` B9）只当历史看。

### `profile-from-env.mjs` —— `.env` → preset 生成器

```
node xi-plugins/tools/profile-from-env.mjs          # 预览：会生成哪些字段
node xi-plugins/tools/profile-from-env.mjs --write  # 真写：仓库副本 + 部署到 ~/.dsh（先备份）
```

- 扫每个 `xi-plugins/<包>/index.js` 的 schema，把「字段 → 环境变量名」抽出来（映射逻辑在 `lib/schema-env.mjs`，与 `preset-vs-oldenv.mjs` 共用）。
- 只写 `.env` 里**真的有**的键；`.env` 没有 → 不生成该条目。
- **密钥类**（`*_KEY|TOKEN|SECRET|PASSWORD`）不落盘，写成 `!!js process.env.XXX ?? ''`。
- **别手改 preset**：它从第 40 行起是这张生成的，手改下次就被抹掉。
- 需要 `.env`——**仓库根现在有 `.env`**（1,065 行）；脚本本身能跑，但生成的 preset 只对 `xi` 档有意义（`setup.mjs [2b/4]` 部署到 `~/.dsh/profiles/xi/`，**当前宿主跑 desktop 档，不吃这层**）。**别拿它当 desktop 档的现值来源。**

### `link-profile.mjs` —— profile 接线

```
node xi-plugins/tools/link-profile.mjs --check   # 只看
node xi-plugins/tools/link-profile.mjs           # 修（把 44 个包 junction 到本仓库）
```

### `doctor.mjs` / `selfcheck.mjs` / `log-scan.mjs`

```
node xi-plugins/tools/doctor.mjs      # 本地依赖（Mongo、嵌入服务 11435、宿主命令…）
node xi-plugins/tools/selfcheck.mjs   # 14 项：服务有没有导出、有没有「没 inject 就直读宿主服务」
node xi-plugins/tools/log-scan.mjs            # 最近 3 天的 warn / error，同类折成一条
node xi-plugins/tools/log-scan.mjs --days 7 --all   # 看更久 / 连 info 一起
```

`selfcheck.mjs` 20261126 实跑**全绿**（exit 0）；但**别只看退出码**——审查当天它曾 exit 1（`xi-numen` 未进 bundle 依赖 / setup 清单 / 面板分组，`xi-shared` 也有清单问题），补齐后才转绿。**跑完看输出**，❌ 清零才算通过。「脚本能跑」不等于「通过」。

`log-scan` 读 `data/xi-logs/xi-YYYYMMDD.log`、`data/errors/error-YYYY-MM.jsonl` 和 `data/logs/*.log`（最近 N 天内动过的），把数字 / hash / 路径抹平后按「同类」归并，给一条样例。**它不判断严重性**——只负责把看起来一样的行折起来；今天那个「插话被记成失败」和「inactive context」就是从它上面看出来的。

### 其余（按需）

| 脚本 | 干什么 | 写盘？ |
|---|---|---|
| `audit.mjs` | 插件体积 / 文件清单之类的大盘点 | 不写 |
| `build-persona.mjs`（`--write`） | 从 `data/persona/*` 拼人格提示词 | `--write` 才写 |
| `build-memory-prompt.mjs`（`--check`） | 拼记忆段提示词 | 不写 |
| `build-digest-prompt.mjs` | 拼「最近原话」摘要提示词 | 不写 |
| `clean-sessions.mjs` | 清「空闲会话」堆出来的空壳会话（`private:<qq>:<时间戳>`）。**默认只列出**，`--yes` 才真清（先挪到 `data/trash/sessions-<时间>/` 再删），`--keep 2` 每工作区留最新 2 个 | 默认不写；`--yes` 会 |
| `clean-test-sessions.mjs` | 清沙盒测试留下的会话（`--minutes 30` 只看 / `--apply` 才动；真 `xi-main` 一律不碰） | 默认不写；`--apply` 会 |
| `db-reset-test.mjs` | 重置**测试库** | 会（只测库） |
| `seed-test.mjs` | 往测试库灌种子数据（必须 `--db=xxx_test`，库名不含 `test` 就拒） | 会（只测库） |
| `life.mjs` / `insight-week.mjs` | 看她「最近的日常」/ 一周视图 | 不写 |
| `sync-profile-deps.mjs` | 同步 profile 的依赖软链 | 会 |
| `postboot-check.mjs` | 启动后自检 | 不写 |

## 三、哪些已失效（别再当验证手段）

| 脚本 | 为什么 |
|---|---|
| `preset-vs-oldenv.mjs` | 基线 `src/config.ts` 已随旧栈删除，跑会 ENOENT |
| `verify.cmd` | 旧栈 28 步验收，现在跑只会误判；文件还在本目录，属待清理残留 |
| `profile-from-env.mjs --write` | 只服务 `xi` 档，且会改写 `profiles/xi.cordis.patch.yml`；**别在 desktop 档上乱跑** |
| 本目录外 | `scripts/start.js`、`scripts/self-check.ts` 仍引用 `dist/index.js`，也是旧栈残留，不是验证手段 |

## 四、两条规矩

1. **默认只读**：除表里标「会」的，其余一律不写盘。要写就必须在命令里显式带 `--write` / `--save`。
2. **不碰她的真实档**：这些工具不写 Mongo `qq_bot`、`data/journal*`、`data/experience*`、`data/persona/*`。`preflight` 只**读**它们的指纹；`--save` 也只写 `data/tmp/preflight/`。