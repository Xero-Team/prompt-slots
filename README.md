# prompt-slots

给 OpenCode 做提示词组装与注入的插件。**主提示词只由具名段（section）组装**：
`prompt.config.json` 声明一份有序的段清单，每段一个文件，按缓存档位（`immutable` /
`stable` / `volatile`）分别落到系统前缀和消息末尾，并带段级记忆化、token 审计与缓存
破坏检测。其余位置（用户输入、临时生成请求、工具与注册表）仍用「槽位（slot）」注入：
一个文件就是一个槽位，文件名决定文本落在请求的哪个位置，扩展名决定用什么引擎渲染。

- 插件 ID：`prompt-slots`，日志前缀 `[prompt-slots]`
- 包名：`opencode-prompt-slots`，CLI：`prompt-slots`（`dist/cli.js`）
- 运行时目录名保持 `prompt-inject/`，与旧安装兼容
- 依赖 `@opencode/plugin` 2.4.3：同一个包提供 server（`.`）、TUI（`./tui`）与 RPC（`./rpc`）三部分

除了系统前缀与动态尾部，还有三条通道：`entry.<key>` 槽位把文本写成会话级
`<context key>` 指令条目；`sections[].match` 按本次请求的工具、模型、agent 和最近触碰的
路径决定某段是否存在；`immutable` 段的渲染结果落进插件存储，跨重启复用。TUI 部分的
`/slots` 按需读取上一请求的段数、token 估算与缓存命中率，逐段展开明细。

## 项目结构

```
prompt-slots/
├── Makefile               构建、安装、格式化、检查、清理的唯一入口
├── package.json           依赖、脚本、插件清单（exports 指向 dist/）
├── tsconfig.json          strict + noUncheckedIndexedAccess，bun check 用
├── eslint.config.js       类型感知的 ESLint 扁平配置
├── .prettierrc.json       代码、测试、文档、JSON 的格式口径
├── src/
│   ├── index.ts           插件入口：注册全部钩子、组装主提示词、发布 entry、注册 RPC
│   ├── sections.ts        具名段：门控、请求谓词、缓存分级、组装（主提示词的唯一载体）
│   ├── cache.ts           缓存档位：immutable/stable/volatile 校验、冻结上下文、段级记忆化、审计
│   ├── durable.ts         immutable 段的持久化记忆（ctx.storage 分页读写）
│   ├── cacheBreak.ts      提示缓存破坏检测：跨轮快照、下降判定与归因
│   ├── config.ts          prompt.config.json 分层、flags 门控表、sections[].match 与环境变量覆盖
│   ├── match.ts           请求谓词：工具/模型/agent 匹配、从工具调用提取触碰路径
│   ├── patterns.ts        `*` 通配匹配（谓词与工具目标共用）
│   ├── slots.ts           槽位文法：静态槽位表、entry 槽位、模式槽位与 combine 模式解析、disabled 匹配
│   ├── files.ts           目录解析、扩展名优先级、槽位发现、变更摘要
│   ├── context.ts         渲染上下文：环境探测、时间格式化、原生指令源
│   ├── content.ts         渲染引擎：脚本 / Handlebars / Jinja2 / 原样文本
│   ├── registry.ts        agent 与 skill 的注册表注入（transform + 热重载）
│   ├── status.ts          每个会话最后一次组装的快照（段、token、缓存、破坏诊断）
│   ├── rpc.ts             server 与 TUI 共享的 RPC 定义（导出为 `./rpc`）
│   ├── tui.tsx            TUI 部分：`/slots` 明细命令（导出为 `./tui`）
│   ├── log.ts             统一日志前缀与去重上报
│   └── cli.ts             预览命令：列出槽位与段、渲染单个槽位、预览组装结果
├── templates/             默认注入模板（安装时复制到运行时目录）
│   ├── prompt.config.json 默认配置：flags + sections 清单
│   └── sections/          默认段文件，一个文件一段
├── test/                  bun test：文法、发现、配置、门控、渲染、模板、段与 CLI
└── scripts/install.ts     安装插件与模板
```

## 快速开始

```sh
make deps        # bun install
make check       # 格式 + lint + 类型 + 测试
make build       # 打包到 dist/
make install     # 安装插件，并补齐缺失的模板
```

安装结果：

```
~/.config/opencode/plugins/prompt-slots/   插件本体（dist/ + package.json + README + LICENSE）
~/.config/opencode/prompt-inject/          运行时模板与配置（用户数据，默认不覆盖）
```

`$XDG_CONFIG_HOME` 生效时，上面两处改为 `$XDG_CONFIG_HOME/opencode/...`。
运行中的服务会自动发现新的插件目录；如果没生效，`opencode service restart`。

## 构建为什么是一个 bundle

OpenCode 的插件加载器不会从上级 `node_modules` 解析裸包说明符，之前只能把
`handlebars` 与 `nunjucks` 手工预打包进 `vendor/`。现在 `make build` 直接用
`bun build` 把两个引擎内联进 `dist/index.js`，只把宿主提供的模块标成 external：

- 在 `server` 侧是 `@opencode/plugin`（以及它的子路径）和 `@opencode/ai/effect`；
- 在 TUI 侧是 `@opencode/plugin/tui`、`@opencode/plugin/rpc`、`solid-js` 与 `@opentui/*`，
  宿主自带这些包，插件目录不重复安装。当前 TUI 部分只用前两个：`/slots` 不渲染 JSX，
  弹窗与 toast 都由宿主 API 提供。

产物有四个入口：`dist/index.js`（server）、`dist/cli.js`（预览命令）、`dist/rpc.js`
（供其他客户端 import 的 RPC 定义）与 `dist/tui.js`（TUI 部分）：

- 插件目录只有 `dist/` + `package.json`，没有 `node_modules`，也不需要重建 `vendor/`
- 依赖版本由 `bun.lock` 固定，`dist/` 是产物，可随时重建
- `package.json` 的 `exports` 把 `.`、`./cli`、`./rpc`、`./tui` 分别指到上面四个文件

## 目录与优先级

```
<会话目录>/.opencode/prompt-inject/      最具体
<工作区根>/.opencode/prompt-inject/
~/.config/opencode/prompt-inject/        全局，最终兜底
```

三个目录依次搜索，同名槽位、同名段文件谁更具体谁生效。目录不存在就跳过，所以可以只放全局。
`prompt-inject/` 是本插件的约定，不是 OpenCode 的官方目录，不会和 `agents/`、
`commands/`、`skills/`、`plugins/` 冲突。

## 文件形态

