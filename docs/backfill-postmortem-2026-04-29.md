# QuestDataLens Backfill 长时间任务复盘（2026-04-29）

生成时间：2026-04-29 19:54:36 +0800

## 1. 结论摘要

这次 backfill 在“队列层面”已经跑完：`data/backfill_queue.json` 为空，连续任务日志显示 wrapper 正常退出，没有发现仍在运行的 backfill/tick/Playwright 长任务进程。

但“队列完成”不能等同于“历史数据完整”。本次复盘确认：

- Dungeon Free 的相关历史面板已完整。
- Pixel Dungeon 主体数据基本完整，但 `revenue` 面板缺 1 周：`2025-11-02`。
- Lethal Animal 仍只有 19/77 周数据，每个相关面板缺 58 周。
- DB 中存在 11 条陈旧的 `collection_runs.status='running'` 记录，但当前实际没有对应进程在运行。
- 最后一次 Pixel Dungeon product-first batch 是 `partial`，但队列仍被消费为空，说明当前完成判定过于乐观。

核心问题不是这次任务是否“跑完”，而是完成条件定义不够严谨：当前 wrapper 以 queue empty 作为完成信号，没有在最终消息前做 DB gap verification。

## 2. 本次任务客观状态

### 2.1 进程状态

复盘时检查到：

- API 服务仍运行在 `PORT=4001`。
- 没有发现 `run-backfill-continuous.py`、`backfill-tick.ts`、Playwright/Chromium backfill 长任务进程。
- `/api/scrape/scheduler` 返回 `worker.running=false`、`cooldown.active=false`。

### 2.2 队列与状态文件

`data/backfill_queue.json`：

```json
[]
```

`data/backfill_state.json`：

- `completed`: 24
- `failures`: `{}`
- `consecutive_skip_count`: 0
- `last_tick_at`: `2026-04-29T08:26:51.745Z`

最后两个完成项：

| batch | product | 日期范围 | 周数 | 用时 |
|---|---|---:|---:|---:|
| product-batch 7766928490091147 | Dungeon Free | 2024-11-18..2025-12-14 | 19 | 139.2 分钟 |
| product-batch 6743334779111805 | Pixel Dungeon | 2024-11-18..2026-01-18 | 18 | 172.8 分钟 |

### 2.3 连续任务日志

主日志：

```text
/Users/xutailang/Projects/quest-datalens/logs/continuous-backfill-20260429-140737.log
```

关键时间线：

| 时间 | 事件 |
|---|---|
| 2026-04-29 14:07:38 | continuous backfill start，remaining=21，completed=22 |
| 2026-04-29 14:07:39 | tick 1 启动 Dungeon Free product-first batch，19 weeks |
| 2026-04-29 16:26:49 | tick 1 完成，用时 139.2 分钟，remaining=18 |
| 2026-04-29 16:26:51 | tick 2 启动 Pixel Dungeon product-first batch，18 weeks |
| 2026-04-29 19:19:41 | tick 2 完成，用时 172.8 分钟，remaining=0 |
| 2026-04-29 19:19:43 | wrapper 记录 `QuestDataLens backfill complete` |

外层 supervisor 日志：

```text
/Users/xutailang/Projects/quest-datalens/logs/gap-fill-backfill-supervisor-20260429-140737.log
```

该文件只有 start 一行，完整 tick 输出在 continuous log 中。这会增加排障难度。

## 3. DB 数据完整性复盘

目标周范围按 `2024-11-10` 到 `2026-04-26` 计算，共 77 个周日快照。

### 3.1 Product Panel Matrix

当前产品类型与预期面板：

| product_id | name | product_type | 预期历史面板 |
|---|---|---|---|
| 23963943953294730 | Lethal Animal | free_iap | funnel, revenue, addon_content, engagement |
| 6743334779111805 | Pixel Dungeon | paid | funnel, revenue, addon_content, engagement |
| 7766928490091147 | Dungeon Free | free_referral | funnel, engagement |

说明：Dungeon Free 是 `free_referral`，没有 revenue 和 addon_content 属于正常情况，不应算缺口。

### 3.2 当前 raw_downloads 覆盖情况

