# QuestDataLens System Framework

这是一份给其他 AI 或开发团队使用的系统复刻说明。目标是让对方可以做出一个功能、结构、交互和部署方式都高度相似的项目。

## 1. 项目定位

项目名称：QuestDataLens

项目类型：Meta Horizon Store / Meta Quest 开发者数据分析系统。

核心目标：

- 从 Meta 开发者后台抓取多个 Quest 游戏/应用的数据。
- 将数据按产品、面板、时间范围、指标维度存入本地 SQLite。
- 提供一个内部 Web 仪表板，用于查看单品表现、跨产品对比、收入分析、漏斗分析、事件标注和定期抓取状态。
- 支持生成一个稳定的只读 Netlify 快照链接，供外部人员查看。

系统使用场景：

- 游戏工作室查看多个 Quest 产品的曝光、点击、转化、愿望单、收入、活跃、留存、回流等指标。
- 比较 paid 游戏和 free 引流产品之间的数据关系。
- 标注促销、投放、版本更新、节日活动等事件，并观察事件期间指标变化。
- 将本地完整系统导出为只读网页，方便分享。

## 2. 技术栈

后端：

- Node.js 20+
- Express
- TypeScript
- better-sqlite3
- zod
- winston

抓取：

- Playwright Chromium
- Meta 开发者后台登录 cookie
- CSV 下载与解析
- 定时任务 + 队列化回填

前端：

- 原生 HTML/CSS/JavaScript SPA
- ECharts
- Tailwind CSS
- 无 React/Vue 框架

数据库：

- SQLite
- 迁移文件放在 `migrations/`

部署：

- 本地完整系统：`npm run dev` 或 `npm run build && npm start`
- 稳定只读分享版：导出 JSON 快照，部署到 Netlify Functions + 静态前端

## 3. 产品类型

系统需要支持多种 Quest 产品类型，不同类型能显示和抓取的面板不同。

产品类型：

- `paid`：付费游戏，支持 Overview / Funnel / Revenue / Add-on Content / Engagement。
- `free_iap`：免费但有内购的游戏，支持 Overview / Funnel / Revenue / Add-on Content / Engagement 中适用部分。
- `free_referral`：免费引流产品，通常没有收入面板，重点看曝光、点击、转化、活跃。

产品基础字段：

- `id`：Meta app id，字符串。
- `name`：产品名称。
- `product_type`：`paid` / `free_iap` / `free_referral`。
- `version`：当前版本号，可选。
- `enabled`：是否启用抓取。
- `scraper_flags`：控制每个产品启用哪些抓取能力。

示例产品：

- Pixel Dungeon
- Dungeon Free
- Horror Simulator
- Horror Free
- BOXING FITNESS
- Fitness Free
- Horror Nights
- Scary Free
- Room Escape
- Escape Free
- Animal Battlegrounds
- Lethal Animal

## 4. 核心页面

### 4.1 登录页

需要有内部账号登录，不是 Meta 账号登录。

角色：

- `viewer`：只能查看数据。
- `operator`：可以触发抓取、修改调度、管理事件标注。
- `admin`：可以管理用户。

登录后显示：

- 当前用户
- 角色
- 上次登录时间
- 修改密码
- 登出其他设备
- 用户管理入口

### 4.2 单品数据页

这是默认主页面。

左侧或顶部产品选择：

- 显示所有产品。
- 选中一个产品后显示该产品的全部数据。

时间范围控件：

- 周
- 月
- 4W
- 12W
- 26W
- 52W
- All
- From / To 自定义范围

核心卡片：

- Revenue
- Copies Sold
- Installs / Conversions
- Active Users
- Average Time
- Funnel KPIs

图表模块：

- Overview 图表
- Funnel 图表
- Revenue 图表
- Add-on Content 图表
- Engagement 图表

要求：

- 图表使用 ECharts。
- 指标值 tooltip 显示原始值。
- 时间轴按周/月显示。
- 不在前端错误聚合去重型指标。涉及周/月去重的指标应来自后端或抓取源数据。

### 4.3 对比分析页