扩展名决定引擎，同一目标在**同一个目录**里有多份时按下面的顺序取第一个：

| 扩展名                    | 引擎                               |
| ------------------------- | ---------------------------------- |
| `.ts` `.mts` `.js` `.mjs` | 脚本，默认导出一个函数（可 async） |
| `.hbs`                    | Handlebars，渲染后注入             |
| `.j2` `.jinja2`           | Jinja2（Nunjucks），渲染后注入     |
| `.md` `.txt`              | 原样注入，作为兜底                 |

- **段文件**放在各根目录的 `sections/` 下，由 `sections` 清单按 `file` 引用。
- **槽位文件**必须平铺在 `prompt-inject/` 下，不支持子目录；其他文件（比如 `README.md`）
  不会被注入，`make preview` 会把它们列成 ignored。

## 注入落点与持久性

同一份渲染结果，落点不同，对会话记录和提示缓存的影响完全不同。排查"提示词没生效"或
"缓存为什么掉了"时先看这张表：

| 落点                                              | 写进会话记录                 | 进入请求前缀         | 来源            |
| ------------------------------------------------- | ---------------------------- | -------------------- | --------------- |
| `sections` 的 `scope: "stable"`                   | 否，只改本次请求副本         | 是                   | 系统前缀        |
| `sections` 的 `scope: "dynamic"`                  | 否                           | 否，在历史末尾       | 消息末尾 system |
| `entry.<key>`                                     | 是，会话级 instructions 条目 | 是，宿主并入         | 独立通道        |
| `prompt`                                          | 是，用户消息本体             | 否，在历史尾部       | 请求准入        |
| `tool.<name>.result`                              | 是，工具结果                 | 否，在历史尾部       | 工具执行后      |
| `tool.<name>.description` / `.parameter`          | 否                           | 是                   | 工具定义        |
| `compaction` / `generate` / `title` 的 `*.system` | 否                           | 是，该请求自己的前缀 | 辅助请求        |
| 同上 `*.tail`                                     | 否                           | 否                   | 辅助请求        |

- **只改请求副本**的落点（系统前缀、工具定义、辅助请求）不写会话记录：会话日志保持原样，
  插件被卸载等于从未启用过。
- **`entry.<key>`** 走 SDK 的 `session.instructions.entry`，服务端把它放在 `api/<key>`
  命名空间下持久保存，所以跨重启仍在；卸载时插件会主动清掉自己发布过的 key。宿主最终
  把它并入系统指令，因此它同样在前缀里——但 `cacheBreak.ts` 只快照本插件组装的前缀文本
  与工具描述，不覆盖 entry，entry 引起的缓存下降会被归因为"系统提示变了"或完全不报。
- **`prompt` 与 `tool.*.result`** 改的是入库文本本身：前者是用户消息，后者是工具返回。
  它们会进入后续请求的历史，因此是"注入一次、长期占额度"的落点，不受 `budget` 约束。
- 只有落在**前缀**的改动才可能打碎提示缓存。`cacheBreak.ts` 的归因正是围绕系统前缀与
  工具描述这两处展开；`dynamic` 段、`prompt`、`tool.*.result` 都在历史之后或之外。

## 具名段：主提示词的唯一模式

系统前缀和消息末尾不再有单体模板。`prompt.config.json` 的 `sections` 是主提示词的
**唯一来源**，每段是一个独立、可门控、可裁剪、带缓存档位的文件：

```jsonc
// prompt.config.json
{
  "cache": "stable", // 段未声明 cache 时的默认档位
  "flags": { "research": true, "tone-zh": true },
  "sections": [
    { "id": "role", "file": "role.hbs", "cache": "immutable" },
    { "id": "environment", "file": "environment.hbs", "cache": "stable" },
    { "id": "tone", "file": "tone.hbs", "cache": "stable", "when": ["tone-zh"] },
    { "id": "builtin-tools", "file": "builtin-tools.hbs", "cache": "stable" },
    { "id": "research", "file": "research.hbs", "cache": "stable", "when": ["research"] },
    { "id": "git", "file": "git.hbs", "cache": "stable", "match": { "tools": ["bash"], "paths": [".git/*"] } },
    {
      "id": "tone",
      "file": "tone.hbs",
      "cache": "stable",
      "variants": [{ "models": ["anthropic/claude-*"], "file": "tone-claude.hbs" }],
    },
    {
      "id": "runtime",
      "file": "runtime.hbs",
      "scope": "dynamic",
      "cache": "volatile",
      "reason": "per-request token usage and clock",
    },
  ],
}
```

- `id`：稳定标识。`disabled` 可以按 id 关掉某一段（沿用 `tool.*` 那套前缀匹配），
  更具体的配置层也能按 id 覆盖单段，而不必替换整张清单。
- `file`：先在各根目录的 `sections/` 下找，找不到再相对会话目录找；绝对路径直接读。
  与槽位文件一样支持 `.hbs`/`.j2`/`.md`/脚本等全部引擎。
- `when`：门控表里的键，全部为真才渲染，`!名字` 取反，不写则恒开。门控表由 `flags`
  分层合并而来，并投影成模板变量 `features.<名字>`，所以 `{{#if features.research}}`
  和段的 `when` 用的是同一张表。
- `match`：请求谓词，见下。`when` 看配置，`match` 看这一次请求实际是什么。
- `scope`：`stable`（默认）进系统前缀，`dynamic` 落成消息历史末尾的一条 system 消息
  （可以读 `runtime.*` 这类每请求值）。`dynamic` 隐含 `volatile`。
- `cache`：缓存档位，见下一节。未声明时取顶层 `cache`，再缺省为 `stable`。
- `reason`：`cache: volatile` 时**必填**，说明该段为何必须每轮重算。
- `variants`：按模型换文件。按顺序取第一个 `models` 命中且 `exclude` 不命中的变体，
  都不命中时回落 `file`。`immutable` 段不允许 `variants`（文本会随模型变化），
  `validateOptions()` 会拒绝。
- `priority`：配置了 `budget` 时的保留优先级，数值越小越先被丢弃，省略为 `0`。同优先级
  按清单从后往前丢，所以清单末尾是最便宜的可弃项。`immutable` 段不参与。

### 请求谓词 `match`

`match` 让段的去留取决于本次请求，而不只是静态配置。声明的每个字段都要成立；不写或空
数组等于不限制：

