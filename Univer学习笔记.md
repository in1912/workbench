# Univer 学习笔记

> 调研对象：https://github.com/in1912/univer （2026-10-14 fork）· 上游 dream-num/univer
> 调研日期：2026-10-14 · 调研方式：GitHub API 拉取仓库树（9992 文件）+ 关键文档/示例源码逐篇阅读
> 本地资产：`D:\CC\univer-study\repo`（完整源码，克隆检出中/已检出）、`D:\CC\univer-study\api\`（调研期间缓存的关键文件）

---

## 1. 这个 fork 是什么

`in1912/univer` 是 **dream-num/univer 的原始副本 fork**，2026-10-14 刚创建：

- 只有一个 `dev` 分支，HEAD = `301e357e`（"fix(engine-formula): support changeset snapshot calculation (#7860)"），与上游 dev 分支**逐字节一致、零自有提交**；
- 所以**学习目标就是上游 Univer 本身**——fork 里没有任何自定义改动（至少到调研时刻为止）；
- 上游 README 的案例列表里有一个 "Univer Office for WorkBuddy"（开发预览版），WorkBuddy 正是九家 AI agent 之一——fork 的动机大概率与「给自己的 agent 生态配办公能力」有关，这一点没有直接证据，仅是合理推测。

## 2. Univer 是什么

一句话：**「面向 AI Agent 的 Office Harness」——把电子表格、文档、演示文稿做成可嵌入你自家产品的开源 SDK**。

官方定位（中文 README 原文要点）：

- 不是「一个表格文件查看器」，而是**用来构建你自己的生产力界面的框架**；
- 覆盖：**Sheets（表格）/ Docs（文档）/ Slides（演示）/ Bases（关系表）/ Boards（画板）/ PDF** 六种文档类型，共享一套存储与计算运行时；
- **同构**：同一套架构既能在浏览器里跑带 UI 的编辑器，也能在 Node.js 里无头（headless）跑工作簿/文档逻辑——两者是同等优先级的一等公民，不是附属功能；
- 主打卖点之一就是 **Headless AI 基建**：Agent 在 Node 里程序化创建/检查/修改办公内容、验证结果、甚至用独立 Worktree 草稿供人审阅合并。

## 3. 工程形态与技术栈

| 事实 | 值 |
|---|---|
| 版本 | 1.0.4（全仓库统一版本号，见 §8 版本对齐规则） |
| 仓库形态 | pnpm monorepo（pnpm@12.5.1 + Turbo 管 build/test + verso 管发版） |
| workspace | `common/*, examples, presets, presets/packages/*, packages/*, tests/*` |
| 规模 | 全树 9992 个文件；`packages/` 下 58 个包 + 17 个 preset 包 |
| 前端 | React 18/19（workspace overrides 统一钉在 19.3） |
| 开发环境 | Node ≥ 22.18、pnpm ≥ 11 |
| 语言 | 全 TypeScript |
| 许可证 | 核心 Apache-2.0 + 商业 Pro 层（见 §8） |

## 4. 架构分层

### 4.1 从依赖关系看分层

`@univerjs/core` 的依赖清单基本就是架构的「成分表」：

```
@univerjs/core 依赖：
  @wendellhu/redi   ← DI 容器（依赖注入），整个插件体系的骨架
  rxjs (peer)       ← 响应式/事件流
  ot-json1          ← OT 算法库（协同编辑的操作变换，JSON 文档）
  fast-diff         ← 文本 diff
  rbush + kdbush    ← 空间索引（Canvas 渲染的命中检测/视口裁剪）
  async-lock, lodash-es, @univerjs/protocol, @univerjs/themes
```

分层（自下而上）：

```
core（数据模型/命令/插件机制/DI/Facade）
  ├─ engine-render      Canvas 渲染引擎（多文档类型共用）
  ├─ engine-formula     独立公式引擎（仓库最大的包）
  ├─ sheets / docs / slides / drawing…   各文档类型的底层插件
  │    └─ *-ui          对应的 UI 插件（React 组件/菜单/画布交互）
  └─ ui / design        通用 UI 外壳 + 设计系统
presets/                把上面一摞打包成「一键接入」的预设（见 §7）
```

### 4.2 包体积排行（文件数，反映复杂度在哪）

| 包 | 文件数 | 说明 |
|---|---|---|
| engine-formula | **2588** | 公式引擎是全仓库最重的部分（函数库+解析+依赖图+重算） |
| sheets-ui | 605 | 表格 UI（工具栏、编辑器、选择、复制粘贴…） |
| core | 513 | 模型/命令/服务/Facade |
| sheets | 468 | 表格底层模型 |
| docs-ui | 449 | 文档 UI |
| ui | 432 | 通用 UI 外壳 |
| engine-render | 429 | Canvas 渲染引擎 |
| design | 306 | 设计系统/组件库 |

其余 50 个包：slides*、drawing*、rpc / rpc-node / network（前后端通信与协同通道）、thread-comment*（评论）、find-replace、watermark、telemetry、themes、**ui-adapter-vue3 / ui-adapter-web-component**（框架适配器，见 §10）、action-recorder 等。

### 4.3 插件拆分模式（仓库明文规定，`docs/ISOMORPHIC.md`）

每个功能 = **底层插件 + `-ui` 插件** 两半：

- 底层插件（如 `sheets`）：模型、命令、mutation、服务——**MUTATION 型命令永远不读 UI 状态**，这是硬规矩，保证同一份代码在 Node 和浏览器里都能跑；
- `-ui` 插件（如 `sheets-ui`）：React 组件、菜单、Canvas 交互；
- 只有服务端才用的 API（fs/path/child_process）单独放 server-only 插件。

这条规矩是「同构」成立的根：**逻辑与 UI 物理隔离**，不是靠运行时判断环境。

## 5. Facade API 契约

`docs/CONTRIBUTING-FACADE.md`（Facade 贡献指南）定义的高层 API，**参考模型是 Google Apps Script**：

- 三层对象：`FUniver`（全局）→ `FWorkbook`（工作簿）→ `FRange`（区域），文档侧还有 FDocument 等；全部挂在 `univerAPI` 一个入口上；
- **同步优先**：API 默认同步返回；确实要等的才提供异步版，命名加 `Async` 后缀（如 `addCommentAsync`）；
- **链式规则**（贡献者必须遵守的约定）：
  - 修改类操作返回 `this`（可链式）；
  - 创建类操作返回新实例；
  - 删除类操作返回 `true/false`；
- Facade 本身也是同构的——浏览器和 Node 用同一套。

## 6. API 稳定性政策（`docs/API_STABILITY.md`）

四级：**Stable**（文档化公开 API，破坏需走弃用流程）/ **Experimental**（文档标明，随版本可变）/ **Internal**（controllers、models、views 等实现细节，**不承诺兼容**——应用别依赖）/ **Deprecated**。

两条实用结论：

1. **只依赖文档化的 Stable API + Facade**，别直接 import 内部目录（controllers/models/views），否则升级必碎；
2. **版本对齐规则**：同一条发布线的所有 `@univerjs/*` 必须同版本混用，跨版本混搭会绕过兼容检查、在插件注册/Facade 组合/locale 上出运行时故障。
   （注：该文档正文还带着 pre-1.0 的措辞，而包版本已是 1.0.4——文档略滞后，规则仍有效。）

## 7. 两种接入方式

### 7.1 Preset Mode（推荐起步）

`createUniver()` + 预设数组，一个调用得到 `{ univer, univerAPI }`。摘自 `examples/src/sheets/mount.ts`（仓库自带示例，读的是完整源码）：

```ts
import { createUniver, UniverSheetsCorePreset } from '@univerjs/presets';

const presets = [
    UniverSheetsCorePreset({ container: host, ribbonType }),  // 核心 = 14 个包的合集
    UniverSheetsDrawingPreset(),      // 以下按需追加
    UniverSheetsFilterPreset(),
    UniverSheetsSortPreset(),
    // …
];
const { univer, univerAPI } = createUniver({
    locale, region,
    locales: { [locale]: localePack },   // 19 种语言，含 ZH_CN
    theme, darkMode, direction,
    presets,
});
univerAPI.createWorkbook(data);          // 建工作簿
// 出错路径：univer.dispose(); host.replaceChildren(); throw error;
```

- `UniverSheetsCorePreset` 一个就捆了 14 个 @univerjs 包（design/docs/docs-ui/engine-formula/engine-render/network/rpc/sheets/sheets-formula(+ui)/sheets-numfmt(+ui)/sheets-ui/ui）；
- **移动端适配**的做法很干净：一张 `Map<pluginName, PluginCtor>` 把桌面 UI 插件类换成 Mobile UI 插件类（`replacePresetPlugins`），preset 数组本身不变；
- **Node 无头预设**：`preset-sheets-node-core`、`preset-docs-node-core`——服务端跑工作簿逻辑走这条路。

### 7.2 Plugin Mode（要控包体/深度定制时）

手动 `new Univer()` + 逐个 `registerPlugin` + `mergeLocales(...)` 合并各包 locale + 逐条 import 各包 CSS 与 `xxx/facade` 副作用模块。README 的对照示例显示：仅核心表格栈就要手装 13 个包、6 份 CSS、6 个 facade 入口。**Preset 是这套体力活的封装**，别徒手开始。

## 8. 开源与 Pro 的边界（决定你能白嫖到什么）

官方表格（中文 README「开源与 Pro」节）：

| 类别 | 开源（Apache-2.0） | Pro（商业授权） |
|---|---|---|
| 基础 | 核心 SDK、插件系统、渲染引擎、公式引擎、Facade、主题、i18n、框架适配器 | Pro 预设、企业部署包 |
| Sheets | 编辑、公式、数字格式、筛选/排序、数据验证、条件格式、批注、表格、超链接、评论、绘图、查找替换 | **协同、编辑历史、导入导出、打印、图表、数据透视表、迷你图、形状、单元格内图形**、数据连接器 |
| Docs | 文档模型 + 编辑 UI、列表、超链接、评论、绘图集成 | **协同、导入导出、打印**、增强表格/列表、分栏、代码块等 |
| Slides | OSS 模型与 UI 包 | Pro 模型/UI、导入导出、图表、表格、形状编辑器 |
| 服务端 | Node 无头运行时、RPC/Web Worker、基础自动化 | **协同服务端、SSR、服务端计算**、changeset 回放 |

官方边界原则（值得信）：OSS 包可在 Apache-2.0 下**独立**使用，公开 API 不依赖 Pro；Pro-only 的能力会明确命名，OSS 文档不会暗示其免费。

**对自用最痛的一条：xlsx/docx 导入导出在 Pro。** 想用免费版「打开 Excel 文件看/改/另存」，没有这条路——读 xlsx 用轻量库（如 SheetJS）自行解析更现实。

## 9. 生态与 AI Agent 方向

- **文档**：docs.univer.ai（指南 + API 参考 + showcase）；
- **Univer Workspace**（dream-num/univer-workspace）：可自部署的开源工作空间；亮点是 **Mini App**——网页指标/图表/控件绑定到单元格，数据读写协同更新（Agent 生成决策看板这类玩法）；
- **面向 Agent 的四件套**：`univer-cli`（本地命令行办公工作空间，供 Agent 创建/编辑/检查/交付内容）、`dsh-univer-office`（DeepSeek Harness 插件）、`workbuddy-univer-office`（WorkBuddy 集成，开发预览）、`openclaw-univer-office`；
- `dream-num/univer-mcp`：AI 原生表格（MCP 接口）。

一句话总结这个项目的野心：**办公软件不再是「应用」，而是 Agent 可以编程操作的运行时**——人审阅、Agent 干活。

## 10. 与工作台（personal-workbench）的结合点分析

按本工作台的交付约束逐条核对，结论先行：**「前端加表格/文档编辑 tab」可行且代价可控；「服务端无头处理」在当前交付链下不可行；「Excel 导入导出」免费版做不到。**

### 10.1 可行：前端 tab（像音乐/影视 tab 那样）

- 工作台前端 Vue3，Univer UI 是 React——**不冲突**：Univer 渲染进一个独立 `<div>` 容器（`container` 参数），与 Vue 页面共存即可，参考智作平台 iframe 嵌入的先例；仓库另有 `@univerjs/ui-adapter-vue3` 适配层（面向插件开发者，深度定制才需要）；
- **交付链辨析**：「零重型依赖」红线约束的是**生产运行时**（升级包不跑 npm install）——npm 包只在**本机构建期**（`npm run build:web`）需要，产物进 `web/dist/<时间戳>` 随包分发，**这条链是通的**；
- 代价：dist 体积膨胀（preset 全家桶预计数 MB 级 JS+CSS——未实测，接入前先量）；首版全量包变大，之后走差分包（`build-diff-package.cjs`）只发变更文件，日常影响小；
- 落点候选：效率工具新 tab「表格」；笔记模块的白板/表格补强；账务的手工台账页。权限照旧两处齐改（`pageForPath` + `TAB_PATHS`）。

### 10.2 不可行（现状下）：服务端无头用法

`preset-sheets-node-core` 很诱人（服务端跑公式、批量处理工作簿），**但工作台 server/ 是源码直拷交付、node_modules 不随升级包走、容器镜像基线冻结——npm 依赖没有任何落地途径**（当年 xiaozhi MCP 桥因此手写 WebSocket，先例在此）。除非把依赖 vendor 成源码进 `server/`（Univer 核心依赖 rxjs/redi/ot-json1 一大家子，不现实），否则此路不通。

### 10.3 要泼冷水：与账务/Fico 的想象

Fico 对账要读 xlsx 账单——**Univer OSS 不带导入导出**（Pro 功能），别指望用它解 Excel 解析；SheetJS 类轻量库更合适。Univer 的价值在「浏览器里的编辑体验」，不在文件兼容。

### 10.4 有想象空间：Agent 方向

工作台已有 hermes/贾维斯 agent、AI 脱敏-回传工作流；Univer 主打的正是「Agent 程序化编辑办公内容 + 人审阅」。若后续给 agent 配办公产出（如让贾维斯生成预算表/复盘文档再人工审），`univer-cli` / `univer-mcp` 这条生态线值得跟进——目前都还是外部工具形态，与工作台的接线没有现成方案，属「观察」而非「行动」项。

## 11. 本地资产与继续学习入口

| 资产 | 位置 | 内容 |
|---|---|---|
| 完整源码 | `D:\CC\univer` | **完整克隆**（dev@301e357，5869 提交，origin=github、gitea=镜像双远程）；gitea 镜像 https://gitea.in1912.cc/in1912/univer（2026-10-14 同步完成）。旧的 `D:\CC\univer-study\repo` 是早期 blobless 克隆，可删 |
| 调研缓存 | `D:\CC\univer-study\api\` | `tree.json`+`paths.txt`（全量 9992 文件清单）、中文 README、ISOMORPHIC / API_STABILITY / NAMING_CONVENTION / CONTRIBUTING-FACADE 四篇文档、core 与 preset-sheets-core 的 package.json、`examples/src/sheets/mount.ts` |
| 官方文档 | https://docs.univer.ai | 指南/API 参考/展示 |
| 能力矩阵 | https://univer.ai/capabilities | 开源 vs Pro 功能全表 |

想深入源码的推荐入口顺序：`examples/src/sheets/mount.ts`（集成全景）→ `packages/core/src/univer/`（Univer 类与插件生命周期）→ `docs/ISOMORPHIC.md`（为什么这样拆）→ `presets/packages/preset-sheets-core/`（preset 怎么捆包）。