对比分析页分 3 个 Tab。

#### Tab A：单产品多指标对比

用途：选择一个产品，同时看多个指标在同一时间段内的变化。

控件：

- 产品选择
- 颗粒度选择：按周、按月、按年
- 时间范围 From / To
- 指标选择面板
- 事件标注面板

默认指标建议：

- 曝光 `reach`
- 转化 `conversions`
- 活跃用户 `active_users`
- 总收入 `total_revenue`

可选指标：

- 曝光 `reach`
- 点击 `clicks`
- 转化 `conversions`
- 愿望单新增 `wishlist_adds`
- 新增用户 `new_users`
- 付费用户数 · 内购推算 `paying_users_iap`
- 付费用户数 · 本体购买 `paying_users_copies`
- 活跃用户 `active_users`
- 7 日留存 `retained_7d`
- 30 日留存 `retained_30d`
- 7 日回流 `resurrected_7d`
- 30 日回流 `resurrected_30d`
- 总收入 `total_revenue`
- ARPPU `arppu`

图表规范：

- 多指标使用归一化 Y 轴：每条指标线按自身最大值换算成 0-100%。
- tooltip 中必须显示原始值和百分比。
- 百分比含义：当前点 / 该指标当前显示范围内最大值。
- 表格中显示原始值。

来源拆分逻辑：

- 对 `reach`、`clicks`、`conversions`、`wishlist_adds` 支持来源拆分。
- 来源包括：
  - 总和
  - Store
  - Search
- 一次最多只允许一个指标开启拆分。
- 开启拆分后显示三条线：
  - `指标名`
  - `指标名 · Store`
  - `指标名 · Search`
- Store 使用实线。
- Search 使用虚线。
- Store/Search 使用同一个指标颜色，通过线型区分。

收入拆分逻辑：

- `total_revenue` 支持：
  - 总收入
  - App 本体
  - Add-on
- 一次仍然最多只拆一个指标。

事件标注：

- 支持给产品添加事件。
- 事件类型：
  - 促销/打折 `promotion`
  - 广告投放 `advertising`
  - 版本更新 `release`
  - 节日/平台活动 `holiday`
  - 其他 `other`
- 字段：
  - title
  - event_type
  - start_date
  - end_date
  - color
  - note
- 图表中用 markArea 显示事件区间。
- 本地完整系统应写入数据库。
- Netlify 只读快照版不能写入数据库，应保存到浏览器 localStorage，并提示“稳定链接中会保存在当前浏览器”。

#### Tab B：多产品单指标对比

用途：选择多个产品，对比同一个指标。

控件：

- 产品多选
- 指标单选
- 时间颗粒度
- 时间对齐方式：
  - Calendar：按真实日期对齐
  - Launch：按上线后第几周对齐
- 时间范围

图表规范：

- 每个产品一条线。
- 产品颜色固定。
- tooltip 显示产品名和原始指标值。
- 表格显示每个日期/周的各产品值。

#### Tab C：双产品多指标对比

用途：比较免费引流产品和付费产品之间的因果耦合关系。

预设产品对：

- Pixel Dungeon ⇄ Dungeon Free
- Horror Simulator ⇄ Horror Free
- BOXING FITNESS ⇄ Fitness Free
- Horror Nights ⇄ Scary Free
- Room Escape ⇄ Escape Free

控件：

- 选择产品对，或 All。
- 免费侧指标选择，默认 `reach`。
- 付费侧指标选择，默认 `total_revenue`。
- lag weeks 滑块，用于观察提前/滞后关系。
- 图表模式：stacked 或 side-by-side。

图表规范：

- 免费产品和付费产品分别画小图。
- 支持 lag 后的时间对齐。
- tooltip 显示原始值。

### 4.4 财务分析页

用途：汇总产品收入、退款、App 本体销售、Add-on 收入等财务指标。

应包含：

- 产品筛选
- 时间范围
- 收入趋势
- App Sales Revenue
- Add-on Revenue
- Refunds
- Copies Sold
- Entitlements
- 收入构成饼图
- 退款原因饼图