| 字段    | 含义                                                                       |
| ------- | -------------------------------------------------------------------------- |
| `tools` | 每个模式都要匹配一个可用工具名，例如 `"read"`、`"execute"`、`"context7_*"` |
| `paths` | 至少一个模式要匹配最近工具调用触碰过的路径                                 |
| `model` | 匹配 `provider/id` 或裸 model id，例如 `"anthropic/claude-*"`              |
| `agent` | 匹配当前 agent 名                                                          |

- 模式只支持 `*`（任意字符，跨 `/` 也匹配），其余字符按字面处理；`src/*.ts` 连
  `src/a/b.ts` 也算命中。
- `paths` 的值是启发式提取的：扫描最近 40 条消息里的 `tool-call` 入参，取
  `filePath` / `path` / `files` / `directory` 这类路径型键（含数组），最多 200 条，
  同时给出绝对路径与相对会话目录的形式。
- **Code Mode 下的 MCP 工具**。OpenCode v2 默认把 MCP 服务器的工具收进 `execute` 的目录，
  不作为独立工具进入请求；直接暴露时的名字是 `<server>_<tool>`（例如
  `context7_resolve_library_id`），不是 `mcp__server.tool`。所以要用 `match.tools` 匹配
  这类工具，需要给该服务器设 `codemode: false`（或拒绝 `execute`），否则只能匹配 `execute`。
- 预览没有会话，`make preview sections` 只看命令行给的 `--tool` / `--path` /
  `--model` / `--agent`；没给的字段视为空，因此声明了 `match` 的段在预览里默认不渲染。

无论清单怎么排，组装器都按 `immutable → stable → dynamic` 输出。前缀每个段单独成一个
`SystemPart`，`immutable` 段带 `cache: { type: "persistent" }`、`stable` 段带
`ephemeral`，把档位真正下推给 provider；`metadata.promptSlots` 记录 id / 档位 / 内容
hash，供段级 diff 与诊断使用。

这套结构借鉴了 Claude Code 的组织法——具名段、稳定 id、按 flag 选变体、显式区分
可缓存前缀与动态尾部、可审计的预览——但文本是本项目自有措辞，并未复制其提示词。

## 缓存档位

缓存语义从"约定"升级为"机制"。三档决定段能看到什么上下文、渲染结果是否记忆化：

| 档位        | 渲染上下文                                     | 记忆化                                                                       | 落点 / cache hint            |
| ----------- | ---------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------- |
| `immutable` | **冻结**：所有会话/主机/时间字段替换为固定常量 | 按「文件内容 SHA-256 + flags + 版本」缓存，跨会话复用并持久化                | 系统前缀，`persistent`       |
| `stable`    | 稳定快照（`runtime.stable`）                   | 按影响签名缓存（含 cwd、model、session、flags、时区、locale、文件内容 hash） | 系统前缀，`ephemeral`        |
| `volatile`  | 完整每请求快照（`runtime.*`）                  | **不缓存**，每轮重渲染                                                       | 消息末尾（dynamic），无 hint |

关键点：

- **冻结上下文**：`immutable` 段渲染时 `buildContext({ frozen: true })` 会把 `now.*`、
  `env.*`、`model.*`、`session.*`、`opencode.*`、`runtime.*` 全部固定成常量，从构造上
  保证文本跨会话逐字节一致。若某个 `immutable` 段里写了 `{{env.cwd}}` 这类变量，组装器
  会告警提示改用 `stable`——变量不会破坏缓存（值被冻结了），但说明该段分类错了。
- **影响签名**：`stable` 段的缓存键由 `influenceSignature()` 计算，任一影响值变化（改文件、
  翻 flag、换模型、开新会话）都会自动重算，无需显式清缓存。`volatile` 段从不进这个缓存。
  文件部分用内容 SHA-256（`(mtime, size)` 快路径），所以 `touch` 或编辑器原子保存不会
  让持久缓存失配。记忆化表最多保留 256 条（超出淘汰最旧），`compaction` 时整表清空，
  避免长会话无限增长。
- **段级持久化**：只有 `immutable` 段的文本会写进插件存储（`ctx.storage`，键前缀
  `section/`，上限 256 条），启动时一次性 hydrate。签名的用途不变：旧条目随文件内容、
  flags 或插件版本变化自然失配，不会被读到。`stable` 文本按会话生成，写盘会把一个会话的
  环境泄露给另一个，所以只留在内存；`compaction` 清空内存时持久条目保留。
- **校验**：`validateOptions()` 在每次 `context` 请求和 `make preview list` 里检查配置——
  重复的 id、非法 mode/scope/cache、dynamic 段声明非 volatile、`volatile` 缺 `reason`、
  `immutable` 段带 `variants`，以及 `when`/`flags`/`slots`/`disabled` 等字段的类型错误，
  只上报，不抛异常。tier/scope 不一致的段按 `invalid-tier` 跳过（`strict` 下直接拒绝请求）；
  其余字段走各自的容错规则：`when` 读不通当作不满足（跳过该段），`priority` 非数值退回 `0`，
  坏掉的 `variants` 条目被忽略，`immutable` + `variants` 仍会渲染但不会跨会话错配
  （签名含文件路径与内容 hash）。顶层默认值同样只上报、不生效：`cache` 读不通按 `stable`，
  `budget` 读不通当作不限，`locale`/`timezone` 读不通退回 `en-US` 与宿主时区。
- 段内不要渲染秒级墙钟值：系统指令开头每变一次，后面的提示缓存整段失效。`now.*`
  保留给 `dynamic` / `volatile` 段和确实需要的槽位。

`mode` 决定前缀段的落点：`replace`（默认）用组装结果替换原生系统指令、但保留
`keepInstructionKeys` 指定的原生指令源；`append` 只把组装结果追加到原生系统指令之后
（每个段仍是独立的带 hint 的 SystemPart）。`replace` 下即使一个段都没渲染成功（清单为空、
门控全关、文件全缺），宿主的 system part 也会被移除，只剩下原生指令源——这是显式配置，
不是回退到原生提示词。dynamic 段无论哪种 mode 都追加到消息末尾。

段只在 `context` 主请求里组装一次，`compaction`/`generate`/`title` 不会重复注入。
清单为空时没有任何主提示词文本被注入——`make preview ARGS="list"` 会明确提示这一点。

## 预算裁剪

`budget` 给系统前缀设一个**估算 token 上限**。超出时按 `sections[].priority` 决定谁离开：

```jsonc
{
  "budget": 8000, // 前缀总预算，估算 token；0 或不写等于不限
  "sections": [
    { "id": "role", "file": "role.hbs", "cache": "immutable" },
    { "id": "environment", "file": "environment.hbs", "priority": 5 },
    { "id": "git", "file": "git.hbs", "match": { "paths": [".git/*"] }, "priority": 2 },
    { "id": "research", "file": "research.hbs", "when": ["research"], "priority": 1 },
  ],
}
```