| product | panel | got / expected | 结论 |
|---|---|---:|---|
| Dungeon Free | funnel | 77 / 77 | 完整 |
| Dungeon Free | engagement | 77 / 77 | 完整 |
| Pixel Dungeon | funnel | 77 / 77 | 完整 |
| Pixel Dungeon | revenue | 76 / 77 | 缺 1 周 |
| Pixel Dungeon | addon_content | 77 / 77 | 完整 |
| Pixel Dungeon | engagement | 77 / 77 | 完整 |
| Lethal Animal | funnel | 19 / 77 | 缺 58 周 |
| Lethal Animal | revenue | 19 / 77 | 缺 58 周 |
| Lethal Animal | addon_content | 19 / 77 | 缺 58 周 |
| Lethal Animal | engagement | 19 / 77 | 缺 58 周 |

### 3.3 明确缺口

Pixel Dungeon：

- product_id: `6743334779111805`
- panel: `revenue`
- missing snapshot_date: `2025-11-02`

Lethal Animal：

- product_id: `23963943953294730`
- 相关面板各缺 58 周
- 缺失范围主要是 2024-11 到 2025-12 这一大段历史周

因此，最终状态应表述为：

> Queue 已完成，当前无活跃 backfill 进程，但 DB 仍有缺口，不能称为所有历史数据完整。

## 4. 稳定性问题分析

### 4.1 问题一：queue empty 被当作最终完成

当前 `scripts/run-backfill-continuous.py` 的完成逻辑主要依据：

- `data/backfill_queue.json` 长度为 0
- 然后发送 `QuestDataLens backfill complete`

风险：

- queue 是计划层状态。
- raw_downloads / panel tables 是结果层状态。
- queue 清空只能说明计划被消费，不能保证数据成功落库。

本次实际证据：

- queue 已空。
- Pixel Dungeon revenue 仍缺 `2025-11-02`。
- Lethal Animal 仍只有 19/77 周。

改进：最终完成前必须增加 DB verifier。只有同时满足以下条件才允许说“数据完整”：

1. 无活跃 wrapper/tick/Playwright 进程。
2. `/api/scrape/scheduler` 显示 worker 不在运行。
3. `data/backfill_queue.json` 为空。
4. DB gap verifier 显示 missing=0。
5. 没有未解释的 partial/failure。

如果 queue=0 但 missing>0，只能报告：

> 队列完成，但 DB 仍有缺口。

### 4.2 问题二：partial 被当成成功消费队列

`src/scripts/backfill-tick.ts` 当前逻辑中，`/api/scrape/run` 返回 HTTP 200 且 `body.ok` 后，只要不是 all products failed，就会视为 `ok=true`。

这意味着：

- product run 是 `partial` 也可能被视为批次完成。
- 队列会被 `removeCompletedProductFromQueue()` 消费。
- 后续 wrapper 看到 queue=0 就宣布完成。

本次实际证据：

| run_id | product | status | started_at | completed_at |
|---|---|---|---|---|
| 5ef9ca36-030e-4ce8-afd8-6544e91bad9f | Pixel Dungeon | partial | 2026-04-29 08:26:58 | 2026-04-29 11:19:41 |

该 partial 后队列仍被清空，最终留下 Pixel Dungeon revenue 一周缺口。

改进建议：

- `success`：可以消费对应 scope。
- `partial`：不能直接消费完整 batch。
- `partial` 后应立即运行 gap verifier，只消费已完整 scope，缺口生成 retry queue。
- `failed`：不消费队列。

短期最小修复：

- product batch 完成后无论 status 是 success 还是 partial，都执行 DB gap verifier。
- 如有 missing，最终 Telegram/CLI 报告必须列出缺口，不得说 data complete。

### 4.3 问题三：陈旧 running 记录污染状态

当前 `collection_runs` 中有 11 条 `status='running'`：

- Lethal Animal: 7 条。
- Pixel Dungeon: 4 条。
- 最早开始于 2026-04-21。
- 最晚一条为 Pixel Dungeon，`2026-04-29 02:05:30`。

但复盘时实际没有对应进程，API worker 也显示 idle。

风险：

