/**
 * Client half：汐的插件配置面板。
 * 入口在**左侧栏**，跟「插件」「自动化任务」并排（sidebar.panellist 图标 + main 主栏面板），
 * 点一下就占满中间主栏；万一侧栏注册不上，才退回输入框旁的「⚙ 汐设置」按钮。
 */
window.__ModuleLoader__.load({
  id: 'xi-config-ui',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** 前端表单字段定义（与各插件 Config schema 对应） */
    const FIELDS = {
      'xi-core': [
        { key: 'repoRoot', label: '仓库根', type: 'text' },
        { key: 'dryRun', label: '只收不发（dry-run）', type: 'bool' },
        { key: 'logLevel', label: '日志级别', type: 'select', options: ['debug', 'info', 'warn', 'error'] },
      ],
      'xi-memory': [
        { key: 'writeEnabled', label: '写回记忆库', type: 'bool' },
        { key: 'extractEvery', label: '每 N 条消息提炼', type: 'number' },
        { key: 'digestEnabled', label: '对话摘要', type: 'bool' },
        { key: 'memoryTopK', label: '每轮注入记忆条数', type: 'number' },
      ],
      'xi-persona': [{ key: 'enabled', label: '心情系统', type: 'bool' }],
      'xi-onebot': [
        { key: 'wsUrl', label: 'OneBot 地址', type: 'text' },
        { key: 'accessToken', label: 'Access Token', type: 'text' },
      ],
      'xi-preset': [
        { key: 'id', label: 'preset id', type: 'text' },
        { key: 'displayName', label: '显示名', type: 'text' },
      ],
      'xi-persona-prompt': [
        { key: 'botName', label: '外号', type: 'text' },
        { key: 'ownerName', label: '对他的称呼', type: 'text' },
        { key: 'appearance', label: '外形设定', type: 'text' },
        { key: 'stickerEnabled', label: '表情包已挂', type: 'bool' },
        { key: 'imageEnabled', label: '画图已挂', type: 'bool' },
      ],
      'xi-context': [
        { key: 'order', label: '上下文排序', type: 'number' },
        { key: 'required', label: '空缓存也保留', type: 'bool' },
      ],
      'xi-dialog': [{ key: 'chunkSize', label: '切段字数', type: 'number' }],
      'xi-journal': [
        { key: 'dir', label: '日记目录', type: 'text' },
        { key: 'maxChars', label: '单条字数上限', type: 'number' },
      ],
      'xi-knowledge': [
        { key: 'dir', label: '知识库目录', type: 'text' },
        { key: 'learnKb', label: '自学库名', type: 'text' },
        { key: 'topK', label: '检索返回条数', type: 'number' },
        { key: 'minScore', label: '最低分', type: 'number' },
      ],
      'xi-presence': [
        { key: 'minutes', label: '往回看几分钟', type: 'number' },
        { key: 'limit', label: '最多列几个文件', type: 'number' },
      ],
      'xi-todo': [{ key: 'enabled', label: '待办工具', type: 'bool' }],
      'xi-money': [{ key: 'weeklyPocketFen', label: '每周零花（分）', type: 'number' }],
      'xi-observe': [{ key: 'rateLimitPerMinute', label: '每分钟最多几条', type: 'number' }],
      'xi-preferences': [
        { key: 'enabled', label: '喜好档案', type: 'bool' },
        { key: 'mentionWeight', label: '明说一次加几分', type: 'number' },
        { key: 'topN', label: '每类最多列几条', type: 'number' },
        { key: 'driftDays', label: '多少天漂移一次', type: 'number' },
      ],
      'xi-capabilities': [{ key: 'enabled', label: '能力时间线', type: 'bool' }],
      'xi-backup': [
        { key: 'enabled', label: '自动备份', type: 'bool' },
        { key: 'hour', label: '每天几点（0-23）', type: 'number' },
        { key: 'keep', label: '保留几份', type: 'number' },
      ],
      'xi-config-ui': [{ key: 'enabled', label: '配置端点', type: 'bool' }],
      'xi-handoff': [
        { key: 'enabled', label: '翻旧会话（Phase 1）', type: 'bool' },
        { key: 'recallDays', label: '默认翻多少天', type: 'number' },
        { key: 'recallSessions', label: '最多扫几条旧会话', type: 'number' },
        { key: 'recallLimit', label: '最多返回几条', type: 'number' },
      ],
      'xi-own-time': [
        { key: 'enabled', label: '她自己的时间', type: 'bool' },
        { key: 'restMinutes', label: '收工后歇多久（分钟）', type: 'number' },
        { key: 'sleepHours', label: '说晚安后睡多久（小时）', type: 'number' },
        { key: 'roundGapMaxMinutes', label: '轮间隔最长（分钟）', type: 'number' },
        { key: 'dailyRoundBudget', label: '每天最多几轮（系统保险）', type: 'number' },
      ],
      'xi-image': [
        { key: 'enabled', label: '图片域接口', type: 'bool' },
        { key: 'defaultPreset', label: '默认预设', type: 'text' },
        { key: 'queueMax', label: '排队上限（不含正在画）', type: 'number' },
        { key: 'dailyQuota', label: '每天最多几张', type: 'number' },
        { key: 'maxSide', label: '尺寸上限', type: 'number' },
        { key: 'jobTimeoutMs', label: '单张超时（毫秒）', type: 'number' },
        { key: 'resultPush', label: '画好推送', type: 'bool' },
        { key: 'groupEnabled', label: '群里也能画', type: 'bool' },
        { key: 'faceCheck', label: '人脸门（拒真人）', type: 'bool' },
        { key: 'outputDir', label: '出图目录', type: 'text' },
        { key: 'uploadsDir', label: '改图源图目录', type: 'text' },
        { key: 'pythonPath', label: 'ComfyUI 的 python 路径', type: 'text' },
        { key: 'comfyWorkdir', label: 'ComfyUI 目录', type: 'text' },
      ],
      /** 兜底表：拿不到插件真 schema 时用（字段以插件 Config 为准，能拿到就不用这里） */
      'xi-live2d': [
        { key: 'enabled', label: '桌宠开关（开了才有那个小窗）', type: 'bool' },
        { key: 'port', label: 'ws 端口', type: 'number' },
        { key: 'pollSeconds', label: '多久刷新一次（秒）', type: 'number' },
        { key: 'scenesEnabled', label: '按她「在干嘛」换姿态', type: 'bool' },
        { key: 'recordIdleMin', label: '戳完静默几分钟记一条', type: 'number' },
        { key: 'token', label: '页面鉴权（空 = 只认本机）', type: 'text' },
        { key: 'scheme', label: '配色（deepseek/harness/chatgpt/claude/gemini/qwen/kimi/minimax）', type: 'text' },
        { key: 'outfit', label: '衣服（maid 女仆装 / cape 披风 / crew 工装）', type: 'text' },
      ],
      'xi-tools-memory': [{ key: 'limit', label: '一次回想几条', type: 'number' }],
      'xi-cost': [
        { key: 'enabled', label: '自动采集', type: 'bool' },
        { key: 'intervalMinutes', label: '多久扫一次（分钟）', type: 'number' },
      ],
      'xi-phone': [
        { key: 'enabled', label: '手机操控', type: 'bool' },
        { key: 'adbPath', label: 'adb.exe 路径', type: 'text' },
        { key: 'serial', label: '设备序列号（空=自动）', type: 'text' },
        { key: 'adbPort', label: 'MuMu adb 端口', type: 'number' },
        { key: 'mumuIndex', label: 'MuMu 实例序号', type: 'number' },
        { key: 'vision', label: '视觉输入', type: 'bool' },
        { key: 'playIdleMinutes', label: '闲多久能自己玩（分钟）', type: 'number' },
      ],
      'xi-mc': [
        { key: 'enabled', label: '我的世界', type: 'bool' },
        { key: 'serverDir', label: '服务端目录', type: 'text' },
        { key: 'serverJava', label: '服务端 java', type: 'text' },
        { key: 'rconPort', label: 'RCON 端口', type: 'number' },
        { key: 'rconPassword', label: 'RCON 密码', type: 'text' },
        { key: 'ownerPlayer', label: '他的游戏 ID', type: 'text' },
        { key: 'worldName', label: '默认世界名', type: 'text' },
        { key: 'host', label: '服务器地址', type: 'text' },
        { key: 'port', label: '服务器端口', type: 'number' },
        { key: 'username', label: '游戏内 ID', type: 'text' },
        { key: 'auth', label: '认证 offline / microsoft', type: 'text' },
        { key: 'version', label: '协议版本（留空自动）', type: 'text' },
        { key: 'connectTimeoutMs', label: '进世界超时（毫秒）', type: 'number' },
        { key: 'reconnectMax', label: '掉线重连次数', type: 'number' },
        { key: 'scanRadius', label: '快照半径（4~32）', type: 'number' },
        { key: 'noteDir', label: '世界笔记目录', type: 'text' },
        { key: 'noteSessionsMax', label: '每次玩的摘要留几条', type: 'number' },
        { key: 'stopFile', label: '急停文件', type: 'text' },
      ],
      'xi-spire': [
        { key: 'enabled', label: '杀戮尖塔', type: 'bool' },
        { key: 'gameDir', label: '游戏目录', type: 'text' },
        { key: 'javaPath', label: '游戏 java.exe', type: 'text' },
        { key: 'mods', label: '启用的 mod（逗号分隔）', type: 'text' },
        { key: 'bridgeDir', label: '桥目录', type: 'text' },
        { key: 'stopFile', label: '急停文件', type: 'text' },
        { key: 'startTimeoutMs', label: '等桥就绪（毫秒）', type: 'number' },
        { key: 'commandTimeoutMs', label: '单条命令超时（毫秒）', type: 'number' },
      ],
      'xi-stardew': [
        { key: 'enabled', label: '星露谷', type: 'bool' },
        { key: 'gameExe', label: 'StardewModdingAPI.exe', type: 'text' },
        { key: 'gameDir', label: '游戏目录', type: 'text' },
        { key: 'saveName', label: '存档名（留空只到标题）', type: 'text' },
        { key: 'bridgeDir', label: '桥目录', type: 'text' },
        { key: 'stopFile', label: '急停文件', type: 'text' },
        { key: 'actionTimeoutMs', label: '等回执（毫秒）', type: 'number' },
        { key: 'gotoWaitMs', label: 'goto 等到位（毫秒）', type: 'number' },
        { key: 'heartbeatTimeoutMs', label: '心跳超时（毫秒）', type: 'number' },
      ],
      'xi-pc': [
        { key: 'enabled', label: '电脑操控', type: 'bool' },
        { key: 'computerUseEnabled', label: 'Computer Use 多步循环', type: 'bool' },
        { key: 'computerUseMaxSteps', label: '一次最多几步（1-15）', type: 'number' },
        { key: 'stepTimeoutMs', label: '单步超时（毫秒）', type: 'number' },
        { key: 'taskTimeoutMs', label: '单次工具超时（毫秒）', type: 'number' },
        { key: 'auditEnabled', label: '写审计流水', type: 'bool' },
        { key: 'auditKeepDays', label: '审计保留几天', type: 'number' },
        { key: 'actionRateLimit', label: '窗口内最多动作数', type: 'number' },
        { key: 'rateWindowSec', label: '频率窗口（秒）', type: 'number' },
        { key: 'mediaPerMinute', label: '媒体键每分钟上限', type: 'number' },
        { key: 'browserEnabled', label: '专用浏览器通道', type: 'bool' },
        { key: 'browserExecutable', label: 'Chrome / Edge 路径（留空自动找）', type: 'text' },
        { key: 'browserPort', label: 'CDP 端口', type: 'number' },
        { key: 'browserHeadless', label: '无头模式', type: 'bool' },
        { key: 'browserMaxText', label: '读正文上限（字）', type: 'number' },
        { key: 'stopFile', label: '熔断文件', type: 'text' },
        { key: 'shotDir', label: '截图目录', type: 'text' },
        { key: 'auditDir', label: '审计目录', type: 'text' },
      ],
    };

    const TITLES = {
      'xi-core': 'xi-core（地基）',
      'xi-memory': 'xi-memory（记忆）',
      'xi-persona': 'xi-persona（心情）',
      'xi-onebot': 'xi-onebot（QQ）',
      'xi-preset': 'xi-preset（预设）',
      'xi-persona-prompt': 'xi-persona-prompt（人格文案）',
      'xi-context': 'xi-context（上下文注入）',
      'xi-dialog': 'xi-dialog（对话）',
      'xi-handoff': 'xi-handoff（会话交接 / 翻旧会话）',
      'xi-journal': 'xi-journal（日记）',
      'xi-knowledge': 'xi-knowledge（知识库/自学）',
      'xi-presence': 'xi-presence（在场感）',
      'xi-todo': 'xi-todo（待办）',
      'xi-money': 'xi-money（账本）',
      'xi-observe': 'xi-observe（错误上报）',
      'xi-preferences': 'xi-preferences（喜好）',
      'xi-capabilities': 'xi-capabilities（能力）',
      'xi-backup': 'xi-backup（备份）',
      'xi-own-time': 'xi-own-time（她自己的时间）',
      'xi-config-ui': 'xi-config-ui（这个面板）',
      'xi-tools-memory': 'xi-tools-memory（回忆工具）',
      'xi-cost': 'xi-cost（用量账单）',
      'xi-phone': 'xi-phone（手机操控）',
      'xi-pc': 'xi-pc（电脑操控）',
      'xi-spire': 'xi-spire（杀戮尖塔）',
      'xi-stardew': 'xi-stardew（星露谷）',
      'xi-mc': 'xi-mc（我的世界）',
      'xi-video': 'xi-video（视频）',
      'xi-steam': 'xi-steam（Steam 库存）',
      'xi-websearch': 'xi-websearch（联网搜索）',
      'xi-doc': 'xi-doc（读文档）',
      'xi-music': 'xi-music（音乐）',
      'xi-skills': 'xi-skills（技能库）',
      'xi-insight': 'xi-insight（周视图）',
      'xi-play': 'xi-play（续玩进度）',
      'xi-stickers': 'xi-stickers（表情包）',
      'xi-image': 'xi-image（图片域）',
      'xi-live2d': 'xi-live2d（桌宠）',
    };

    /**
     * 分组：21 个插件一页铺开太长，左侧导航分四组。
     *
     * 顺序有讲究——按「她是谁 → 她怎么活 → 怎么接出去」排，不按插件名首字母。
     * 没列在这里的插件会自动落到最后一组「其他」（新插件不用改这张表）。
     */
    const GROUPS = [
      {
        id: 'basic',
        label: '基础',
        hint: '地基与记忆',
        plugins: ['xi-core', 'xi-soul', 'xi-memory', 'xi-tools-memory', 'xi-preset', 'xi-config-ui'],
      },
      {
        id: 'persona',
        label: '人格',
        hint: '她是谁、怎么说话',
        plugins: ['xi-persona-prompt', 'xi-persona', 'xi-context', 'xi-dialog', 'xi-handoff', 'xi-bridge'],
      },
      {
        id: 'pet',
        label: '桌宠',
        hint: '那个透明小窗（开 / 关、端口、多久刷新、点她记不记）',
        plugins: ['xi-live2d'],
      },
      {
        id: 'life',
        label: '她的生活',
        hint: '空闲、日记、知识、账本、手机、视频、联网、音乐、技能',
        plugins: [
          'xi-own-time',
          'xi-journal',
          'xi-knowledge',
          'xi-presence',
          'xi-capabilities',
          'xi-todo',
          'xi-money',
          'xi-preferences',
          'xi-phone',
          'xi-pc',
          'xi-spire',
          'xi-stardew',
          'xi-mc',
          'xi-numen',
          'xi-video',
          'xi-steam',
          'xi-websearch',
          'xi-doc',
          'xi-music',
          'xi-skills',
          'xi-insight',
          'xi-play',
          'xi-play-loop',
          'xi-stickers',
          'xi-image',
          'xi-voice',
          'xi-files',
        ],
      },
      {
        id: 'ops',
        label: '接入与运维',
        hint: 'QQ、报错、备份、用量',
        plugins: ['xi-onebot', 'xi-observe', 'xi-backup', 'xi-cost', 'xi-tools-memory'],
      },
    ];

    /** 兜底组：不在上面任何一组里的插件都归这儿 */
    const OTHER_GROUP = { id: 'other', label: '其他', hint: '还没归类的插件', plugins: [] };

    /**
     * 数据视图：她攒下来的东西。
     * 大部分只读（看为主）；能动的只有待办（做完 / 删掉）和日记（订正一行）——
     * 别的一律还是她用自己手里的工具改（kb_update / money_goal / …）。
     */
    const DATA_VIEWS = [
      { kind: 'knowledge', label: '知识库', hint: '她学过、记下的东西' },
      { kind: 'self', label: '她的时间', hint: '她自己待着的时候' },
      { kind: 'journal', label: '日记', hint: '她自己写的' },
      { kind: 'todo', label: '待办', hint: '她惦记着的事' },
      { kind: 'money', label: '账本', hint: '她的零花和流水' },
      { kind: 'preferences', label: '喜好', hint: '她攒下来的印象' },
      { kind: 'capabilities', label: '能力', hint: '她会什么' },
      { kind: 'errors', label: '错误', hint: '出错记录（已脱敏）' },
      { kind: 'backups', label: '备份', hint: '只备不可再生的' },
      { kind: 'cost', label: '用量', hint: 'token 和花费' },
    ];

    /** 插件 id → 组 id */
    const GROUP_OF = (() => {
      const map = {};
      for (const g of GROUPS) for (const id of g.plugins) map[id] = g.id;
      return map;
    })();

    /** 没在前面的表里定义的插件：按配置值的类型自动生成字段（不让她看到空白表单） */
    function inferFields(values) {
      return Object.entries(values ?? {})
        .filter(([, v]) => typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string')
        .map(([key, value]) => ({
          key,
          label: key,
          type: typeof value === 'boolean' ? 'bool' : typeof value === 'number' ? 'number' : 'text',
        }));
    }

    const btnStyle = {
      padding: '4px 10px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border, #d0d0d0)',
      color: 'var(--dsw-alias-text, inherit)',
      background: 'transparent',
      fontSize: 12,
      cursor: 'pointer',
    };

    /*
     * ── 极简 markdown 渲染（知识库正文用） ──
     *
     * 为什么自己写：面板是个纯浏览器模块，`require` 只给 react，没有 marked 之类的依赖可用。
     * 语法覆盖的是「wiki 抓下来实际会出现的那几种」：标题 / 引用 / 列表 / 代码块 / 分隔线 /
     * 粗体 / 行内代码 / 链接 / 图片。够用就行，不做完整的 CommonMark。
     *
     * 两个必须处理的 wiki 特产：
     *   ① 链接和图片都是站内相对路径（`/w/…`、`/images/…`），要补上域名才能点；
     *   ② 图片是 wiki 缩略图路径，硬塞 <img> 只会得到一排破图，所以落不到绝对地址的图片
     *      降级成一枚「[图] 文件名」小标（正文里的图注还在，意思丢不了）。
     */
    const WIKI_ORIGIN = 'https://zh.minecraft.wiki';

    /** 把 wiki 的相对地址补成绝对地址；补不成（"--" 这类占位）返回空串，表示不给点 */
    function mdUrl(raw) {
      const url = String(raw ?? '')
        .trim()
        .split(/\s+/)[0] // `(/w/X "X")` 尾巴上的 title 去掉
        .replace(/^<|>$/g, '');
      if (!url || url === '-') return '';
      if (/^https?:\/\//i.test(url)) return url;
      if (url.startsWith('//')) return `https:${url}`;
      if (url.startsWith('/')) return `${WIKI_ORIGIN}${url}`;
      return '';
    }

    /** 缩略图路径 → 文件名（`/images/thumb/X/64px-X.jpg?85f73` → `X.jpg`） */
    function mdImageName(src, alt) {
      if (alt) return alt;
      const path = String(src ?? '').split('?')[0];
      const base = path.split('/').filter(Boolean).pop() ?? '';
      return base.replace(/^\d+px-/, '') || '图片';
    }

    const MD_INLINE_SOURCE =
      '\\[!\\[(?<wrapAlt>[^\\]]*)\\]\\((?<wrapSrc>[^)]*)\\)\\]\\((?<wrapHref>[^)]*)\\)' + // [![alt](src)](href)
      '|!\\[(?<imgAlt>[^\\]]*)\\]\\((?<imgSrc>[^)]*)\\)' + // ![alt](src)
      '|\\[(?<linkText>[^\\]]*)\\]\\((?<linkHref>[^)]*)\\)' + // [text](href)
      '|\\*\\*(?<boldText>[^*]+)\\*\\*' + // **粗**
      '|`(?<codeText>[^`]+)`' + // `代码`
      '|(?<url>https?:\\/\\/[^\\s<>()]+)'; // 裸链接

    /** 一行以内的东西：粗体 / 行内代码 / 链接 / 图片 */
    function renderInline(text) {
      const source = String(text ?? '');
      const re = new RegExp(MD_INLINE_SOURCE, 'g'); // 每次新建：renderInline 会递归（粗体里还有行内），共用会把 lastIndex 搅乱
      const out = [];
      let last = 0;
      let m;
      while ((m = re.exec(source))) {
        if (m.index > last) out.push(source.slice(last, m.index));
        const g = m.groups ?? {};
        const key = `in${out.length}`;
        if (g.wrapSrc !== undefined) out.push(mdImage(g.wrapAlt, g.wrapSrc, g.wrapHref, key));
        else if (g.imgSrc !== undefined) out.push(mdImage(g.imgAlt, g.imgSrc, '', key));
        else if (g.linkHref !== undefined) out.push(mdLink(g.linkText, g.linkHref, key));
        else if (g.boldText !== undefined) out.push(h('strong', { key }, renderInline(g.boldText)));
        else if (g.codeText !== undefined) out.push(h('code', { key, className: 'xi-cfg__md-code' }, g.codeText));
        else if (m[0]) out.push(mdLink(m[0], m[0], key));
        last = m.index + m[0].length;
      }
      if (last < source.length) out.push(source.slice(last));
      return out;
    }

    function mdLink(text, href, key) {
      const url = mdUrl(href);
      if (!url) return h('span', { key }, text);
      return h(
        'a',
        { key, className: 'xi-cfg__md-link', href: url, target: '_blank', rel: 'noreferrer noopener' },
        text || url,
      );
    }

    function mdImage(alt, src, href, key) {
      const raw = String(src ?? '').trim();
      /*
       * 只有**本来就是绝对地址**的图才敢嵌 <img>。
       * wiki 给的全是 `/images/…` 站内路径：拼上域名去拉，一篇 212KB 的文里就是 591 张图，
       * 还会被 Cloudflare 挡成一排破图——所以这类一律降级成小标（图注文字还在，意思丢不了）。
       */
      if (/^https?:\/\//i.test(raw)) {
        return h(
          'a',
          { key, className: 'xi-cfg__md-link', href: mdUrl(href) || raw, target: '_blank', rel: 'noreferrer noopener' },
          h('img', { className: 'xi-cfg__md-img', src: raw, alt: alt ?? '', loading: 'lazy' }),
        );
      }
      const name = mdImageName(raw, alt);
      return h('span', { key, className: 'xi-cfg__md-imgph', title: `${name}（wiki 站内图，面板里不加载）` }, `图·${name}`);
    }

    /** 切成块：标题 / 引用 / 列表 / 代码 / 分隔线 / 段落 */
    function parseMdBlocks(text) {
      const lines = String(text ?? '')
        .replace(/\r\n?/g, '\n')
        .split('\n');
      const blocks = [];
      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) {
          i += 1;
          continue;
        }
        if (/^```/.test(line)) {
          const lang = line.slice(3).trim();
          const buf = [];
          i += 1;
          while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
          i += 1; // 收掉结尾那排 ```
          blocks.push({ type: 'code', lang, text: buf.join('\n') });
          continue;
        }
        if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
          blocks.push({ type: 'hr' });
          i += 1;
          continue;
        }
        const head = /^(#{1,6})\s+(.*)$/.exec(line);
        if (head) {
          blocks.push({ type: 'h', level: head[1].length, text: head[2] });
          i += 1;
          continue;
        }
        if (/^>\s?/.test(line)) {
          const buf = [];
          while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''));
          blocks.push({ type: 'quote', text: buf.join('\n') });
          continue;
        }
        if (/^\s*(?:[-*]|\d+\.)\s+/.test(line)) {
          const ordered = /^\s*\d+\./.test(line);
          const items = [];
          while (i < lines.length && /^\s*(?:[-*]|\d+\.)\s+/.test(lines[i])) {
            items.push(lines[i++].replace(/^\s*(?:[-*]|\d+\.)\s+/, ''));
          }
          blocks.push({ type: ordered ? 'ol' : 'ul', items });
          continue;
        }
        // 段落：一直收到空行或下一种块的起头
        const buf = [];
        while (
          i < lines.length &&
          lines[i].trim() &&
          !/^(#{1,6}\s|>|```)/.test(lines[i]) &&
          !/^\s*(?:[-*]|\d+\.)\s+/.test(lines[i]) &&
          !/^\s*(?:---|\*\*\*|___)\s*$/.test(lines[i])
        ) {
          buf.push(lines[i++]);
        }
        // 兜底：万一上面一条都没匹配上（理论上不会），也得往前走，别死循环
        if (!buf.length) buf.push(lines[i++]);
        blocks.push({ type: 'p', text: buf.join(' ') });
      }
      return blocks;
    }

    /** 块 → React 元素（引用里可以再套块，限个深度免得病态文本把栈打穿） */
    function renderMdBlocks(blocks, depth = 0) {
      return blocks.map((b, i) => {
        const key = `b${depth}-${i}`;
        if (b.type === 'h') {
          return h(`h${Math.min(6, Math.max(1, b.level))}`, { key, className: `xi-cfg__md-head xi-cfg__md-h${b.level}` }, renderInline(b.text));
        }
        if (b.type === 'hr') return h('hr', { key, className: 'xi-cfg__md-hr' });
        if (b.type === 'code') {
          return h('pre', { key, className: 'xi-cfg__md-pre' }, h('code', {}, b.text));
        }
        if (b.type === 'quote') {
          return h(
            'blockquote',
            { key, className: 'xi-cfg__md-quote' },
            depth < 3 ? renderMdBlocks(parseMdBlocks(b.text), depth + 1) : renderInline(b.text),
          );
        }
        if (b.type === 'ul' || b.type === 'ol') {
          return h(
            b.type,
            { key, className: 'xi-cfg__md-list' },
            b.items.map((item, k) => h('li', { key: `li${k}` }, renderInline(item))),
          );
        }
        return h('p', { key, className: 'xi-cfg__md-p' }, renderInline(b.text));
      });
    }

    /**
     * 正文 → 元素。按文本缓存：一篇文章两千来段，面板里任何一次 state 变化都会重渲染，
     * 每次都重新解析（含建 RegExp）会很卡；元素是不可变的，缓存下来直接复用。
     */
    const MD_CACHE = new Map();
    const MD_CACHE_MAX = 6;

    function renderMarkdown(text) {
      const source = String(text ?? '');
      const hit = MD_CACHE.get(source);
      if (hit) return hit;
      const nodes = renderMdBlocks(parseMdBlocks(source));
      if (MD_CACHE.size >= MD_CACHE_MAX) MD_CACHE.delete(MD_CACHE.keys().next().value);
      MD_CACHE.set(source, nodes);
      return nodes;
    }

    /**
     * 面板样式。
     *
     * 为什么不直接写 inline style：inline 写不了 `:hover` / `:focus` / `:disabled`，
     * 所以之前的输入框没有聚焦反馈、按钮没有悬停反馈，看着很"死"。
     * 这里注入一段 <style>（只注一次），类名统一 `xi-cfg__*` 前缀，避免污染 dsh 自己的样式。
     */
    const CSS = `
.xi-cfg{--xi-border:var(--dsw-alias-border,#e5e6eb);--xi-text:var(--dsw-alias-text,#1f2328);--xi-bg:var(--dsw-alias-bg,#fff);--xi-primary:#2b7de9;padding:14px 16px 20px;font-size:13px;color:var(--xi-text);line-height:1.55;max-width:880px}
/* 窄容器（左侧栏浮层 / 小窗）：标签收窄、数字框不再固定宽度 */
@media (max-width:560px){
.xi-cfg{padding:12px 12px 16px}
.xi-cfg__label{flex-basis:108px}
.xi-cfg__input--num{flex:1 1 auto}
.xi-cfg__card-head{flex-wrap:wrap}
}
.xi-cfg *{box-sizing:border-box}
.xi-cfg__head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.xi-cfg__title{font-size:15px;font-weight:600;letter-spacing:.2px}
.xi-cfg__sub{font-size:11.5px;opacity:.5;margin-top:2px}
.xi-cfg__ghost{height:28px;padding:0 12px;border-radius:7px;border:1px solid var(--xi-border);background:transparent;color:inherit;font-size:12px;cursor:pointer;white-space:nowrap;transition:border-color .15s,color .15s}
.xi-cfg__ghost:hover{border-color:var(--xi-primary);color:var(--xi-primary)}
.xi-cfg__toast{margin:12px 0 0;padding:7px 11px;border-radius:7px;font-size:12px;background:rgba(43,125,233,.09);color:var(--xi-primary)}
.xi-cfg__toast--bad{background:rgba(214,60,60,.09);color:#c33}
.xi-cfg__card{border:1px solid var(--xi-border);border-radius:12px;padding:14px 16px;margin-top:12px;background:var(--xi-bg);box-shadow:0 1px 2px rgba(0,0,0,.04);transition:box-shadow .15s,border-color .15s}
.xi-cfg__card:hover{box-shadow:0 3px 14px rgba(0,0,0,.075);border-color:rgba(127,127,127,.4)}
/* 改过没保存：左边一道蓝条，扫一眼就知道这张卡动过 */
.xi-cfg__card--dirty{border-color:rgba(43,125,233,.45);box-shadow:inset 3px 0 0 var(--xi-primary),0 1px 2px rgba(0,0,0,.04)}
/* 卡头：标题区和字段区用一条细线分开，别糊成一团 */
.xi-cfg__card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:11px;padding-bottom:10px;border-bottom:1px solid var(--xi-border)}
.xi-cfg__card-title{font-weight:650;font-size:13px;letter-spacing:.2px}
.xi-cfg__card-id{margin-left:8px;padding:1px 6px;border-radius:5px;background:rgba(127,127,127,.12);font-size:10px;opacity:.62;font-weight:400;letter-spacing:.2px}
.xi-cfg__save{height:27px;padding:0 13px;border-radius:7px;border:1px solid var(--xi-primary);background:transparent;color:var(--xi-primary);font-size:12px;cursor:pointer;transition:background .15s,color .15s,box-shadow .15s;white-space:nowrap}
.xi-cfg__save:hover:not(:disabled){background:var(--xi-primary);color:#fff}
.xi-cfg__save--on{background:var(--xi-primary);color:#fff;box-shadow:0 1px 4px rgba(43,125,233,.35)}
.xi-cfg__save:disabled{opacity:.45;cursor:default;border-color:var(--xi-border);color:inherit}
.xi-cfg__rows{display:flex;flex-direction:column;gap:8px}
.xi-cfg__row{display:flex;align-items:center;gap:12px;min-height:32px}
/* 标签不再截断：位置给宽一点，太长就换行（hover 还有 title 兜底），别让人猜「…」后面是什么 */
.xi-cfg__label{flex:0 0 168px;font-size:12px;line-height:1.45;opacity:.74;word-break:break-word}
.xi-cfg__input{flex:1 1 auto;min-width:0;height:32px;padding:0 11px;border-radius:8px;border:1px solid var(--xi-border);background:transparent;color:inherit;font-size:12px;outline:none;transition:border-color .15s,box-shadow .15s}
.xi-cfg__input:hover{border-color:rgba(127,127,127,.5)}
.xi-cfg__input:focus{border-color:var(--xi-primary);box-shadow:0 0 0 3px rgba(43,125,233,.13)}
.xi-cfg__input--num{flex:0 0 140px}
.xi-cfg__select{flex:1 1 auto;min-width:0;height:32px;padding:0 9px;border-radius:8px;border:1px solid var(--xi-border);background:transparent;color:inherit;font-size:12px;outline:none;cursor:pointer;transition:border-color .15s,box-shadow .15s}
.xi-cfg__select:hover{border-color:rgba(127,127,127,.5)}
.xi-cfg__select:focus{border-color:var(--xi-primary);box-shadow:0 0 0 3px rgba(43,125,233,.13)}
.xi-cfg__check{width:16px;height:16px;border-radius:4px;accent-color:var(--xi-primary);cursor:pointer;flex:none}
.xi-cfg__checklabel{display:flex;align-items:center;gap:9px;font-size:12px;line-height:1.45;cursor:pointer;opacity:.85}
/* 勾选项的说明文字也要能换行显示全（之前被挤成一行，尾巴看不见） */
.xi-cfg__checklabel span{flex:1 1 auto;min-width:0;white-space:normal;word-break:break-word}
.xi-cfg__empty{font-size:12px;opacity:.4;padding:1px 0}
.xi-cfg__foot{margin-top:18px;font-size:11.5px;opacity:.42}
.xi-cfg__center{padding:30px 0;text-align:center;font-size:12px;opacity:.55}
/* ── 左侧分组导航 + 右侧内容 ── */
.xi-cfg__layout{display:flex;gap:16px;align-items:flex-start;margin-top:14px}
.xi-cfg__nav{flex:0 0 150px;display:flex;flex-direction:column;gap:2px;position:sticky;top:0}
.xi-cfg__nav-item{display:flex;align-items:center;justify-content:space-between;gap:6px;width:100%;padding:7px 10px;border:0;border-radius:8px;background:transparent;color:inherit;font-size:12.5px;text-align:left;cursor:pointer;transition:background .13s,color .13s,box-shadow .13s}
.xi-cfg__nav-item:hover{background:rgba(127,127,127,.09)}
/* 选中项：淡蓝底 + 左边一道竖条，一眼看得出在哪一栏 */
.xi-cfg__nav-item--on{background:rgba(43,125,233,.1);color:var(--xi-primary);font-weight:600;box-shadow:inset 2px 0 0 var(--xi-primary)}
.xi-cfg__nav-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* 有未保存改动的分组：小圆点（带一圈光晕），扫一眼就知道哪个组动过 */
.xi-cfg__nav-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--xi-primary);box-shadow:0 0 0 3px rgba(43,125,233,.16)}
/* 数量：小胶囊，比一串裸数字规整 */
.xi-cfg__nav-count{flex:none;min-width:18px;padding:0 5px;border-radius:999px;background:rgba(127,127,127,.12);font-size:10px;line-height:1.7;text-align:center;opacity:.7;font-weight:400;font-variant-numeric:tabular-nums}
.xi-cfg__nav-hint{margin-top:10px;padding:0 10px;font-size:11px;opacity:.42;line-height:1.5}
.xi-cfg__main{flex:1 1 auto;min-width:0}
.xi-cfg__main .xi-cfg__card:first-child{margin-top:0}
/* 内容区标题：底下一条细线，把「标题」和「内容」分开，别糊成一片 */
.xi-cfg__main-head{display:flex;align-items:baseline;gap:8px;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--xi-border)}
.xi-cfg__main-title{font-size:13.5px;font-weight:650;letter-spacing:.2px}
.xi-cfg__main-hint{font-size:11.5px;opacity:.45}
/* ── 左侧导航的分段标题（配置 / 数据） ── */
.xi-cfg__nav-sec{margin:10px 0 4px;padding:0 10px;font-size:10px;font-weight:600;letter-spacing:.9px;opacity:.4}
/* 第二段（数据）上面加一条分隔线，两段不黏在一起 */
.xi-cfg__nav-sec:not(:first-child){margin-top:14px;padding-top:11px;border-top:1px solid var(--xi-border)}
.xi-cfg__nav-sec:first-child{margin-top:0}
/* ── 数据视图通用 ── */
.xi-cfg__data{display:flex;flex-direction:column;gap:12px}
/* 一个库 = 一张卡片：底色与面板一致（吸顶的标题才不会露出色差），靠描边 + 极淡投影立起来 */
.xi-cfg__kb{position:relative;border:1px solid var(--xi-border);border-radius:12px;padding:12px 14px;background:var(--xi-bg);box-shadow:0 1px 2px rgba(0,0,0,.04);transition:border-color .15s,box-shadow .15s}
.xi-cfg__kb:hover{border-color:rgba(127,127,127,.42);box-shadow:0 2px 10px rgba(0,0,0,.055)}
/* 库标题：往下滑时钉在面板顶端（外层 overflow:auto 是滚动容器，sticky 才生效）
   负 margin + 等量 padding 是为了铺满卡片内边距，滚下去那片正文会被它盖住 */
.xi-cfg__kb-head{display:flex;align-items:baseline;gap:9px;margin:-6px -8px 4px;padding:6px 8px;cursor:pointer;user-select:none;border-radius:9px;position:sticky;top:0;z-index:3;background:var(--xi-bg);box-shadow:0 8px 12px -12px rgba(0,0,0,.5);transition:background .12s}
.xi-cfg__kb-head:hover{background:rgba(127,127,127,.07)}
.xi-cfg__kb-name{font-weight:650;font-size:12.5px;letter-spacing:.2px}
.xi-cfg__kb-desc{font-size:11px;opacity:.42;font-variant-numeric:tabular-nums}
/* 知识库展开后：两列栅格（39 篇也不会拉成一堵墙），超出先折起来 */
.xi-cfg__kb-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 12px}
.xi-cfg__kb-grid .xi-cfg__note{min-width:0}
/* 点开的那一篇只加高亮，不挪位置（详情插在它所在的那一行下面） */
.xi-cfg__note--on{background:rgba(43,125,233,.09);box-shadow:inset 3px 0 0 var(--xi-primary)}
.xi-cfg__note--on .xi-cfg__note-title{color:var(--xi-primary);font-weight:600}
.xi-cfg__kb-more{margin-top:8px;padding:6px 8px;border-radius:8px;font-size:11.5px;opacity:.6;cursor:pointer;text-align:center;background:rgba(127,127,127,.05);transition:background .12s,opacity .12s}
.xi-cfg__kb-more:hover{background:rgba(127,127,127,.11);opacity:.9}
.xi-cfg__note{display:flex;align-items:center;gap:8px;padding:6px 9px;border-radius:8px;cursor:pointer;position:relative;transition:background .12s}
.xi-cfg__note:hover{background:rgba(127,127,127,.09)}
.xi-cfg__note-cat{flex:none;font-size:10px;line-height:1.7;padding:0 7px;border-radius:999px;background:rgba(43,125,233,.1);color:var(--xi-primary)}
.xi-cfg__note-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.xi-cfg__note-size{flex:none;font-size:10.5px;opacity:.34;font-variant-numeric:tabular-nums}
/* 正文：内嵌小卡片，按 markdown 渲染（不是等宽纯文本了），长文自己滚 */
.xi-cfg__full{margin-top:8px;padding:14px 16px;border-radius:10px;border:1px solid var(--xi-border);background:rgba(127,127,127,.045);font-size:12.5px;line-height:1.8;word-break:break-word;max-height:520px;overflow:auto;scrollbar-width:thin}
/* 详情就地展开：横跨两列，紧贴在点开的那一篇所在行的下面 */
.xi-cfg__full--inline{grid-column:1/-1;margin:6px 0 6px}
/* ── 正文里的 markdown 元素 ── */
.xi-cfg__md-head{margin:14px 0 7px;font-weight:650;line-height:1.45}
.xi-cfg__md-head:first-child{margin-top:0}
.xi-cfg__md-h1{font-size:15.5px}
.xi-cfg__md-h2{font-size:14px}
.xi-cfg__md-h3{font-size:13px}
.xi-cfg__md-h4,.xi-cfg__md-h5,.xi-cfg__md-h6{font-size:12.5px;opacity:.85}
.xi-cfg__md-p{margin:0 0 9px}
.xi-cfg__md-p:last-child{margin-bottom:0}
.xi-cfg__md-quote{margin:0 0 10px;padding:2px 0 2px 11px;border-left:3px solid rgba(43,125,233,.35);opacity:.82}
.xi-cfg__md-quote .xi-cfg__md-p{margin:0}
.xi-cfg__md-list{margin:0 0 9px;padding-left:20px}
.xi-cfg__md-list li{margin:2px 0}
.xi-cfg__md-code{padding:1px 5px;border-radius:5px;background:rgba(127,127,127,.14);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.94em}
.xi-cfg__md-pre{margin:0 0 10px;padding:10px 12px;border-radius:8px;background:rgba(127,127,127,.1);overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.6}
.xi-cfg__md-hr{margin:14px 0;border:0;border-top:1px solid var(--xi-border)}
.xi-cfg__md-link{color:var(--xi-primary);text-decoration:none;border-bottom:1px solid rgba(43,125,233,.35);cursor:pointer}
.xi-cfg__md-link:hover{border-bottom-color:var(--xi-primary)}
.xi-cfg__md-img{display:block;max-width:100%;border-radius:8px;margin:8px 0}
/* 站内缩略图加载不出来，降级成小标 */
.xi-cfg__md-imgph{display:inline-block;padding:0 6px;border-radius:5px;background:rgba(127,127,127,.12);font-size:10.5px;opacity:.6}
.xi-cfg__entry{padding:10px 13px;border:1px solid var(--xi-border);border-radius:10px;background:var(--xi-bg);box-shadow:0 1px 2px rgba(0,0,0,.03)}
.xi-cfg__entry-time{font-size:11px;opacity:.42;margin-bottom:3px}
.xi-cfg__entry-text{font-size:12.5px;line-height:1.65;white-space:pre-wrap;word-break:break-word}
.xi-cfg__entry-mood{margin-top:5px;font-size:11px;opacity:.55;font-style:italic}
.xi-cfg__group-title{margin:12px 0 6px;font-size:11.5px;font-weight:600;opacity:.6}
.xi-cfg__group-title:first-child{margin-top:0}
.xi-cfg__todo{display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:8px;font-size:12px;transition:background .12s}
.xi-cfg__todo:hover{background:rgba(127,127,127,.08)}
.xi-cfg__todo--done{opacity:.45;text-decoration:line-through}
/* 数据里的小动作按钮（做完 / 删掉 / 改一句）：平时很淡，指上去才显形，免得整屏都是按钮 */
.xi-cfg__mini{flex:none;height:23px;padding:0 9px;border-radius:6px;border:1px solid var(--xi-border);background:transparent;color:inherit;font-size:11px;line-height:21px;cursor:pointer;opacity:.5;transition:opacity .12s,border-color .12s,color .12s}
.xi-cfg__mini:hover{opacity:1;border-color:var(--xi-primary);color:var(--xi-primary)}
.xi-cfg__mini:disabled{opacity:.25;cursor:default}
.xi-cfg__mini--quiet:hover{border-color:rgba(214,69,69,.55);color:#d64545}
/* 日记头一行：时间在左，改一句在右 */
.xi-cfg__entry-head{display:flex;align-items:center;gap:8px;margin-bottom:3px}
.xi-cfg__entry-head .xi-cfg__entry-time{flex:1 1 auto;margin-bottom:0}
.xi-cfg__edit{display:flex;flex-direction:column;gap:7px;margin-top:6px}
.xi-cfg__textarea{box-sizing:border-box;width:100%;min-height:66px;padding:9px 11px;border-radius:8px;border:1px solid var(--xi-border);background:transparent;color:inherit;font:inherit;font-size:12.5px;line-height:1.65;resize:vertical;outline:none;transition:border-color .15s,box-shadow .15s}
.xi-cfg__textarea:hover{border-color:rgba(127,127,127,.5)}
.xi-cfg__textarea:focus{border-color:var(--xi-primary);box-shadow:0 0 0 3px rgba(43,125,233,.13)}
.xi-cfg__entry .xi-cfg__input--mood{flex:none;width:100%;box-sizing:border-box;height:28px;font-size:11.5px}
.xi-cfg__edit-actions{display:flex;gap:8px;justify-content:flex-end}
.xi-cfg__money-top{display:flex;align-items:baseline;gap:10px;padding:13px 15px;border:1px solid var(--xi-border);border-radius:12px;background:var(--xi-bg);box-shadow:0 1px 2px rgba(0,0,0,.04)}
.xi-cfg__money-num{font-size:24px;font-weight:650;letter-spacing:.5px;font-variant-numeric:tabular-nums}
.xi-cfg__money-sub{font-size:11.5px;opacity:.45}
.xi-cfg__flow{display:flex;align-items:center;gap:9px;padding:6px 9px;border-radius:8px;font-size:12px;transition:background .12s}
.xi-cfg__flow:hover{background:rgba(127,127,127,.08)}
.xi-cfg__flow-amt{flex:none;width:64px;text-align:right;font-variant-numeric:tabular-nums}
.xi-cfg__flow-amt--in{color:#1a9e5c}
.xi-cfg__flow-amt--out{color:#d64545}
.xi-cfg__flow-note{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.7}
.xi-cfg__flow-time{flex:none;font-size:10.5px;opacity:.35}
.xi-cfg__row-bar{display:flex;align-items:center;gap:8px;padding:4px 8px;font-size:12px}
.xi-cfg__bar{flex:1 1 auto;height:5px;border-radius:3px;background:rgba(127,127,127,.14);overflow:hidden}
.xi-cfg__bar-fill{height:100%;border-radius:3px;background:var(--xi-primary)}
.xi-cfg__bar-fill--neg{background:#d64545}
.xi-cfg__score{flex:none;width:40px;text-align:right;font-variant-numeric:tabular-nums;opacity:.6}
`;

    /**
     * 只注入一次（多个实例共用）。
     * 注意：HMR 换了新 JS 时页面上还留着**旧** <style>，光靠「有就跳过」会让新样式永远不生效
     * （之前改样式要手动刷新整页，就是这个原因），所以这里内容不一样就直接换掉。
     */
    function useInjectedStyle() {
      React.useEffect(() => {
        const id = 'xi-cfg-style';
        let el = document.getElementById(id);
        if (!el) {
          el = document.createElement('style');
          el.id = id;
          document.head.appendChild(el);
        }
        if (el.textContent !== CSS) el.textContent = CSS;
      }, []);
    }

    /** 核心面板：读 /xi/config → 表单 → 保存 */
    function XiConfigPanel(props) {
      const asTab = props?.asTab === true;
      const [open, setOpen] = React.useState(false);
      const [loading, setLoading] = React.useState(false);
      const [data, setData] = React.useState(null);
      const [draft, setDraft] = React.useState({});
      const [original, setOriginal] = React.useState({});
      const [message, setMessage] = React.useState('');
      const [bad, setBad] = React.useState(false);
      /** 当前分组（默认「人格」——最常改的一组） */
      const [group, setGroup] = React.useState('persona');
      /** 当前看的数据视图（null = 在看配置） */
      const [dataKind, setDataKind] = React.useState(null);
      /** 各数据视图的缓存（切回来不用重新拉） */
      const [dataCache, setDataCache] = React.useState({});
      const [loadingData, setLoadingData] = React.useState(false);
      /** 知识库里展开的那篇 */
      const [openNote, setOpenNote] = React.useState(null);
  // 知识库默认全部收起（点开才看内容）——平铺一屏铺不下，见 renderKnowledge 注释
  const [openKb, setOpenKb] = React.useState(null);
  /** 哪个库已经点了「展开全部」 */
  const [kbAll, setKbAll] = React.useState(null);
      /** 数据视图清单（先用手里的当兜底，load 成功后换成后端给的） */
      const [dataViews, setDataViews] = React.useState(DATA_VIEWS);
      /** 正在提交的那一条（按钮先灰掉，防连点） */
      const [busyKey, setBusyKey] = React.useState('');
      /** 正在订正的那条日记 {time, content, mood}；null = 没在改 */
      const [editing, setEditing] = React.useState(null);

      useInjectedStyle();

      const load = React.useCallback(async () => {
        setLoading(true);
        setMessage('');
        setBad(false);
        try {
          const res = await fetch('/xi/config', { headers: { Accept: 'application/json' } });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = await res.json();
          setData(body);
          const next = {};
          for (const p of body.plugins ?? []) next[p.id] = { ...(p.override ?? {}), ...(p.config ?? {}) };
          setDraft(next);
          // 留一份原值快照，用来判断「改过没」
          setOriginal(JSON.parse(JSON.stringify(next)));

          // 顺便拉数据视图清单：**加数据源时只改后端**（lib/data.js 的 DATA_KINDS）
          try {
            const listRes = await fetch('/xi/data?kind=list', { headers: { Accept: 'application/json' } });
            if (listRes.ok) {
              const listBody = await listRes.json();
              if (Array.isArray(listBody?.views) && listBody.views.length) setDataViews(listBody.views);
            }
          } catch {
            /* 拿不到就用内置的那份 */
          }
        } catch (error) {
          setBad(true);
          setMessage(`读取失败：${String(error?.message ?? error)}`);
        } finally {
          setLoading(false);
        }
      }, []);

      // 注意：这里必须在顶层调用（之前的写法把 useEffect 放在 if (asTab) 里，属于条件调用 Hook）
      React.useEffect(() => {
        if (asTab || open) load();
      }, [asTab, open, load]);

      const save = async (pluginId) => {
        setMessage('');
        setBad(false);
        try {
          const res = await fetch('/xi/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: pluginId, config: draft[pluginId] ?? {} }),
          });
          const body = await res.json();
          if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
          // 存成功就把原值同步过去，按钮回到「已保存」
          setOriginal((prev) => ({ ...prev, [pluginId]: JSON.parse(JSON.stringify(draft[pluginId] ?? {})) }));
          setMessage(`${pluginId} 已保存（重启后生效）`);
        } catch (error) {
          setBad(true);
          setMessage(`保存失败：${String(error?.message ?? error)}`);
        }
      };

      const setField = (pluginId, key, value) => {
        setDraft((prev) => ({ ...prev, [pluginId]: { ...(prev[pluginId] ?? {}), [key]: value } }));
      };

      /** 这一卡的配置和加载时比，变了吗 */
      const isDirty = (id) => JSON.stringify(draft[id] ?? {}) !== JSON.stringify(original[id] ?? {});

      /** 拉某个数据视图 */
      const loadData = React.useCallback(async (kind) => {
        setLoadingData(true);
        setMessage('');
        setBad(false);
        try {
          const res = await fetch(`/xi/data?kind=${encodeURIComponent(kind)}&limit=100`, {
            headers: { Accept: 'application/json' },
          });
          const body = await res.json();
          if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
          setDataCache((prev) => ({ ...prev, [kind]: body }));
        } catch (error) {
          setBad(true);
          setMessage(`读取出错：${String(error?.message ?? error)}`);
        } finally {
          setLoadingData(false);
        }
      }, []);

      // 切到某个数据视图、且还没缓存 → 拉一次（只依赖 dataKind，避免循环）
      React.useEffect(() => {
        if (dataKind && !dataCache[dataKind]) void loadData(dataKind);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [dataKind]);

      /**
       * 写：只有两件小事——待办做完/删掉、日记订正一行。
       * 后端转交给 xi-todo / xi-journal 的 store（情绪、记忆、`_history` 备份都在那边做）。
       */
      const submitWrite = async (kind, payload, okText) => {
        setMessage('');
        setBad(false);
        const key = String(payload?.id ?? payload?.time ?? '');
        setBusyKey(key);
        try {
          const res = await fetch('/xi/data', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind, ...payload }),
          });
          const body = await res.json();
          if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
          // 这一栏缓存已经旧了：清掉重拉（不等它，先把成功提示给出去）
          setDataCache((prev) => {
            const next = { ...prev };
            delete next[kind];
            return next;
          });
          void loadData(kind);
          setMessage(okText);
          return true;
        } catch (error) {
          setBad(true);
          setMessage(`没改成：${String(error?.message ?? error)}`);
          return false;
        } finally {
          setBusyKey('');
        }
      };

      /** 点开知识库里的一篇看全文 */
      const openFile = async (kb, rel) => {
        setMessage('');
        // 详情就地展开，先把框撑出来，别让人点了像没反应
        setOpenNote({ kb, rel, text: '' });
        try {
          const res = await fetch(
            `/xi/data?kind=knowledge&kb=${encodeURIComponent(kb)}&file=${encodeURIComponent(rel)}`,
            { headers: { Accept: 'application/json' } },
          );
          const body = await res.json();
          if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
          setOpenNote({ kb, rel, text: body.text });
        } catch (error) {
          setOpenNote(null);
          setBad(true);
          setMessage(`打不开：${String(error?.message ?? error)}`);
        }
      };

      /** 单个字段 */
      const renderField = (p, f, value) => {
        if (f.type === 'bool') {
          return h(
            'label',
            { key: f.key, className: 'xi-cfg__row xi-cfg__checklabel' },
            h('input', {
              type: 'checkbox',
              className: 'xi-cfg__check',
              checked: Boolean(value),
              onChange: (e) => setField(p.id, f.key, e.target.checked),
            }),
            h('span', {}, f.label),
          );
        }
        if (f.type === 'select') {
          return h(
            'div',
            { key: f.key, className: 'xi-cfg__row' },
            h('span', { className: 'xi-cfg__label', title: f.label }, f.label),
            h(
              'select',
              {
                className: 'xi-cfg__select',
                value: value ?? '',
                onChange: (e) => setField(p.id, f.key, e.target.value),
              },
              (f.options ?? []).map((o) => h('option', { key: o, value: o }, o)),
            ),
          );
        }
        return h(
          'div',
          { key: f.key, className: 'xi-cfg__row' },
          h('span', { className: 'xi-cfg__label', title: f.label }, f.label),
          h('input', {
            type: f.type === 'number' ? 'number' : 'text',
            // 数字输入框固定窄一些，别拉满整行
            className: `xi-cfg__input${f.type === 'number' ? ' xi-cfg__input--num' : ''}`,
            value: value ?? '',
            onChange: (e) =>
              setField(p.id, f.key, f.type === 'number' ? Number(e.target.value) : e.target.value),
          }),
        );
      };

      const plugins = data?.plugins ?? [];

      // 按组归位（没归类的进「其他」）
      const byGroup = {};
      for (const p of plugins) {
        const gid = GROUP_OF[p.id] ?? 'other';
        (byGroup[gid] ??= []).push(p);
      }
      // 只显示真有插件的组（「其他」空着就不出现）
      const groups = [...GROUPS, OTHER_GROUP].filter((g) => (byGroup[g.id] ?? []).length > 0);
      // 当前组被过滤掉（比如切到了空组）就退到第一个
      const current = groups.find((g) => g.id === group) ?? groups[0] ?? null;
      const currentPlugins = current ? byGroup[current.id] ?? [] : [];

      /** 这一组里有没保存的改动吗（左侧导航点个小圆点） */
      const dirtyIn = (gid) => (byGroup[gid] ?? []).some((p) => isDirty(p.id));

      /** 一个插件一张卡 */
      const renderCard = (p) => {
        const values = draft[p.id] ?? {};
        /*
         * 字段来源三级：
         *   1. 后端从插件自己的 `Config` 展开的真实字段（最准——插件改 schema，面板自动跟上）
         *   2. 手写表 FIELDS（后端拿不到 schema 时兜底）
         *   3. 按配置值的类型推断（新插件、连手写表都没有）
         */
        const fields = p.fields ?? FIELDS[p.id] ?? inferFields(values);
        const dirty = isDirty(p.id);
        return h(
          'div',
          { key: p.id, className: `xi-cfg__card${dirty ? ' xi-cfg__card--dirty' : ''}` },
          h(
            'div',
            { className: 'xi-cfg__card-head' },
            h(
              'div',
              { className: 'xi-cfg__card-title' },
              TITLES[p.id] ?? p.id,
              h('span', { className: 'xi-cfg__card-id' }, p.id),
            ),
            // 改过才亮起；没改是灰的「已保存」
            h(
              'button',
              {
                type: 'button',
                className: `xi-cfg__save${dirty ? ' xi-cfg__save--on' : ''}`,
                onClick: () => save(p.id),
                disabled: !dirty,
              },
              dirty ? '保存' : '已保存',
            ),
          ),
          fields.length === 0
            ? h('div', { className: 'xi-cfg__empty' }, '（这个插件没有可配项）')
            : h(
                'div',
                { className: 'xi-cfg__rows' },
                // 配置里没有这个键时，用 schema 的默认值显示（不然是空的）
                fields.map((f) => renderField(p, f, values[f.key] ?? f.defaultValue)),
              ),
        );
      };

      // ── 数据视图（看为主；能动的只有两处：待办勾掉/删掉、日记订正一行） ──
      /** 「3日 14:05」这种人话时间 */
      const formatTime = (v) => {
        if (!v) return '';
        const d = new Date(typeof v === 'number' ? v : String(v));
        if (Number.isNaN(d.getTime())) return String(v);
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      };

      /*
       * 知识库：**默认收起**，点开一个库才看里面的东西，并按分类分组。
       * 之前是把所有库的所有文章一路平铺下来（39 篇的库直接铺满一屏），
       * 用户 20261102 明确说不要这样摆。
       *
       * 用户 20261102 又提了两点，这里都按它做：
       *   ① 详情要贴在**点开的那一篇下面**，不能吊在整库最底下；
       *   ② 往下滑时库标题钉在面板顶端。
       * 做法：两列栅格里「下面」按整行算——点开那篇所在的一行走完，就把详情
       * 插进栅格（横跨两列），所以正文就在那篇的正下方、且点的那篇原地不动
       * （不给自己加整行，否则点一下列表会跳）；库标题用 position:sticky。
       */
      const renderKnowledge = (data) => {
        const kbs = data?.kbs ?? [];
        if (!kbs.length) return h('div', { className: 'xi-cfg__center' }, '还没有任何知识库');

        /** 一个库展开后先露这么多篇，剩下的收在「展开全部」后面 */
        const PREVIEW_COUNT = 24;

        /** 一篇知识（点开的那篇加 --on：占满一行 + 高亮） */
        const renderNote = (kbName, f, openHere) =>
          h(
            'div',
            {
              key: f.rel,
              className: `xi-cfg__note${openHere ? ' xi-cfg__note--on' : ''}`,
              // 再点一次同一篇就是收起
              onClick: () => {
                if (openHere) {
                  setOpenNote(null);
                  return;
                }
                void openFile(kbName, f.rel);
              },
            },
            f.category ? h('span', { className: 'xi-cfg__note-cat' }, f.category) : null,
            h('span', { className: 'xi-cfg__note-title', title: f.title }, f.title),
            h('span', { className: 'xi-cfg__note-size' }, `${Math.round(f.size / 100) / 10}KB`),
          );

        return h(
          'div',
          { className: 'xi-cfg__data' },
          kbs.map((kb) => {
            const expanded = openKb === kb.name;
            const showAll = kbAll === kb.name;
            const totalKb = Math.round(kb.files.reduce((sum, f) => sum + (f.size || 0), 0) / 1024);
            const visible = showAll ? kb.files : kb.files.slice(0, PREVIEW_COUNT);
            const rest = kb.files.length - visible.length;
            /** 这个库里点开的是哪一篇（别的库点开的不算） */
            const openRel = openNote && openNote.kb === kb.name ? openNote.rel : null;

            return h(
              'div',
              { key: kb.name, className: 'xi-cfg__kb' },
              h(
                'div',
                {
                  className: 'xi-cfg__kb-head',
                  onClick: () => {
                    setOpenKb(expanded ? null : kb.name);
                    if (expanded) {
                      setKbAll(null);
                      // 库收起来了，里面的详情也一起收，别留一段悬空的正文
                      if (openNote?.kb === kb.name) setOpenNote(null);
                    }
                  },
                  title: expanded ? '点一下收起' : '点一下展开',
                },
                h('span', { className: 'xi-cfg__kb-name' }, `${expanded ? '▾' : '▸'} ${kb.name}`),
                h(
                  'span',
                  { className: 'xi-cfg__kb-desc' },
                  `${kb.desc ? `${kb.desc} · ` : ''}${kb.files.length} 篇${
                    kb.files.length ? ` · ${totalKb}KB` : ''
                  }`,
                ),
              ),
              !expanded
                ? null
                : kb.files.length === 0
                  ? h('div', { className: 'xi-cfg__empty' }, '还是空的')
                  : h(
                      'div',
                      { className: 'xi-cfg__kb-grid' },
                      (() => {
                        /** 这一行里有没有点开的那篇，等这行走完再插详情 */
                        let detailPending = false;
                        return visible.flatMap((f, i) => {
                          const cells = [renderNote(kb.name, f, openRel === f.rel)];
                          if (openRel === f.rel) detailPending = true;
                          // 一行两篇：右栏（奇数位）或最后一篇 = 这行走完了
                          const endOfRow = i % 2 === 1 || i === visible.length - 1;
                          if (detailPending && endOfRow) {
                            detailPending = false;
                            cells.push(
                              h(
                                'div',
                                { key: `${f.rel}#full`, className: 'xi-cfg__full xi-cfg__full--inline' },
                                // 正文按 markdown 渲染（wiki 的引用 / 链接 / 列表才看得懂）
                                openNote.text ? renderMarkdown(openNote.text) : '读取中…',
                              ),
                            );
                          }
                          return cells;
                        });
                      })(),
                    ),
              expanded && rest > 0
                ? h(
                    'div',
                    {
                      className: 'xi-cfg__kb-more',
                      onClick: () => setKbAll(showAll ? null : kb.name),
                    },
                    showAll ? '收起，只看前几篇' : `还有 ${rest} 篇，展开全部`,
                  )
                : null,
            );
          }),
        );
      };

      const renderSelfTimeline = (data) => {
        const list = data?.entries ?? [];
        if (!list.length) return h('div', { className: 'xi-cfg__center' }, '她还没自己待过');
        const label = {
          start: '开了一段',
          did: '做了什么',
          interrupted: '他插话，挂起',
          resume: '接着来',
          finish: '收工',
          shared: '分享了一张图',
          said: '跟他说了一句',
          goodnight: '说了晚安',
          sleep: '睡了',
        };
        return h(
          'div',
          { className: 'xi-cfg__data' },
          list.map((e, i) =>
            h(
              'div',
              { key: `${e.at}-${i}`, className: 'xi-cfg__entry' },
              h('div', { className: 'xi-cfg__entry-time' }, formatTime(e.at)),
              h('div', { className: 'xi-cfg__entry-text' }, `${label[e.kind] ?? e.kind}${e.what ? `：${e.what}` : ''}`),
              e.by || e.how ? h('div', { className: 'xi-cfg__entry-mood' }, `${e.by ? `他${e.by}` : ''}${e.how ?? ''}`) : null,
            ),
          ),
        );
      };

      const renderJournal = (data) => {
        const list = data?.entries ?? [];
        if (!list.length) return h('div', { className: 'xi-cfg__center' }, '还没写过日记');

        /** 同一个 time 才算同一条（时间精确到秒，撞上的概率极小） */
        const isEditing = (e) => Boolean(editing) && editing.time === e.time;

        return h(
          'div',
          { className: 'xi-cfg__data' },
          list.map((e, i) =>
            h(
              'div',
              { key: `${e.time}-${i}`, className: 'xi-cfg__entry' },
              h(
                'div',
                { className: 'xi-cfg__entry-head' },
                h('span', { className: 'xi-cfg__entry-time' }, formatTime(e.time)),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'xi-cfg__mini',
                    onClick: () =>
                      setEditing(
                        isEditing(e) ? null : { time: e.time, content: e.content, mood: e.mood ?? '' },
                      ),
                  },
                  isEditing(e) ? '不改了' : '改一句',
                ),
              ),
              isEditing(e)
                ? h(
                    'div',
                    { className: 'xi-cfg__edit' },
                    h('textarea', {
                      className: 'xi-cfg__textarea',
                      value: editing.content,
                      rows: 3,
                      onChange: (ev) => setEditing((prev) => ({ ...prev, content: ev.target.value })),
                    }),
                    h('input', {
                      type: 'text',
                      className: 'xi-cfg__input xi-cfg__input--mood',
                      value: editing.mood,
                      placeholder: '心情（可以不写）',
                      onChange: (ev) => setEditing((prev) => ({ ...prev, mood: ev.target.value })),
                    }),
                    h(
                      'div',
                      { className: 'xi-cfg__edit-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'xi-cfg__save xi-cfg__save--on',
                          disabled: busyKey === e.time || !String(editing.content).trim(),
                          onClick: async () => {
                            const ok = await submitWrite(
                              'journal',
                              { time: e.time, prev: e.content, content: editing.content, mood: editing.mood },
                              '改好了（旧的一行留在 _history 里，翻得回来）',
                            );
                            if (ok) setEditing(null);
                          },
                        },
                        busyKey === e.time ? '保存中…' : '保存这句',
                      ),
                      h('button', { type: 'button', className: 'xi-cfg__ghost', onClick: () => setEditing(null) }, '算了'),
                    ),
                  )
                : h(
                    'div',
                    {},
                    h('div', { className: 'xi-cfg__entry-text' }, e.content),
                    e.mood ? h('div', { className: 'xi-cfg__entry-mood' }, `心情：${e.mood}`) : null,
                  ),
            ),
          ),
        );
      };

      const renderTodo = (data) => {
        const open = data?.open ?? [];
        const done = data?.done ?? [];
        if (!open.length && !done.length) return h('div', { className: 'xi-cfg__center' }, '她还没记过待办');
        return h(
          'div',
          { className: 'xi-cfg__data' },
          open.length
            ? h(
                'div',
                {},
                h('div', { className: 'xi-cfg__group-title' }, `惦记着（${open.length}）`),
                open.map((t) =>
                  h(
                    'div',
                    { key: t.id, className: 'xi-cfg__todo' },
                    h('span', { style: { opacity: 0.4 } }, '○'),
                    h('span', { style: { flex: '1 1 auto' } }, t.title),
                    t.dueAt ? h('span', { style: { opacity: 0.38, fontSize: 11 } }, formatTime(t.dueAt)) : null,
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'xi-cfg__mini',
                        disabled: busyKey === t.id,
                        title: '做完了（会记进记忆，也会让她开心一下）',
                        onClick: () => {
                          void submitWrite('todo', { id: t.id, action: 'done' }, `做完了：${t.title}`);
                        },
                      },
                      busyKey === t.id ? '…' : '做完',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'xi-cfg__mini xi-cfg__mini--quiet',
                        disabled: busyKey === t.id,
                        title: '不想做了：删掉（1 天内还能从文件里找回来）',
                        onClick: () => {
                          if (!window.confirm(`不想做了？删掉「${t.title}」`)) return;
                          void submitWrite('todo', { id: t.id, action: 'drop' }, `删掉了：${t.title}`);
                        },
                      },
                      '删掉',
                    ),
                  ),
                ),
              )
            : null,
          done.length
            ? h(
                'div',
                {},
                h('div', { className: 'xi-cfg__group-title' }, `做完了（${done.length}）`),
                done.slice(0, 20).map((t) =>
                  h(
                    'div',
                    { key: t.id, className: 'xi-cfg__todo xi-cfg__todo--done' },
                    h('span', {}, '✓'),
                    h('span', { style: { flex: '1 1 auto' } }, t.title),
                  ),
                ),
              )
            : null,
        );
      };

      const renderMoney = (data) => {
        if (!data) return null;
        const yuan = (fen) => `${(Number(fen ?? 0) / 100).toFixed(2)} 元`;
        const flow = data.ledger ?? [];
        return h(
          'div',
          { className: 'xi-cfg__data' },
          h(
            'div',
            { className: 'xi-cfg__money-top' },
            h('span', { className: 'xi-cfg__money-num' }, yuan(data.balanceFen)),
            h(
              'span',
              { className: 'xi-cfg__money-sub' },
              `本周零花 ${yuan(data.totalAllowanceFen)} · 记于 ${data.allowanceWeek || '-'}`,
            ),
          ),
          data.goal
            ? h(
                'div',
                { className: 'xi-cfg__entry' },
                `攒钱目标：${data.goal.title ?? '（没写名字）'} ${yuan(data.goal.targetFen ?? 0)}`,
              )
            : null,
          flow.length
            ? h(
                'div',
                {},
                h('div', { className: 'xi-cfg__group-title' }, '最近流水'),
                flow.map((f, i) => {
                  const fen = Number(f.amountFen ?? 0);
                  const isIn = fen >= 0;
                  return h(
                    'div',
                    { key: i, className: 'xi-cfg__flow' },
                    h(
                      'span',
                      {
                        className: `xi-cfg__flow-amt ${isIn ? 'xi-cfg__flow-amt--in' : 'xi-cfg__flow-amt--out'}`,
                      },
                      `${isIn ? '+' : ''}${(fen / 100).toFixed(2)}`,
                    ),
                    h('span', { className: 'xi-cfg__flow-note' }, f.note || f.category || ''),
                    h('span', { className: 'xi-cfg__flow-time' }, formatTime(f.at)),
                  );
                }),
              )
            : h('div', { className: 'xi-cfg__center' }, '还没有流水'),
        );
      };

      const renderPreferences = (data) => {
        const items = data?.items ?? [];
        if (!items.length) return h('div', { className: 'xi-cfg__center' }, '她还没攒下什么印象');
        const KINDS = {
          topic: '内容',
          game: '游戏',
          music: '音乐',
          activity: '做的事',
          food: '吃的',
          other: '其他',
        };
        const byKind = {};
        for (const it of items) (byKind[it.kind] ??= []).push(it);
        return h(
          'div',
          { className: 'xi-cfg__data' },
          Object.entries(byKind).map(([kind, list]) =>
            h(
              'div',
              { key: kind },
              h('div', { className: 'xi-cfg__group-title' }, `${KINDS[kind] ?? kind}（${list.length}）`),
              list.slice(0, 10).map((it) =>
                h(
                  'div',
                  { key: it.key, className: 'xi-cfg__row-bar' },
                  h(
                    'span',
                    {
                      style: {
                        flex: '0 0 150px',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                      title: it.key,
                    },
                    it.key,
                  ),
                  h(
                    'span',
                    { className: 'xi-cfg__bar' },
                    h('span', {
                      className: `xi-cfg__bar-fill${it.score < 0 ? ' xi-cfg__bar-fill--neg' : ''}`,
                      style: { width: `${Math.min(100, Math.abs(it.score))}%` },
                    }),
                  ),
                  h('span', { className: 'xi-cfg__score' }, String(it.score)),
                ),
              ),
            ),
          ),
        );
      };

      const renderCapabilities = (data) => {
        const list = data?.abilities ?? [];
        if (!list.length) return h('div', { className: 'xi-cfg__center' }, '还没有记录');
        const byModule = {};
        for (const a of list) (byModule[a.module] ??= []).push(a);
        return h(
          'div',
          { className: 'xi-cfg__data' },
          Object.entries(byModule).map(([mod, arr]) =>
            h(
              'div',
              { key: mod },
              h('div', { className: 'xi-cfg__group-title' }, `${mod}（${arr.length}）`),
              arr.map((a) =>
                h(
                  'div',
                  { key: a.ability, className: 'xi-cfg__todo' },
                  h('span', { style: { opacity: 0.35 } }, '·'),
                  h('span', {}, a.ability),
                ),
              ),
            ),
          ),
        );
      };

      const renderErrors = (data) => {
        const list = data?.entries ?? [];
        const comps = data?.byComponent ?? [];
        if (!list.length) return h('div', { className: 'xi-cfg__center' }, '没有错误记录');
        return h(
          'div',
          { className: 'xi-cfg__data' },
          comps.length
            ? h(
                'div',
                {},
                h('div', { className: 'xi-cfg__group-title' }, `按来源（共 ${data.total} 条）`),
                comps.map((c) =>
                  h(
                    'div',
                    { key: c.name, className: 'xi-cfg__row-bar' },
                    h('span', { style: { flex: '0 0 100px' } }, c.name),
                    h(
                      'span',
                      { className: 'xi-cfg__bar' },
                      h('span', {
                        className: 'xi-cfg__bar-fill xi-cfg__bar-fill--neg',
                        style: { width: `${Math.min(100, (c.count / comps[0].count) * 100)}%` },
                      }),
                    ),
                    h('span', { className: 'xi-cfg__score' }, String(c.count)),
                  ),
                ),
              )
            : null,
          h('div', { className: 'xi-cfg__group-title' }, '最近几条'),
          list.map((e, i) =>
            h(
              'div',
              { key: `${e.ts}-${i}`, className: 'xi-cfg__entry' },
              h(
                'div',
                { className: 'xi-cfg__entry-time' },
                `${formatTime(e.ts)} · ${e.component}/${e.event}${e.count > 1 ? ` ×${e.count}` : ''}`,
              ),
              h('div', { className: 'xi-cfg__entry-text' }, e.message),
            ),
          ),
        );
      };

      const renderBackups = (data) => {
        const list = data?.items ?? [];
        if (!list.length) return h('div', { className: 'xi-cfg__center' }, '还没有备份');
        return h(
          'div',
          { className: 'xi-cfg__data' },
          list.map((b) =>
            h(
              'div',
              { key: b.name, className: 'xi-cfg__entry' },
              h(
                'div',
                { className: 'xi-cfg__entry-time' },
                `${b.name} · ${(b.size / 1024).toFixed(1)} KB`,
              ),
              h(
                'div',
                { style: { fontSize: 11.5, opacity: 0.6, marginTop: 2 } },
                b.parts.length ? b.parts.join(' · ') : '（空）',
              ),
            ),
          ),
        );
      };

      const renderCost = (data) => {
        if (!data) return null;
        const yuan = (v) => `¥${Number(v ?? 0).toFixed(2)}`;
        const byDay = data.byDay ?? [];
        const maxYuan = byDay.length ? Math.max(0.01, byDay[0].yuan) : 0.01;
        return h(
          'div',
          { className: 'xi-cfg__data' },
          h(
            'div',
            { className: 'xi-cfg__money-top' },
            h('span', { className: 'xi-cfg__money-num' }, yuan(data.yuan)),
            h(
              'span',
              { className: 'xi-cfg__money-sub' },
              `${data.total} 笔 · 缓存命中 ${(data.hitRate * 100).toFixed(1)}%`,
            ),
          ),
          byDay.length
            ? h(
                'div',
                {},
                h('div', { className: 'xi-cfg__group-title' }, '按天'),
                byDay.map((d) =>
                  h(
                    'div',
                    { key: d.day, className: 'xi-cfg__row-bar' },
                    h('span', { style: { flex: '0 0 74px' } }, d.day.slice(5)),
                    h(
                      'span',
                      { className: 'xi-cfg__bar' },
                      h('span', {
                        className: 'xi-cfg__bar-fill',
                        style: { width: `${Math.min(100, (d.yuan / maxYuan) * 100)}%` },
                      }),
                    ),
                    h('span', { className: 'xi-cfg__score', style: { width: 56 } }, yuan(d.yuan)),
                  ),
                ),
              )
            : h('div', { className: 'xi-cfg__center' }, '还没有用量记录'),
          h(
            'div',
            { style: { fontSize: 11, opacity: 0.42, marginTop: 4, lineHeight: 1.7 } },
            `token：未缓存 ${Number(data.uncached).toLocaleString()} / 缓存读 ${Number(
              data.cacheRead,
            ).toLocaleString()} / 输出 ${Number(data.output).toLocaleString()}（单价按 deepseek-flash 估算）`,
          ),
        );
      };

      const renderDataView = () => {
        const data = dataCache[dataKind];
        if (loadingData && !data) return h('div', { className: 'xi-cfg__center' }, '读取中…');
        if (!data) return h('div', { className: 'xi-cfg__center' }, '没读到数据');
        switch (dataKind) {
          case 'knowledge':
            return renderKnowledge(data);
          case 'journal':
            return renderJournal(data);
          case 'self':
            return renderSelfTimeline(data);
          case 'todo':
            return renderTodo(data);
          case 'money':
            return renderMoney(data);
          case 'preferences':
            return renderPreferences(data);
          case 'capabilities':
            return renderCapabilities(data);
          case 'errors':
            return renderErrors(data);
          case 'backups':
            return renderBackups(data);
          case 'cost':
            return renderCost(data);
          default:
            return h('div', { className: 'xi-cfg__center' }, '未知视图');
        }
      };

      const body = h(
        'div',
        { className: 'xi-cfg' },
        // 头部：标题 + 刷新
        h(
          'div',
          { className: 'xi-cfg__head' },
          h(
            'div',
            {},
            h('div', { className: 'xi-cfg__title' }, '汐的插件配置'),
            h(
              'div',
              { className: 'xi-cfg__sub' },
              `${groups.length} 组 · ${plugins.length} 个插件 · 保存后写进 cordis.patch.yml`,
            ),
          ),
          h('button', { type: 'button', className: 'xi-cfg__ghost', onClick: load }, loading ? '读取中…' : '刷新'),
        ),

        // 状态条（成功蓝 / 失败红）
        message ? h('div', { className: `xi-cfg__toast${bad ? ' xi-cfg__toast--bad' : ''}` }, message) : null,

        // 空态 / 加载态
        loading && plugins.length === 0 ? h('div', { className: 'xi-cfg__center' }, '读取中…') : null,
        !loading && plugins.length === 0
          ? h('div', { className: 'xi-cfg__center' }, '没有读到插件配置')
          : null,

        // 左：两段导航（配置组 + 数据视图）  右：配置卡 / 数据视图
        h(
          'div',
          { className: 'xi-cfg__layout' },
          h(
            'div',
            { className: 'xi-cfg__nav' },
            h('div', { className: 'xi-cfg__nav-sec' }, '配置'),
            groups.map((g) =>
              h(
                'button',
                {
                  key: g.id,
                  type: 'button',
                  className: `xi-cfg__nav-item${!dataKind && current?.id === g.id ? ' xi-cfg__nav-item--on' : ''}`,
                  onClick: () => {
                    setDataKind(null);
                    setGroup(g.id);
                  },
                },
                h('span', { className: 'xi-cfg__nav-label' }, g.label),
                dirtyIn(g.id)
                  ? h('span', { className: 'xi-cfg__nav-dot', title: '这组有未保存的改动' })
                  : h('span', { className: 'xi-cfg__nav-count' }, String((byGroup[g.id] ?? []).length)),
              ),
            ),
            h('div', { className: 'xi-cfg__nav-sec' }, '数据'),
            dataViews.map((v) =>
              h(
                'button',
                {
                  key: v.kind,
                  type: 'button',
                  className: `xi-cfg__nav-item${dataKind === v.kind ? ' xi-cfg__nav-item--on' : ''}`,
                  onClick: () => {
                    setOpenNote(null);
                    setBad(false);
                    setMessage('');
                    setDataKind(v.kind);
                  },
                },
                h('span', { className: 'xi-cfg__nav-label' }, v.label),
              ),
            ),
            h(
              'div',
              { className: 'xi-cfg__nav-hint' },
              dataKind
                ? dataViews.find((v) => v.kind === dataKind)?.hint ?? ''
                : current?.hint ?? '',
            ),
          ),
          h(
            'div',
            { className: 'xi-cfg__main' },
            dataKind
              ? h(
                  'div',
                  { className: 'xi-cfg__main-head' },
                  h(
                    'span',
                    { className: 'xi-cfg__main-title' },
                    dataViews.find((v) => v.kind === dataKind)?.label ?? '',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'xi-cfg__ghost',
                      style: { marginLeft: 'auto', height: 24, fontSize: 11.5, padding: '0 9px' },
                      onClick: () => void loadData(dataKind),
                    },
                    loadingData ? '刷新中…' : '刷新',
                  ),
                )
              : h(
                  'div',
                  { className: 'xi-cfg__main-head' },
                  h('span', { className: 'xi-cfg__main-title' }, current?.label ?? ''),
                  h('span', { className: 'xi-cfg__main-hint' }, `${currentPlugins.length} 个插件`),
                ),
            dataKind ? renderDataView() : currentPlugins.map(renderCard),
          ),
        ),

        h('div', { className: 'xi-cfg__foot' }, '提示：保存会写入 profile 的 cordis.patch.yml，重启后生效。'),
      );

      // 侧边栏 Tab 模式：直接铺开面板，不需要「点开」按钮
      if (asTab) {
        return h('div', { style: { overflow: 'auto', height: '100%' } }, body);
      }

      // 输入框按钮模式（fallback）
      return h(
        'div',
        { style: { display: 'inline-flex', flexDirection: 'column', gap: 6, padding: '2px 4px' } },
        h(
          'button',
          {
            type: 'button',
            className: 'xi-cfg__ghost',
            onClick: () => setOpen((v) => !v),
            style: { height: 28, padding: '0 12px' },
          },
          '⚙ 汐设置',
        ),
        open
          ? h(
              'div',
              {
                style: {
                  position: 'absolute',
                  bottom: 42,
                  left: 0,
                  zIndex: 9999,
                  width: 500,
                  maxHeight: '68vh',
                  overflow: 'auto',
                  border: '1px solid var(--dsw-alias-border, #d0d0d0)',
                  borderRadius: 12,
                  background: 'var(--dsw-alias-bg, #fff)',
                  boxShadow: '0 12px 36px rgba(0,0,0,.2)',
                },
              },
              body,
            )
          : null,
      );
    }

    /** 左侧栏图标：panellist 只给 { size, active }，文字由注册时的 label 提供 */
    function XiConfigIcon(props) {
      const size = props?.size ?? 16;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
        h('path', { d: 'M12 2.8 20 7.2v9.6L12 21.2 4 16.8V7.2L12 2.8Z' }),
        h('path', { d: 'M4 7.2 12 11.6l8-4.4' }),
        h('path', { d: 'M12 11.6v9.6' }),
      );
    }

    /** 中间主栏里的完整面板（铺开形态，跟「插件」「自动化任务」一样占满主栏） */
    function XiConfigMain() {
      return h(XiConfigPanel, { asTab: true });
    }

    /** 预算页的图标（钱包/硬币轮廓，跟「汐设置」区分开） */
    function XiBudgetIcon(props) {
      const size = props?.size ?? 16;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
        h('rect', { x: 3, y: 6, width: 18, height: 13, rx: 2.5 }),
        h('path', { d: 'M3 10h18' }),
        h('circle', { cx: 16.5, cy: 14.5, r: 1.4 }),
      );
    }

    /**
     * 预算页：今天用了多少 / 每天上限。
     *
     * **这是系统侧保险，不是给汐看的 KPI**：页面只给你看，数值不注入她的上下文，
     * 也不驱动她的行为（xi-cost 的红线：只记账、不做降级阶梯）。
     */
    function XiBudgetPanel() {
      const [state, setState] = React.useState(null);
      const [draft, setDraft] = React.useState('');
      const [message, setMessage] = React.useState('');
      const [bad, setBad] = React.useState(false);
      const [busy, setBusy] = React.useState(false);

      const applyState = (data) => {
        setState(data);
        setDraft(String(data?.dailyTokens ?? 0));
      };

      const readJson = async (res) => {
        const type = res.headers.get('content-type') || '';
        // 路由没注册时 /xi/budget 可能落到别的处理里、回空体或 HTML —— 别让页面吃 Unexpected end of JSON
        if (!type.includes('application/json')) {
          throw new Error('预算端点还没起来（重启 dsh 后可用；日志里应有「已注册 /xi/budget」）');
        }
        const data = await res.json();
        if (!res.ok || data?.error) throw new Error(data?.error || `HTTP ${res.status}`);
        return data;
      };

      const load = React.useCallback(async () => {
        try {
          const data = await readJson(await fetch('/xi/budget'));
          applyState(data);
          setBad(false);
          setMessage('');
        } catch (error) {
          setBad(true);
          setMessage(`读不到预算：${String(error?.message ?? error)}`);
        }
      }, []);

      React.useEffect(() => {
        void load();
      }, [load]);

      const save = async () => {
        setBusy(true);
        setMessage('');
        setBad(false);
        try {
          const data = await readJson(
            await fetch('/xi/budget', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ dailyTokens: Number(draft) || 0 }),
            }),
          );
          if (!data?.ok) throw new Error(data?.error ?? '保存失败');
          applyState(data);
          setMessage(Number(data.dailyTokens) > 0 ? '存好了。超了只提醒，不会掐她的活动。' : '已改成不限。');
        } catch (error) {
          setBad(true);
          setMessage(`没存上：${String(error?.message ?? error)}`);
        } finally {
          setBusy(false);
        }
      };

      const used = Number(state?.usedTokens ?? 0);
      const limit = Number(state?.dailyTokens ?? 0);
      const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;

      const label = {
        fontSize: 12,
        opacity: 0.6,
        marginBottom: 4,
      };
      const card = {
        padding: '18px 20px',
        borderRadius: 12,
        border: '1px solid var(--xi-border)',
        background: 'var(--xi-bg, transparent)',
        maxWidth: 560,
      };

      return h(
        'div',
        { style: { padding: '18px 4px' } },
        h('div', { style: { fontSize: 15, fontWeight: 600, marginBottom: 4 } }, '每日 token 预算'),
        h(
          'div',
          { style: { fontSize: 12, opacity: 0.55, marginBottom: 16, lineHeight: 1.6 } },
          '系统侧的保险，只防账单失控。它不注入汐的上下文，也不会因为她超了就停她的活动——要不要收敛，是代码里另外判断的事。',
        ),
        h(
          'div',
          { style: card },
          h('div', { style: label }, '今天已用'),
          h(
            'div',
            { style: { fontSize: 20, fontWeight: 600, fontVariantNumeric: 'tabular-nums' } },
            `${used.toLocaleString()} tok`,
            h('span', { style: { fontSize: 12, opacity: 0.55, marginLeft: 8 } }, `约 ${Number(state?.usedYuan ?? 0).toFixed(2)} 元`),
          ),
          limit > 0
            ? h(
                'div',
                { style: { marginTop: 10 } },
                h(
                  'div',
                  { style: { height: 6, borderRadius: 999, background: 'rgba(127,127,127,.15)', overflow: 'hidden' } },
                  h('div', {
                    style: {
                      width: `${pct}%`,
                      height: '100%',
                      background: state?.exceeded ? '#d9534f' : 'var(--xi-primary, #2b7de9)',
                      transition: 'width .2s',
                    },
                  }),
                ),
                h(
                  'div',
                  { style: { fontSize: 12, marginTop: 6, opacity: 0.6 } },
                  state?.exceeded
                    ? `今天已经用完了 ${limit.toLocaleString()} tok 的上限（超出 ${(used - limit).toLocaleString()}）`
                    : `还剩 ${Number(state?.remaining ?? 0).toLocaleString()} tok`,
                ),
              )
            : h('div', { style: { fontSize: 12, marginTop: 10, opacity: 0.6 } }, '现在不限，用多少都不会提醒。'),
        ),
        h(
          'div',
          { style: { ...card, marginTop: 14 } },
          h('div', { style: label }, '每天上限（tok，0 = 不限）'),
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 4 } },
            h('input', {
              type: 'number',
              min: 0,
              step: 100000,
              value: draft,
              onChange: (event) => setDraft(event.target.value),
              style: {
                width: 200,
                padding: '7px 10px',
                borderRadius: 8,
                border: '1px solid var(--xi-border)',
                background: 'transparent',
                color: 'inherit',
                fontSize: 13,
              },
            }),
            h(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: () => void save(),
                style: {
                  padding: '7px 14px',
                  borderRadius: 8,
                  border: '1px solid var(--xi-border)',
                  background: busy ? 'rgba(127,127,127,.08)' : 'var(--xi-primary, #2b7de9)',
                  color: busy ? 'inherit' : '#fff',
                  fontSize: 13,
                  cursor: busy ? 'default' : 'pointer',
                },
              },
              busy ? '保存中…' : '保存',
            ),
          ),
          h('div', { style: { fontSize: 11.5, opacity: 0.45, marginTop: 8, lineHeight: 1.6 } }, '建议值：5,000,000 tok/天（够正常聊天 + 几段独处）。改完立即生效，不用重启。'),
        ),
        message &&
          h(
            'div',
            { style: { marginTop: 12, fontSize: 12.5, color: bad ? '#d9534f' : 'var(--xi-primary, #2b7de9)' } },
            message,
          ),
      );
    }

    function XiBudgetMain() {
      return h(XiBudgetPanel);
    }

    /**
     * 左侧栏入口的 id：sidebar.panellist 的 id 同时就是 main 主栏的 panel key，
     * 两边必须一模一样，点侧栏那一行才会打开这个面板。
     */
    const PANEL_ID = 'xi-config-ui';
    /** 预算页的 panel key（侧栏 id 与 main key 必须一致） */
    const BUDGET_PANEL_ID = 'xi-budget';

    return {
      inject: ['slots'],
      apply(ctx) {
        const disposers = [];
        const track = (dispose) => {
          if (typeof dispose === 'function') disposers.push(dispose);
        };

        // ① 左侧栏入口 + 主栏面板（跟「插件」「自动化任务」并排）
        try {
          track(
            ctx.slots.inject('sidebar.panellist', () =>
              ctx.slots.register(
                { name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: '汐设置' },
                XiConfigIcon,
              ),
            ),
          );
          track(
            ctx.slots.inject('main', () =>
              ctx.slots.register({ name: 'main', key: PANEL_ID }, XiConfigMain),
            ),
          );
          // 「预算」紧跟「汐设置」后面（order 21），单独一个页
          track(
            ctx.slots.inject('sidebar.panellist', () =>
              ctx.slots.register(
                { name: 'sidebar.panellist', id: BUDGET_PANEL_ID, order: 21, label: '预算' },
                XiBudgetIcon,
              ),
            ),
          );
          track(
            ctx.slots.inject('main', () =>
              ctx.slots.register({ name: 'main', key: BUDGET_PANEL_ID }, XiBudgetMain),
            ),
          );
          console.log('[xi-config-ui] 已注册左侧栏入口「汐设置」「预算」');
        } catch (error) {
          console.warn('[xi-config-ui] 注册左侧栏入口失败，退回输入框按钮', error);
          // ② 兜底：输入框旁的按钮（侧栏注册不上时至少还能进配置）
          try {
            track(
              ctx.slots.inject('conversation.composer.dock', () =>
                ctx.slots.register(
                  { name: 'conversation.composer.dock', id: 'xi-config', order: -1000 },
                  XiConfigPanel,
                ),
              ),
            );
            console.log('[xi-config-ui] 已注册 composer.dock 按钮（兜底）');
          } catch (fallbackError) {
            console.error('[xi-config-ui] 注册失败', fallbackError);
          }
        }

        // 插件卸载 / 热重载时把两边注册一起摘掉，免得留下点不开的空入口。
        // 注意 cordis 的语义：ctx.effect(cb) 会**立刻执行** cb，cb 的返回值才是卸载时调的清理函数。
        // （第一版把清理直接写在 cb 体里，结果注册刚做完就被自己摘掉，界面上什么都没有。）
        ctx.effect?.(() => () => {
          for (const dispose of disposers.splice(0)) {
            try {
              dispose();
            } catch {}
          }
        });
      },
    };
  },
});