- **只算前缀**：`scope: "dynamic"` 的段落在消息末尾，不参与预算，也永远不会被丢弃。
- **`immutable` 段豁免**：它的文本跨会话共享，是持久缓存的锚点，丢掉省得最少、伤得最重。
  即使它单独就超过预算也不丢，此时 `budget.used` 会如实大于 `budget.limit`。
- **丢弃顺序**：`priority` 升序，同优先级按清单位置从后往前。每一轮都是同一个确定性选择，
  所以前缀在轮间稳定，不会来回抖动把缓存打碎。
- **整段丢弃**：不做字符级截断，避免切在句子中间、以及每次渲染长度不同导致的前缀漂移。
- 被丢弃的段记进 `skipped`，原因是 `budget`（`isFault()` 视为主动配置而非故障），
  `strict: true` 也不会因此拒绝请求；`/slots` 和 `make preview ARGS="sections"` 都会列出。
- `budget.used` 是裁剪后的实际前缀额度，用来判断还有多少余量。

`budget` 只约束本插件组装的前缀，不含原生指令源、工具描述与消息历史。

## 缓存破坏检测

`runtime.usage` 已经采到 `cache.read`，插件据此做跨轮检测（借鉴 Claude Code 的
`promptCacheBreakDetection.ts`，但只保留插件能观测到的部分）：

- 每次 `context` 请求记录一份前缀快照（`systemText` / 工具定义 / model / 各段 hash /
  `cache.read` / `cache.write`）。
- 每帧携带的是**上一步**的 usage，所以帧 `i` 的 usage 描述的是前缀 `P(i-1)`。因此
  `U(i-2)`→`U(i-1)` 的下降归因到前缀对 `P(i-2)`→`P(i-1)`，也就是帧 `i-2` 与 `i-1`，
  而不是帧 `i-1` 与 `i`——否则会指认"下一次改动"。
- 下降超过 **5% 且绝对值 ≥ 2000 tokens** 时，用这一对前缀变化归因：系统提示变了、
  工具定义变了（description 或入参 schema）、模型切了、具体哪个段的 hash 变了（新增/删除的段也会列出）；若前缀没变
  则标注"可能是服务端或 TTL 过期"。诊断经 `[prompt-slots]` 打到 stderr。
- `compaction` 会合法地缩短缓存前缀。`notifyCompaction()` 不再静默删基线：它记住压缩前
  的 `cache.read`，跳过一次压缩调用自身的帧，然后在下一个稳定步报告"保住了多少"
  （`lastCompaction()`，TUI 也会显示）。真正的保留率下降因此仍然可见。
- 按 `sessionID` 隔离，最多跟踪 10 个会话；`OPENCODE_PROMPT_CACHE_DIAGNOSTICS=0`
  或 `cacheDiagnostics: false` 可关闭。

数据滞后一步（`runtime.usage` 来自上一条完成的响应），所以这是启发式归因，关联"造成这次
下降的前缀改动"而非声明严格因果。插件看不到 provider 服务端的 `cache_control` 分块，诊断
只读、不改请求。

## 槽位表

### 请求级

主提示词（`system` / `system.append` / `tail`）已不再是槽位，见上一节。剩余槽位：

| 槽位                | 落到哪里                     | 触发钩子                     |
| ------------------- | ---------------------------- | ---------------------------- |
| `prompt`            | 追加到用户输入末尾（准入时） | `session.hook("prompt")`     |
| `compaction.system` | 压缩请求的系统指令           | `session.hook("compaction")` |
| `compaction.tail`   | 被总结的对话末尾             | `session.hook("compaction")` |
| `generate.system`   | 临时生成请求的系统指令       | `session.hook("generate")`   |
| `generate.tail`     | 临时生成请求的末尾           | `session.hook("generate")`   |
| `title.system`      | 标题生成请求的系统指令       | `session.hook("title")`      |
| `title.tail`        | 标题生成请求的末尾           | `session.hook("title")`      |

`.tail` 槽位与 dynamic 段都落成系统消息，OpenCode 会按 provider 降级处理：Claude 5 /
Opus 4.8+ 走原生 mid-conversation system message，其余路线包装成 user turn 里的
`<system-update>` 块。模型可能把它当外部数据而忽略，所以适合放提醒和环境事实，
不适合放强指令。

### 会话条目 `entry.<key>`

`entry.<key>` 不进入任何一次请求的 parts，而是通过
`session.instructions.entry.put()` 发布成会话级 `<context key>` 指令条目：

| 槽位              | 效果                                      |
| ----------------- | ----------------------------------------- |
| `entry.review`    | 发布 `<context review>…</context>`        |
| `entry.git.state` | key 可以带点，发布 `<context git.state>…` |

- key 只能由字母、数字、`.`、`_`、`-` 组成，且以字母或数字开头，因为它要成为标签名。
- 每次 `context` 请求重新渲染；与上次发布的文本相同则跳过写入，文件删掉则 `remove`。
  插件卸载时尽力清掉自己发布过的条目。
- 条目位于消息历史之外，不占系统前缀的缓存位置，适合放"整段会话都成立的少量事实"；
  需要每轮更新的事实仍应走 `dynamic` 段。

### 注册表级

| 槽位                                    | 效果                          | 机制                                               |
| --------------------------------------- | ----------------------------- | -------------------------------------------------- |
| `tool.<name>.description`               | 替换工具的 description        | `context` 钩子里改 `event.tools[name].description` |
| `tool.<name>.description.append`        | 追加到原 description 之后     | 同上，`\n\n` 连接                                  |
| `tool.<name>.description.prepend`       | 插到原 description 之前       | 同上，`\n\n` 连接                                  |
| `tool.<name>.parameter.<param>`         | 替换某个入参的 description    | `event.tools[name].input.properties[param]`        |
| `tool.<name>.parameter.<param>.append`  | 追加到该入参的 description    | 同上                                               |
| `tool.<name>.parameter.<param>.prepend` | 插到该入参的 description 之前 | 同上                                               |
| `tool.<name>.result`                    | 在工具成功结果后追加一段文本  | `tool.hook("execute.after")`                       |
| `agent.<id>.description`                | 替换 agent 的 description     | `agent.transform`                                  |
| `skill.<id>.content`                    | 替换 skill 的正文             | `skill.transform`                                  |