- 报表容易误判还有任务在跑。
- 如果未来逻辑依赖 DB running 判断 busy，会产生 false positive。
- 用户看到 running 记录时会误解任务状态。

处理建议：

- 不删除记录。
- 在获得明确授权后，增加 reconcile 脚本：
  - 将超过阈值的 running 标记为 `failed_timeout` 或 `failed`。
  - 写入 error 说明，例如 `stale running reconciled by watchdog`。
  - 保留审计历史。

注意：这属于 DB 写操作，执行前需要授权。

### 4.4 问题四：长阶段通知粒度太粗

当前 Telegram 通知粒度是：

- wrapper start
- 每个 tick 完成
- wrapper complete

但 product-first 后，一个 tick 可以持续 2–3 小时。本次：

- Dungeon Free tick: 139.2 分钟。
- Pixel Dungeon tick: 172.8 分钟。

这意味着中间很长时间没有阶段反馈。

改进建议：

- product batch start 通知。
- 每个 panel 完成后通知。
- 每 30 分钟 heartbeat：
  - 进程是否仍在运行。
  - 当前 product/panel/week。
  - 最近 raw_downloads.downloaded_at 或 CSV 文件 mtime。
  - 当前 DB gap count。
  - ETA。
- product batch complete 通知。
- final verification result 通知。

### 4.5 问题五：日志分散且 supervisor log 不完整

本次外层日志只有一行 start，完整输出在另一个 continuous log 文件中。

问题：

- 排障时容易打开错日志。
- Telegram 消息没有明确绑定唯一 run_id/log path。
- subprocess stdout/stderr 是结束后写入，长时间运行时不利于实时观察。

建议：

- 一个 run_id 对应一个主日志。
- supervisor 与 continuous 输出统一或 tee 到同一个文件。
- Telegram 消息带 run_id 和 log path。
- wrapper 实时 flush 子进程 stdout/stderr。

## 5. 时间效率分析

### 5.1 总体耗时

本次连续任务：

- 开始：2026-04-29 14:07:38
- 完成：2026-04-29 19:19:43
- 总耗时：约 312 分钟，即 5.2 小时

最后两个 product-first batch：

| batch | 周数 | 用时 | 折算 |
|---|---:|---:|---:|
| Dungeon Free | 19 | 139.2 分钟 | 约 7.3 分钟/周 |
| Pixel Dungeon | 18 | 172.8 分钟 | 约 9.6 分钟/周 |

此前 weekly 模式 completed 记录：

- weekly_n = 22
- 平均 15.0 分钟/week
- 中位数 15.7 分钟/week
- 最快 5.2 分钟
- 最慢 22.1 分钟

结论：product-first 不是数量级提速，但更稳定、更少产品切换、更适合长批处理。

### 5.2 pacing 不是主要耗时来源

当前 `src/scraper/pacing.ts`：

- panel pause: 10s
- product pause: 20s
- week pause: 5s
- cooldown: 30m

估算 pause 开销：

Dungeon Free：

- 3 个相关面板左右。
- 19 周。
- week pause 约 4–5 分钟。
- panel pause 约几十秒。

Pixel Dungeon：

- 5 个面板。
- 18 周。
- week pause 约 7 分钟。
- panel pause 约几十秒。

对比总耗时 139–173 分钟，固定 pause 不是主要瓶颈。真正耗时主要来自：

- Meta 页面/日期选择刷新。
- CSV 下载等待。
- panel scraper 本身。
- funnel 双 attribution。
- Pixel Dungeon 面板更多，revenue/addon_content/engagement 更重。

### 5.3 最重要的提效方向：gap-aware 最小化重跑

当前 product-first 仍然偏粗：

```text
product -> panel -> all queued weeks
```

更高效的方向是：

```text
DB verifier -> product/panel/week gaps -> only missing scopes
```

当前最小需要补的明确缺口：

- Pixel Dungeon / revenue / 2025-11-02。
- Lethal Animal / 4 panels / 58 weeks。

如果后续只补缺口，不重跑完整 batch，可以显著节省时间，并减少 Meta UI 操作量。

## 6. 优先级行动项

### P0：增加最终 DB verifier

新增脚本建议：

```text
src/scripts/verifyBackfillCoverage.ts
```