## 5. 数据模型

### 5.1 产品表 `products`

核心字段：

- `id TEXT PRIMARY KEY`
- `name TEXT`
- `product_type TEXT`
- `version TEXT`
- `enabled INTEGER`
- `created_at TEXT`
- `updated_at TEXT`

### 5.2 面板数据表

需要 5 类 panel 表：

- `panel_overview`
- `panel_funnel`
- `panel_revenue`
- `panel_addon_content`
- `panel_engagement`

共同字段：

- `id INTEGER PRIMARY KEY`
- `product_id TEXT`
- `snapshot_date TEXT`
- `period_days INTEGER`
- `created_at TEXT`

`panel_funnel` 额外重点字段：

- `attribution TEXT`：`event surface` 或 `last-touch surface`
- `reach INTEGER`
- `clicks INTEGER`
- `conversions INTEGER`
- `wishlist_adds INTEGER`
- `surface_totals JSON`
- `ts_funnel JSON`
- `ts_wishlist JSON`
- `kpis JSON`

`surface_totals` 示例：

```json
[
  { "surface": "Store", "reach": 123, "clicks": 10, "conversions": 2, "wishlist": 1 },
  { "surface": "Search", "reach": 456, "clicks": 20, "conversions": 3, "wishlist": 2 }
]
```

`panel_revenue` 重点字段：

- `total_revenue`
- `total_refunds`
- `app_sales_revenue`
- `app_refunds`
- `addon_revenue`
- `addon_refunds`
- `copies_sold`
- `ts_total_revenue JSON`
- `ts_copies_sold JSON`
- `ts_refunds_by_reason JSON`
- `addon_items JSON`
- `kpis JSON`

收入净值规则：

```text
net_total_revenue = total_revenue - total_refunds
app_net = app_sales_revenue - app_refunds
addon_net = addon_revenue - addon_refunds
```

`panel_engagement` 重点字段：

- `active_users`
- `new_users`
- `retained_7d`
- `retained_30d`
- `resurrected_7d`
- `resurrected_30d`
- `ts_active_users JSON`
- `ts_growth JSON`
- `kpis JSON`

`panel_addon_content` 重点字段：

- `arpu`
- `arppu`
- `addon_revenue`
- `entitlements`
- `ts_arpu JSON`
- `ts_arppu JSON`
- `ts_addon_revenue JSON`
- `kpis JSON`

### 5.3 Shadow Timeseries 表

表名：`shadow_timeseries`

用途：前端统一读取时间序列，避免直接理解每个 panel 的复杂结构。

字段：

- `product_id TEXT`
- `panel TEXT`
- `period TEXT`：`day` / `week` / `month`
- `date TEXT`
- `attribution TEXT NULL`
- `metrics JSON`

唯一键建议：

```text
product_id + panel + period + date + attribution
```

前端主要通过这个表读：

- revenue
- funnel
- engagement
- addon_content

### 5.4 事件表 `product_events`

字段：

- `id INTEGER PRIMARY KEY`
- `product_id TEXT`
- `title TEXT`
- `event_type TEXT`
- `start_date TEXT`
- `end_date TEXT`
- `color TEXT`
- `note TEXT`
- `created_by INTEGER`
- `created_at TEXT`
- `updated_at TEXT`

## 6. API 设计

所有接口返回格式：

```json
{
  "ok": true,
  "data": {},
  "total": 0
}
```

错误格式：

```json
{
  "ok": false,
  "error": "message"
}
```

### 6.1 Auth

- `POST /api/auth/login`
- `POST /api/auth/logout`
- `GET /api/auth/status`
- `GET /api/users/me`

### 6.2 Products

- `GET /api/products`
- `GET /api/products/:id`

### 6.3 Panels

- `GET /api/panels/:productId/weeks`
- `GET /api/panels/:productId/months`
- `GET /api/panels/:productId/all`
- `GET /api/panels/:productId/history?panel=funnel&limit=30`
- `GET /api/panels/:productId/:panel`

常用查询参数：