`tool.<name>.description` 不能走 `tool.transform`：transform 改的是工具注册表，
而模型请求带的是请求级快照，实测不会跟着变。只有 `event.tools` 是请求载荷。

`append` / `prepend` 只作用于工具 description 与入参 description：宿主值本来就是空时直接
使用渲染结果；`parameter` 目标必须是该工具声明过的入参，否则跳过（陈旧文件不能凭空造出
一个参数）。`<name>` 保留点号，但 v2 的有效工具名不会带点：MCP 工具是
`<server>_<tool>`，例如 `tool.context7_resolve_library_id.description`。

MCP 工具默认走 Code Mode，不进入 `event.tools`，因此挂在这些名字上的 description /
parameter 槽位不会生效。要让它们生效，给对应服务器设 `codemode: false`；Code Mode 下的
MCP 目录是 `execute` 工具 description 的一部分，只能通过 `tool.execute.description` 改。

`agent.*` 和 `skill.*` 走注册表 transform。transform 是同步的，所以内容在回调外
渲染好，文件变化时再 `reload()` 对应的域（每 2 秒检查一次）。`disabled` 与
`slots` 覆盖对它们同样生效，否则配置里关掉的槽位仍会改写 agent/skill 定义。
刷新条件是该槽位的文件内容、`flags`、`locale`、时区和插件版本中任意一项变化——
模板里 `{{#if features.x}}` 的结果不会因为没动文件就停在旧值上。

## 变量

Handlebars 和 Jinja2 拿到同一份 context：

```
now.{iso,unix,date,time,weekday,human}
env.{cwd,workspaceRoot,isGitRepo,platform,os,arch,shell,hostname,user,tempDir,timezone,locale,w3mPath,npxPath}
model.{id,name,provider,variant}
session.{id,agent}
opencode.{version,docsUrl,configFiles,home}
features.*           flags 门控表（见「具名段」）
native.sources[]     原生指令源，每项 {key, text}
project.directory / project.id
slot / file          当前段 id 或槽位名、文件路径
runtime.*            OpenCode SDK 的只读投影（见下）
```

`now.unix` 是**毫秒**时间戳（`Date.getTime()`），`now.iso` 是 UTC ISO 8601；`now.date`、
`now.time`、`now.weekday` 按 `env.timezone` / `env.locale` 格式化，`now.human` 是
`日期 时间 (时区)` 的单行摘要。`immutable` 段拿到的是冻结的 1970 纪元值。

Handlebars 额外有 `eq`、`neq`、`includes`、`json`、`lower` 五个 helper，以及 partial：
`includes` 判断数组里是否有某个值（`{{#if (includes runtime.tools "websearch")}}`），
用来按 setup 期注册的工具表分段渲染。
`prompt-inject/partials/*.hbs` 按文件名注册，同名文件由更具体的配置根覆盖，已删除的
partial 会在下次渲染前注销。Jinja2 / Liquid / EJS 用同一个 `partials/` 目录做
include 搜索路径（`{% include "名字.hbs" %}`），并且可以带子目录；任一 partial 的内容
变化都会让引用它的段与注册表槽位失效重渲染。没有 tone / `{{> tone}}` 那套。

`env.cwd` 和 `env.workspaceRoot` 取自原生 `core/environment` 指令源，所以是会话目录；
请求里没有该来源时（比如 `prompt` 钩子）退回插件实例目录，并自行探测 `.git`。

`immutable` 段拿到的是冻结上下文（所有会话/主机/时间字段为固定常量），因此不应写变量
插值；`stable` 段拿到稳定快照，可以读 `env.*` / `model.*` / `session.*` 等会话内不变的值，
但不要渲染秒级墙钟值——系统指令开头每变一次，后面的提示缓存整段失效。`now.*` 保留给
`dynamic` / `volatile` 段和确实需要的槽位。三档的上下文差异见「缓存档位」。

### SDK 变量 `runtime.*`

插件把 `Plugin.Context` 的只读部分投影成 `runtime.*`，供模板直接读取。新增变量只需在
`src/providers.ts` 的 `PROVIDERS` 表加一项，不用改 `RenderContext` 类型或模板签名。

| 路径                                                                                                   | 含义                                                                                    | 采集时机                  |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | ------------------------- |
| `runtime.app.{name,version,channel}`                                                                   | 宿主应用信息                                                                            | setup 一次                |
| `runtime.location.{directory,workspaceID,project.{id,directory,canonical}}`                            | 插件实例位置                                                                            | setup 一次                |
| `runtime.models[]`                                                                                     | 模型的 id/name/status/limit.context 等                                                  | setup 一次                |
| `runtime.agents[]`                                                                                     | agent 的 id/name/description/mode/hidden/permissions（action/resource/effect）          | setup 一次                |
| `runtime.skills[]` `runtime.commands[]`                                                                | 注册表标识与描述投影                                                                    | setup 一次                |
| `runtime.providers[]` `runtime.references[]` `runtime.mcp[]` `runtime.plugins[]` `runtime.websearch[]` | 各域标识投影                                                                            | setup 一次                |
| `runtime.tools[]`                                                                                      | 已注册工具名（setup 快照，按注册表）                                                    | setup 一次                |
| `runtime.toolCatalog[]`                                                                                | 工具注册表元数据：id/name/namespace/permission/codemode/pinned，不含 description        | setup 一次                |
| `runtime.vcs.{provider,branch}`                                                                        | 版本控制信息                                                                            | setup 一次                |
| `runtime.usage.{input,output,reasoning,prompt,generated,cache.{read,write},cacheHitRatio}`             | 上一步 token 用量；`prompt = input + cache.read`，`cacheHitRatio = cache.read / prompt` | 每请求                    |
| `runtime.window.{limit,used,remaining,ratio}`                                                          | 上下文窗口占用；`used` 取 `prompt`，与模型 `limit.context` 比较                         | 每请求                    |
| `runtime.messages.{total,byRole,toolCount,toolRatio,chars}`                                            | 出站消息的结构统计，非 token 数                                                         | 每请求                    |
| `runtime.request.tools.{names,byName}`                                                                 | 本次请求实际可调用的工具：名称数组，以及 `description` / 入参 JSON Schema               | 每请求，dynamic / tail 类 |
| `runtime.toolCall.{name,codemode,description}`                                                         | 本次工具调用（仅 `tool.*.result`）：实际工具名、是否来自 Code Mode 脚本、工具描述       | 每请求                    |

要点：

