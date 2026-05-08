# QuestDataLens

Meta Horizon Store 数据分析仪表板（灵境工作室内部工具）。

## 功能

- 4 类产品类型支持：paid / free_iap / free_referral 三种 panel matrix
- Meta 开发者后台周级数据自动采集（5 panels：Overview / Funnel / Revenue / Add-on Content / User Engagement）
- 单品数据视图 + 跨产品对比分析视图（含配对产品因果耦合图）
- 周/日双颗粒度时间序列；KPI 卡片直接走后端去重 KPI
- 用户认证：viewer / operator / admin 三级权限 + admin 自助管理
- 每日定时抓取 + 队列化历史回填
- 限流退避 + cooldown 闸门（防 Meta 端封号）
- 每日自动 SQLite hot backup（保留 30 天）

## 技术栈

| 层 | 实现 |
|---|---|
| 后端 | Node.js + Express + TypeScript + better-sqlite3 |
| 抓取 | Playwright（Headless Chromium） |
| 前端 | 单文件 SPA `frontend/index.html` + 原生 JS + Tailwind/ECharts (CDN) |
| 调度 | setTimeout chain（自定义） |
| 部署 | `npm start`（生产）或 `npm run dev`（开发，hot reload） |

## 快速开始

```bash
# 安装依赖
npm install
npx playwright install chromium

# 配置 Meta 凭据（用于 scraper 登录 Meta Dashboard，与用户登录无关）
cp .env.example .env
# 编辑 .env: META_EMAIL / META_PASSWORD

# 第一次设置：创建第一个 admin 用户（必须，否则没人能登 web UI）
npx ts-node -r tsconfig-paths/register src/scripts/create-admin.ts
# 提示输入 email / password / display name

# 跑起来
npm run dev   # 开发模式，文件改动自动重启
# 或
npm run build && npm start   # 生产模式，稳定不重启

# 浏览器
open http://localhost:4001
# 用刚创建的 admin 登录
```

## 用户角色

| 角色 | 能干什么 |
|---|---|
| **viewer** | 看图表、看历史数据 |
| **operator** | viewer + 触发抓取 + 改调度器 + 触发 Meta cookie 重登 |
| **admin** | operator + 管理用户 + 增加产品 |

详见 `docs/admin-recovery.md` 处理"忘密码"、"误删唯一 admin"等异常场景。

## 关键文档

- `CLAUDE.md`：完整架构 + API endpoints + 关键 gotchas（开发者优先看这个）
- `docs/admin-recovery.md`：账号锁出 / DB 还原 / dev vs prod 模式
- `docs/deployment.md`：部署模式、备份、日志、调度细节
- `docs/WORKLOG.md`：当前数据覆盖快照 + 已知 gap
- `docs/backfill-postmortem-2026-04-29.md`：长任务复盘
- `docs/ml-model-discussion-2026-05-06.md`：ML 决策系统设计稿（暂未实现）

## 命令速查

```bash
npm run dev                                    # 开发模式（auto-respawn）
npm run build && npm start                     # 生产模式
npm run migrate                                # 单跑迁移
npm test                                       # 跑测试（node:test, 43 specs）
npx ts-node ... src/scripts/create-admin.ts    # 创建 admin
npx ts-node ... src/scripts/reset-admin-password.ts   # 重置密码
npx ts-node ... src/scripts/verifyBackfillCoverage.ts # 数据完整性检查
```

## 数据存储

```
data/
├── datalens.sqlite          # 主 DB（products / panel_* / users / sessions / auth_events）
├── backups/                 # 每日自动 hot backup，保留 30 天
├── cookies.json             # Meta scraper 会话 cookie
├── captures/csv/{date}/     # 抓下来的原始 CSV 文件归档
├── captures/                # JSON API 捕获
├── logs/server-YYYY-MM-DD.log  # 后端运行日志（10MB 滚 5 份）
├── backfill_queue.json      # 历史回填队列
└── backfill_state.json      # 回填进度

logs/                        # 长任务 wrapper 日志
```

## 开发约定

- 不在前端做指标聚合 — 所有跨周聚合必须由后端调整 Meta 时间范围后重新爬取
- KPI 卡值统一从后端 `kpis` JSON 读取，不在前端二次计算
- 三种产品类型的 panel 矩阵严格区分（paid 全 5 panel / free_iap 4 panel / free_referral 3 panel），不混用
- 每条 src/ 文件改动会触发 ts-node-dev 自动重启 → **跑长任务时切到生产模式**