- `startDate`
- `endDate`
- `granularity=weekly|monthly`
- `panel`
- `funnelAttribution=event surface`

### 6.4 Shadow

- `GET /api/shadow/:productId/timeseries`

查询参数：

- `panel=revenue|engagement|funnel|addon_content`
- `period=day|week|month`
- `startDate=YYYY-MM-DD`
- `endDate=YYYY-MM-DD`
- `attribution=event surface`，仅 funnel 常用。

返回示例：

```json
{
  "ok": true,
  "data": [
    {
      "date": "2026-06-07",
      "period": "week",
      "attribution": "event surface",
      "metrics": {
        "reach": 12345,
        "clicks": 123,
        "conversions": 12
      }
    }
  ]
}
```

- `GET /api/shadow/:productId/range?panel=funnel&period=week`

### 6.5 Events

- `GET /api/products/:productId/events`
- `POST /api/events`
- `PATCH /api/events/:id`
- `DELETE /api/events/:id`

写接口要求 operator 或 admin 权限。

### 6.6 Scrape

- `POST /api/scrape/run`
- `POST /api/scrape/backfill`
- `GET /api/scrape/status`
- `GET /api/scrape/scheduler`
- `PATCH /api/scrape/scheduler`

## 7. 抓取系统

抓取来源：

- Meta Horizon Store 开发者后台。
- 通过 Playwright 登录。
- 通过页面控件选择产品、面板、日期范围。
- 下载 CSV 或读取页面 KPI。

面板：

- Overview
- Funnel
- Revenue
- Add-on Content
- User Engagement

抓取模式：

- Weekly：抓每周数据，`period_days=7`。
- Monthly：抓月度数据，`period_days` 为 28-31。
- Backfill：历史回填，按产品/面板/日期队列执行。

抓取要求：

- 要有限流。
- 要有失败重试。
- 要有 cooldown，防止 Meta 端风控。
- 要保存原始 CSV 到 `data/captures/csv/YYYY-MM-DD/`。
- 要保存抓取运行记录到 `collection_runs`。
- 要支持重建 shadow_timeseries。

## 8. 前端指标注册表

前端应维护一个指标注册表，统一定义：

- key
- label
- group
- applies
- panel
- shadow 读取方式
- day/week/month 提取逻辑
- 是否金额

示例：

```js
{
  key: 'reach',
  label: '曝光 (reach)',
  group: 'funnel',
  applies: ['paid', 'free_iap', 'free_referral'],
  panel: 'funnel',
  shadow: { panel: 'funnel', key: 'reach', attr: 'event surface' }
}
```

金额格式：

- 大于 1M：`$1.23M`
- 大于 1K：`$1.23K`
- 小金额保留两位小数

普通计数：

- 大于 1M：`1.23M`
- 大于 1K：`1.2K`
- 其他显示整数

## 9. UI 风格

整体风格：

- 深色后台工具
- 高信息密度
- 不做营销页
- 卡片圆角 8px 左右
- 图表区深色背景
- 文本颜色分层：
  - 主文本：浅灰/白
  - 次级文本：灰
  - 辅助说明：更暗灰

颜色建议：

- 蓝：曝光
- 靛蓝/紫：活跃用户
- 绿：收入
- 粉：留存
- 橙：事件/促销
- 青：愿望单

固定产品颜色：

- Pixel Dungeon：蓝
- Dungeon Free：青
- Animal Battlegrounds：橙
- Horror Free：紫
- Horror Simulator：粉
- Room Escape：青绿
- Horror Nights：琥珀
- BOXING FITNESS：绿
- Fitness Free：靛蓝
- Scary Free：玫红

## 10. 稳定只读分享版

需求：

- 能把当前本地项目导出成一个稳定链接。
- 不依赖本地电脑和 localhost。
- 不需要实时更新。
- 数据是导出时的快照。

实现方式：