- **缓存分级**。`immutable` / `stable` 段、`*.system` 以及 `agent.*`、`skill.*`、
  `tool.*.description` 这类注册表槽位只看到 setup 时采集的稳定值（immutable 更是冻结
  常量），绝不注入 `runtime.usage` 等易变值——它们位于缓存前缀开头，任何变化都会毁掉
  整段前缀缓存。只有 `dynamic` / `volatile` 段 / `*.tail` / `prompt` / `tool.*.result`
  这些追加在请求末尾或用户/工具通道的位置才拿到完整快照。
  `templates/sections/runtime.hbs` 是示例；`runtime.usage.cache.read` 还被缓存破坏
  检测复用（见「缓存破坏检测」）。
- **动态值滞后一步**。`runtime.usage` 来自 `session.step.ended` / `session.usage.updated`
  事件流，反映的是上一次响应结束时的用量，不是本次即将发送的 token 数；
  `runtime.window` 是据此推算的估计值。compaction 后会被重置，可选字段可能缺失。
  Handlebars 把 `undefined` 渲染成空字符串，用 `{{#if ...}}` 包起来。
- **请求级工具集**。`runtime.request.tools` 取自本次请求的 `event.tools`，不是 setup 快照：
  已按 agent、权限和 MCP 可用性过滤，只有 `dynamic` 段和 tail 类槽位看得到。`prompt` 和
  `tool.*.result` 钩子拿不到请求载荷，那里变量缺失。同一段里按工具分支：

  ```hbs
  {{#if runtime.request.tools.byName.websearch}}
    外部事实先用 websearch 核对，不要凭记忆断言。
  {{/if}}
  ```

  缓存前缀里的段不要读这个变量（stable 段本来就拿不到），要用它做去留判断就走配置谓词
  `match.tools`（见「请求谓词」）。

- **工具条件块与缓存**。想让某段提示只在"这个会话有某个工具"时出现，优先读 setup 期注册表
  `runtime.tools`：

  ```hbs
  {{#if (includes runtime.tools "websearch")}}
    - 外部事实先用 `websearch` 检索，再展开结论。
  {{else}}
    - 没有 `websearch`：用 shell 打 DuckDuckGo / Brave / Bing 的纯 HTML 端点。
  {{/if}}
  ```

  `runtime.tools` 是插件进程启动时采一次的快照，同一进程内每轮都一样，所以渲染文本恒定，
  stable 段的记忆化和上游前缀缓存都不会被打断——`templates/sections/research.hbs` 与
  `builtin-tools.hbs` 就是这么写的。反过来，`match.tools` 是按请求判断：段会在两次请求之间
  整段出现或消失，缓存从该段起失效。因此这类段应放在 stable 清单末尾，让失效范围只到结尾；
  需要"有则换一种说法"而不是"有无一整段"时，用上面的 `{{#if}}` + `runtime.tools`。
  注意 `immutable` 段拿到的 `runtime` 是空的，条件块在那里永远走 `{{else}}`，所以条件块
  只能出现在 `stable`/`dynamic` 段里。

- **三个工具视角**。`runtime.tools` 是注册表有效名数组，适合遍历；`runtime.toolCatalog` 额外
  带 namespace / permission / codemode / pinned，且不含 description（`execute` 的 description
  是整份 MCP 目录，放进前缀会过大）；`runtime.request.tools` 是本次请求真正能调用的集合，
  含 description 与入参 schema。前两个是 setup 快照，可能早于 MCP 连接完成。
- **`tool.*.result` 的调用上下文**。该槽位能看到 `runtime.toolCall = { name, codemode, description }`：
  `name` 是实际工具名（Code Mode 子工具用自己的名字），`codemode` 标明调用来自脚本。
  同一个结果模板经 `slots` 绑定到多个工具时，用它区分。

- **安全边界**。凭据、provider 的 `settings/headers/body`、skill 与 reference 的正文、
  PTY 输出、函数、句柄一律不进 `runtime.*`：这些内容会进入模型请求，也可能被记录或分享。
  每个提供者只返回白名单投影，采集失败时该变量缺失，不会阻塞模型请求。
- **预览**。`make preview` 没有会话也没有 `ctx`，`runtime` 是空对象，所以模板里引用
  `runtime.*` 要用 `{{#if}}` 兜底，否则预览与实机会不一致。
- **指标口径来自真实导出会话**。`opencode session export <id>` 导出的 150 条消息、
  134 个 assistant 步被精简脱敏后存为 `test/fixtures/session-export.json`（只保留消息类型、
  每步 `tokens`、工具名与状态，正文全部替换为占位符）。`test/replay.test.ts` 逐条回放这段
  长对话，验证消息结构随轮次增长、窗口占用上升、缓存命中率始终落在 `[0,1]`。这份数据
  纠正了两个直觉错误：`cache.read` 是从缓存读取的 token，与 `input` 并列而非子集，所以
  `cache.read / input` 在 134 步里有 117 步大于 1（最大 657），必须用 `read / (read + input)`；
  窗口占用看的是输入侧 `input + cache.read`，不含输出，长对话里它从约 6.9k 涨到约 12.3 万。

## 脚本段 / 脚本槽位

```ts
// prompt-inject/sections/checks.ts
export default async function (context) {
  if (context.env.isGitRepo !== true) return undefined
  return `当前分支的验证命令是 bun test。`
}
```

- 默认导出函数，可以 async。
- 返回 `string`、`string[]`（按空行拼接）、`{ text }`、`null` 或 `undefined`（不注入）。
- 返回空字符串或纯空白等同于不注入。
- 脚本是普通模块，可以 `import` 任何东西（`node:fs`、`@opencode/ai/effect` 等）。

**脚本只在加载时 import 一次**，改了脚本要重启服务才生效。
文本模板按 mtime 热更新，不需要重启。

脚本拿不到插件上下文（`ctx`），只有渲染 context。需要会话语义请用 `native.sources`。

## 配置

`prompt.config.json`，从全局到项目逐层合并，环境变量覆盖文件，插件 `options` 覆盖一切：

| 键                    | 默认           | 含义                                                   |
| --------------------- | -------------- | ------------------------------------------------------ |
| `mode`                | `"replace"`    | 前缀段：替换原生系统指令 / 只追加                      |
| `timezone`            | 系统时区       | 渲染时钟用                                             |
| `locale`              | `"en-US"`      | 星期和时钟格式                                         |
| `flags`               | `{}`           | 命名门控表，模板读 `features.<名字>`，段用 `when` 引用 |
| `sections`            | `[]`           | 主提示词段清单（唯一来源）                             |
| `cache`               | `"stable"`     | 段未声明 `cache` 时的默认缓存档位                      |
| `cacheDiagnostics`    | `true`         | 是否启用缓存破坏检测                                   |
| `strict`              | `false`        | 段故障（缺文件/渲染失败/档位非法）时拒绝请求而非跳过   |
| `keepInstructionKeys` | 除丢弃项外全部 | `replace` 时只保留这些原生指令源                       |
| `dropInstructionKeys` | `[]`           | 额外丢弃的原生指令源                                   |
| `disabled`            | `[]`           | 跳过的槽位名与段 id，支持 `tool.*` 前缀                |
| `slots`               | `{}`           | 显式指定槽位的文件路径，相对会话目录                   |
| `budget`              | 不限           | 系统前缀的估算 token 上限，超出按 `priority` 整段丢弃  |