或：

```text
scripts/verify-backfill-coverage.py
```

功能：

1. 读取 products 和 product_type。
2. 根据 product type 得到 relevant panels。
3. 生成目标周范围。
4. 查询 raw_downloads / panel tables。
5. 输出 product/panel/week 缺口。
6. missing=0 返回 exit 0；missing>0 返回非 0。

wrapper 最终消息必须依赖该 verifier。

### P0：修改完成消息语义

`run-backfill-continuous.py` 不应只说：

```text
QuestDataLens backfill complete
```

应改成三层状态：

```text
Process: idle/running
Queue: empty/non-empty
DB coverage: complete/gaps=N
Partial runs: N
Stale running rows: N
Next action: ...
```

### P1：partial 不直接消费队列

修改 `src/scripts/backfill-tick.ts`：

- 检查返回 summary 中的 product status。
- 如果 status=partial，不要无条件 `removeCompletedProductFromQueue()`。
- 对 partial 运行 verifier 并生成 retry queue。

### P1：增加 heartbeat 和 panel-level 通知

建议新增：

```text
$data/backfill_progress.json
```

worker 在关键节点写入：

- current product
- current panel
- current week
- panel progress
- latest successful write
- errors

wrapper 每 30 分钟读取并发 Telegram。

### P2：stale running reconcile

新增安全脚本：

```text
scripts/reconcile-stale-collection-runs.py
```

行为：

- 不删除记录。
- 对超过阈值的 running 标记为 failed/stale。
- 写 error 说明。

执行前需要用户授权。

### P2：统一日志体系

建议：

- 统一 run_id。
- 一个主日志文件。
- 所有 Telegram 消息带 run_id 和 log path。
- 子进程日志实时写入。

## 7. 推荐下一步

建议按以下顺序处理：

1. 先写 DB verifier。
2. 修改 final Telegram/CLI 报告，区分 process / queue / DB completeness。
3. 补 Pixel Dungeon revenue `2025-11-02`。
4. 为 Lethal Animal 生成 gap-fill queue。
5. 修改 partial 队列消费逻辑。
6. 增加 heartbeat/panel-level progress。
7. 在获得授权后处理 stale running records。

## 8. 本次复盘涉及的关键文件

```text
/Users/xutailang/Projects/quest-datalens/scripts/run-backfill-continuous.py
/Users/xutailang/Projects/quest-datalens/src/scripts/backfill-tick.ts
/Users/xutailang/Projects/quest-datalens/src/scripts/backfillPlanner.ts
/Users/xutailang/Projects/quest-datalens/src/workers/scrapingWorker.ts
/Users/xutailang/Projects/quest-datalens/src/scraper/pacing.ts
/Users/xutailang/Projects/quest-datalens/src/workers/productPanelMatrix.ts
/Users/xutailang/Projects/quest-datalens/data/backfill_queue.json
/Users/xutailang/Projects/quest-datalens/data/backfill_state.json
/Users/xutailang/Projects/quest-datalens/data/datalens.sqlite
/Users/xutailang/Projects/quest-datalens/logs/continuous-backfill-20260429-140737.log
/Users/xutailang/Projects/quest-datalens/logs/gap-fill-backfill-supervisor-20260429-140737.log
```

## 9. 总体评价

好的地方：

- 长时间连续任务没有中途崩掉。
- 队列最终被消费完。
- 未观察到新的 rate limit/cooldown。
- product-first 比旧的 week-first 更符合稳定性目标。
- Dungeon Free 数据完整。
- Pixel Dungeon 只剩 1 个明确 revenue 缺口。

主要问题：

- queue completion 被误用为 data completion。
- partial 被当作成功，导致队列过早消费。
- DB stale running 记录未收敛。
- 长阶段期间通知粒度过粗。
- 日志分散且 supervisor log 不完整。
- Lethal Animal 的大段缺口没有进入最终完成判断。

最终判断：

> 本次长任务执行稳定性比之前好，但完成语义存在明显缺陷。下一轮必须把“最终完成”改成基于 process + queue + DB verifier 三层一致的判定，否则仍可能出现“任务完成但数据有洞”的情况。