1. 生成 `deploy-readonly/`。
2. 复制前端静态文件到 `deploy-readonly/public`。
3. 从 SQLite 导出完整 JSON 快照到 `deploy-readonly/netlify/functions/snapshot.json`。
4. 提供 Netlify Function `api.mjs`，模拟主要 `/api/*` 读接口。
5. 所有非 GET 写操作默认返回 403。
6. 前端在 Netlify 域名上将事件标注保存到 `localStorage`。

Netlify 发布：

```bash
npx netlify-cli deploy --prod \
  --dir deploy-readonly/public \
  --functions deploy-readonly/netlify/functions \
  --message "QuestDataLens readonly snapshot"
```

稳定链接格式：

```text
https://<site-name>.netlify.app
```

注意：

- 只读链接不会自动跟随本地修改。
- 每次本地改完，需要重新生成快照并重新 deploy。
- localStorage 事件只在当前浏览器可见，不会同步给所有访问者。
- 若需要所有访问者共享事件标注，需要可写数据库和真正后端。

## 11. 复刻时的最低交付范围

如果从零做一个相似项目，最低可交付版本应包含：

1. Express + SQLite 后端。
2. 产品表和 5 个 panel 表。
3. shadow_timeseries 表。
4. 产品列表 API。
5. panel 数据 API。
6. shadow timeseries API。
7. 单品数据页。
8. 单产品多指标对比页。
9. Store/Search 拆分曲线。
10. 事件标注。
11. ECharts 图表。
12. 只读 Netlify 快照导出。

第二阶段再做：

1. Playwright 自动抓取。
2. Meta 登录 cookie 管理。
3. Backfill 队列。
4. 用户权限系统。
5. 财务分析页。
6. 多产品和双产品对比。
7. 定时任务和自动备份。

## 12. 给其他 AI 的直接提示词

你可以把下面这一段直接发给其他 AI：

```text
请做一个和 QuestDataLens 高度相似的数据分析系统。它是一个 Meta Quest / Horizon Store 产品数据分析后台，用于管理多个游戏产品的数据抓取、查看、对比和分享。

技术栈请使用 Node.js + Express + TypeScript + SQLite + better-sqlite3，前端使用原生 HTML/CSS/JavaScript + Tailwind + ECharts，不使用 React/Vue。系统需要有本地完整版本和 Netlify 只读快照版本。

核心功能：
1. 产品管理：支持 paid、free_iap、free_referral 三类产品。
2. 数据面板：Overview、Funnel、Revenue、Add-on Content、Engagement。
3. 数据表：products、panel_overview、panel_funnel、panel_revenue、panel_addon_content、panel_engagement、shadow_timeseries、product_events、users、sessions。
4. API：/api/products、/api/panels/:productId/*、/api/shadow/:productId/timeseries、/api/products/:productId/events、/api/events。
5. 单品数据页：查看一个产品的所有指标、KPI 卡片和时间序列图。
6. 对比分析页：包含单产品多指标、多产品单指标、双产品配对对比。
7. 单产品多指标图：支持同时勾选多个指标，Y 轴归一化为 0-100%，tooltip 显示原始值。
8. 指标包括 reach、clicks、conversions、wishlist_adds、new_users、active_users、retained_7d、retained_30d、resurrected_7d、resurrected_30d、total_revenue、arppu。
9. 对 reach/clicks/conversions/wishlist_adds 支持 Store/Search 来源拆分。一次最多拆分一个指标，拆分后显示总和、Store、Search 三条线。Store 用实线，Search 用虚线。
10. total_revenue 支持拆分为总收入、App 本体、Add-on。
11. 支持事件标注：促销、广告投放、版本更新、节日活动、其他。事件显示为 ECharts markArea。
12. 完整本地版事件写入 SQLite；Netlify 只读版事件写入浏览器 localStorage。
13. 稳定分享版通过导出 SQLite 快照为 JSON，然后用 Netlify Functions 模拟只读 API。

UI 风格：深色内部运营工具，高信息密度，ECharts 图表，指标面板、时间范围筛选、产品选择器、图表和数据表都要完整。

请先搭建数据库 schema、API、前端页面和只读导出流程。Playwright 自动抓取可以作为第二阶段，但需要预留 collector/scraper 模块结构。
```