`flags` 与 `sections` 逐层按键/按 id 合并：`flags` 同名键覆盖，`sections` 同 id 覆盖
单段、不同 id 追加，不会被上一层整块替换掉。`sections[].match` 会随 `validateOptions()`
一起校验：`tools`/`paths` 必须是非空字符串数组，`model`/`agent` 必须是非空字符串。

环境变量前缀 `OPENCODE_PROMPT_`：`MODE`、`TIMEZONE`、`LOCALE`、`FLAGS`、`CACHE`、
`CACHE_DIAGNOSTICS`、`STRICT`、`BUDGET`、`CONFIG`。`OPENCODE_PROMPT_FLAGS` 用逗号分隔开关，例如
`research,verbose,!tone-zh`；`OPENCODE_PROMPT_CACHE` 设默认档位；
`OPENCODE_PROMPT_CACHE_DIAGNOSTICS=0` 关闭检测；`OPENCODE_PROMPT_STRICT=1` 打开严格模式；
`OPENCODE_PROMPT_BUDGET=8000` 设前缀预算（非正数忽略）。

段的去留默认是"尽力而为"：缺文件或渲染失败只打一条 stderr 并以 `skipped` 记下原因，
其余段继续组装。`strict: true` 时这些故障会抛 `StrictSectionError`，让模型请求直接失败，
而不是悄悄少一段——自用排查配置时更可靠。`disabled`/`when`/`match` 这类"配置主动关掉"
的段在严格模式下也不会报错。

`OPENCODE_PROMPT_CONFIG` 指向一个额外配置文件，优先级最高。
`PROMPT_SLOTS_DATA_DIR` 覆盖全局运行时目录（测试和非常规安装用），
`PROMPT_SLOTS_PLUGIN_DIR` 覆盖安装目标（`make install-plugin` 用）。

## 预览

```sh
make preview                                  # 列出全部槽位、flag 与段（含缓存档位）
make preview ARGS="sections"                   # 渲染三段文本 + 段级 token 审计表
make preview ARGS="doctor"                     # 只查配置与文件，不渲染；有问题退出 1
make preview ARGS="render prompt"              # 渲染一个槽位
bun run preview render prompt --cwd ~/src/app
bun run preview sections --model anthropic/claude-sonnet-4-5
bun run preview sections --tool bash --path .git/HEAD   # 满足 sections[].match 的谓词
```

`list` 打印每个 flag 的开关、每个段的 `scope`/`cache`/门控状态、`match` 谓词、`variants`、
`priority` 与配置校验问题；`slots` 覆盖绑定的槽位同样计入槽位列表，不会因为根目录里
没有对应文件而落到"无文件的槽位"。`sections` 用与插件相同的组装逻辑渲染 `immutable` / `stable` / `dynamic`
三段文本，并输出**段级审计表**：每段字符数、估算 token（约 4 字符/token）、占比、内容
hash、是否命中记忆化，末尾再列出 `skipped`——每段没进来的原因（`disabled`、`when`、
`match`、`budget`、`invalid-tier`、`file-missing`、`render-error`、`empty`），配置了预算时
再加一行实际占用。用来审计"到底有哪些段会进会话、哪段最贵、某段为什么没出现"。预览没有会话，所以 `native.sources` 为空、
`runtime.*` 为空对象，模板里引用它们要用 `{{#if}}` 兜底；`immutable` 段在预览里同样用
冻结上下文渲染。`--path` 会同时生成绝对与相对会话目录的两种形式，和实机提取的路径形状
一致。

`doctor` 只做离线静态检查，不渲染任何模板：缺段文件、`slots` 覆盖指向不存在的文件、
`slots` 的键不是合法槽位名、`disabled` 指向未知段 id 或无法命中任何合法槽位的名字、
`variants` 配置非法、`mode: replace` 却没有段提供 `environment`（警告）都会列出。
覆盖可以用合法槽位名绑定任何根都没有提供的槽位（例如 `entry.review`、`tool.read.description`），
这种绑定算已知。`disabled` 同理按文法判断：`tool.*`、`entry.*` 以及尚未出现的槽位名都算合法，
只有文法解析不了的名字（如 `ghost`）才报错。
问题（`!`）退出 1，警告（`~`）不影响退出码。

## TUI

包同时导出 `./tui`（`src/tui.tsx`），由 OpenCode 的 TUI 进程加载，和 server 共用
`./rpc` 里的 RPC 定义：

- **`/slots`**：也注册为命令面板里的 "Show prompt slots"，弹窗列出上一请求的每一段
  档位、token 与是否命中、`skipped` 段及其原因、缓存命中率、成本估算与四项拆分、预算
  占用（`used / limit`）、破坏归因、compaction 后的缓存保留率、已发布的 entry 数量。
- 数据来自 server 的 `status` RPC（`context.client.rpc(PromptSlotsRpc).status(...)`），
  打开弹窗时按需拉取一次；会话还没组装过请求时弹窗显示 `no request assembled yet`。

TUI 部分是纯只读的：不修改请求，也不写入会话。前提是 server 部分已经注册了
`status` RPC；插件被禁用或服务重启期间调用会失败，此时 `/slots` 给出错误 toast。

## 质量门槛

`make check` 依次执行，任何一步失败都算失败：

| 目标             | 内容                                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `make fmt-check` | Prettier 检查代码、测试、文档、JSON                                                                                     |
| `make lint`      | 类型感知的 ESLint（`recommendedTypeChecked`）                                                                           |
| `make typecheck` | `bun check`，等价 `tsc --noEmit`，strict                                                                                |
| `make test`      | `bun test`，252 个用例：文法、发现、配置、门控、渲染、模板、段、请求谓词、缓存档位、持久化、状态快照、缓存破坏检测、CLI |

`templates/**/*.hbs` 不交给 Prettier：它的 Handlebars 解析器会把中文散文折行、
并且不支持 partial。模板的正确性由 `test/templates.test.ts` 保证——把
`templates/sections/` 下每个段都真正渲染一遍、把整份 shipped 配置组装一遍，
校验配置档位合法，出现未知变量、残留 `{{` 或门控失效就失败。

## 已知边界

- 命令（command）没有 `update` 接口，只有 `add`，改不了已有命令的 prompt，所以不提供槽位。
- `model.request` 和 `http.request` 只能改 header，不是文本，不提供槽位。
- `retry`、`experimental.idle`、`experimental.ws.*` 是控制流，不提供槽位。
- `generate` / `title` / `compaction` 三组槽位共用同一段代码，只是槽位前缀不同；
  它们不像 `context` 那样每次工具续跑都触发。
- `tool.<name>.result` 只对 `status: "completed"` 生效，失败结果不动。
- 删除槽位文件后，注册表槽位需要等下一次 2 秒检查才回退到原始值。
- `mode: replace` 会丢弃其他插件注入的 `event.system` part，`append` 模式不会。
- `sections` 为空（或全部段都没渲染成功）时，`replace` 会让系统指令只剩原生指令源，
  不再保留宿主自己的 system part；`append` 则原样保留。这是显式配置，不是回退到旧模板。
- 缓存破坏检测是插件侧启发式：`runtime.usage` 滞后一步，看不到 provider 服务端的
  `cache_control` 分块，因此"服务端/TTL 过期"只能作为兜底归因，不代表精确定位。
- `immutable` 段用冻结上下文渲染，若把含会话变量的段误标成 `immutable`，内容不会破坏
  缓存（值被冻结）但会丢失该变量，组装器会告警；这类段应标 `stable`。
- 脚本段 / 脚本槽位只在加载时 import 一次，不受文本模板的 mtime 热更新影响；改了要重启。
- `sections[].match` 的 `paths` 是启发式：只认最近 40 条消息、最多 200 条路径、嵌套深度 3，
  并且依赖工具用 `filePath` / `path` / `files` 这类常见键名传参；自定义键名的工具不会贡献路径。
  用 `*` 通配，没有完整的 glob 语义（`**` 与 `*` 等价，`?`、`{a,b}` 不特殊）。
- `entry.<key>` 依赖 SDK 的 `session.instructions.entry` 通道，只对支持它的 OpenCode 版本生效；
  发布发生在 `context` 请求里，所以会话中第一次请求发出后条目才可见。
- 段级持久化只覆盖 `immutable` 段。存储写入是异步队列、失败只记日志（`[prompt-slots]
section store write`），不会阻塞模型请求；清空插件存储即等于清掉这些缓存。
- `strict` 只拦截段级故障（缺文件、渲染失败、档位非法）；配置本身写错仍由 `validateOptions()`
  上报并跳过该段，不会因为严格模式变成请求失败。
- `doctor` 是静态检查：它不渲染模板，因此模板里的运行时错误（未知变量、脚本抛错）只能靠
  `sections` 预览或严格模式暴露。
- TUI 的 `/slots` 只读上一请求的快照，不会主动触发组装，也没有常驻显示；需要时手动打开。
- 成本是估算：只覆盖上一已完成步骤的 usage，按模型的**标准档**单价计算（分档计价的模型取
  无 `tier` 的那档）。provider 未公布价格时不出成本。reasoning token 按 output 单价计入——
  这是主流 provider 的计费方式，不是从 SDK 读到的约定，因此与账单可能有偏差。
- `budget` 只约束本插件组装的前缀段，不含原生指令源、工具描述、消息历史与 entry 条目；
  估算 token 用 4 字符/token，不是分词器的真实计数。`immutable` 段不计入丢弃候选，
  所以前缀可能仍然超出上限，此时 `budget.used` 会如实大于 `budget.limit`。
- 会话位置（`ctx.session.get`）每请求刷新，带 5 秒 TTL 与最多 20 个会话的缓存；
  会话刚移动后的第一次请求可能仍用旧目录，下一次请求会纠正。

## 破坏性变更 / 迁移

本版本把缓存语义从约定升级为机制，并保留「具名段」为主提示词的唯一模式：

- 主提示词由 `sections` 清单组装；旧的单体模板 `system.hbs` / `tail.hbs` 与
  `system` / `system.append` / `tail` 三个槽位已不存在。
- 旧 `tone` / `research` 选项、`{{> tone}}`、`OPENCODE_PROMPT_TONE` /
  `OPENCODE_PROMPT_RESEARCH` 已移除；`tone-zh` / `research` 改为 `flags` 门控键。
- 新增 `cache` 档位（`immutable` / `stable` / `volatile`）与顶层 `cache` 默认值：
  - `scope: stable` 的段默认按 `stable` 记忆化，`scope: dynamic` 隐含 `volatile`。
  - **`scope: dynamic` 且显式声明 `cache: immutable/stable` 会被 `validateOptions()`
    拒绝**，请删掉该 `cache` 或改为 `volatile`。
  - **`cache: volatile` 的前缀段现在必须填 `reason`**，否则该段被跳过并告警。
- 前缀不再拼成一个大 `SystemPart`，而是每段一个带 `cache` hint 与
  `metadata.promptSlots` 的 part；依赖"单个 system part"的外部集成需要调整。
- 新增 `assembleSections({ ... })` 对象参数签名（旧的位置参数调用方式已失效）；
  段渲染结果按影响签名记忆化，配置/文件变化会自动失效。
- 新增段级审计（`Assembled.audits` / `segments`）与缓存破坏检测，可用
  `cacheDiagnostics: false` 或 `OPENCODE_PROMPT_CACHE_DIAGNOSTICS=0` 关闭检测。
- `eslint.config.js` 现在忽略 `.tmp/`，避免类型感知的 ESLint 把临时 vendoring 目录
  一并扫描导致 OOM。
- SDK 依赖升到 `@opencode/plugin` 2.4.3（peer 与 dev 同步），`dist/` 由四个入口组成，
  `package.json` 的 `exports` 新增 `./rpc` 与 `./tui`；安装脚本会校验四个产物都存在。
- `sections[].match` 是新增能力：声明了谓词的段在缺少请求值的场景（预览、无 `match`
  参数的直接调用）里不会渲染；如果希望预览里也能看到它，用 `--tool` / `--path` 补齐。
- 新增 `entry.<key>` 槽位、`tool.*.description` 的 `append`/`prepend` 与
  `tool.*.parameter.*` 槽位；旧文件名继续按原语义解析，不需要迁移。

## 许可证

MIT，见 `LICENSE`。
