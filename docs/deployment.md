# Deployment

## Dev vs Prod 模式（重要）

### Dev 模式

```bash
npm run dev
```

- 用 `ts-node-dev --respawn --exit-child` 跑 `src/index.ts`
- **任何 `src/` 下的文件改动会让进程立刻 kill 掉再重启**（5 秒）
- 用途：本地开发改代码

⚠️ **跑长任务（历史回填、抓 78 周）时不要用 dev 模式**——你保存任何代码文件都会杀掉正在跑的 scrape，浪费数十分钟。

### Prod 模式

```bash
npm run build && npm start
```

- `npm run build` 把 ts 编译进 `dist/`
- `npm start` 用 `node dist/index.js` 直接跑（无文件 watch）
- 进程稳定不会因为编辑文件重启
- 内存占用更低（无 ts-node 编译开销）
- 用途：日常运行 / 跑长任务

切换：先 `pkill -f 'ts-node-dev.*src/index'`，再 `npm run build && npm start`。

## 系统组件

```
┌────────────────────┐         ┌──────────────────────┐
│ Express on :4001   │ ───────▶│ Playwright (Chrome)  │
│ (auth + routes +   │         │ headless scraper     │
│  static frontend)  │         └──────────────────────┘
└────────────────────┘
         │
         ▼
┌────────────────────┐         ┌──────────────────────┐
│ better-sqlite3     │ ───────▶│ data/backups/        │
│ data/datalens.sqlite        │ 每日 hot backup       │
└────────────────────┘         │ 保留 30 天           │
                               └──────────────────────┘
```

### 端口

`4001`（HTTP）。HTTPS 终结建议用前置 nginx/caddy。

### 文件位置

| 路径 | 说明 |
|---|---|
| `data/datalens.sqlite` | 主 DB（含产品数据 + 用户 + 会话 + 审计） |
| `data/backups/datalens-YYYYMMDD.sqlite` | 每日 hot backup |
| `data/cookies.json` | Meta scraper 会话 cookie |
| `data/captures/csv/{date}/` | 抓取的原始 CSV 归档 |
| `data/logs/server-YYYY-MM-DD.log` | 后端运行日志（10MB × 5 = 50MB cap） |
| `logs/` | 长任务 wrapper 日志（手动清理） |
| `data/backfill_queue.json` | 历史回填待办 |
| `data/backfill_state.json` | 历史回填进度 + 失败计数 |

## 启动时自动执行的事

每次 backend 启动时，按顺序：

1. **跑 migrations** — `migrations/*.sql` 按文件名排序应用，记录在 `_migrations` 表
2. **Reconcile 僵尸 collection_runs** — 把超过 2h 仍 `running` 的 row 标 `failed`（防 ts-node-dev 重启 / 进程崩溃留下的孤儿）
3. **清理过期 user_sessions** — 删 `expires_at < now()` 的会话
4. **第一次 SQLite backup** — 写到 `data/backups/datalens-YYYYMMDD.sqlite`，覆盖同日已有
5. **删 30 天前的旧 backup**
6. **注册 panel scrapers** — 把 5 个 panel 接到 worker 注册表
7. **启动调度器** — `setTimeout` chain，根据 `scheduler_config` 表决定下次跑的时间
8. **挂 daily 定时器** — 每 24h 重复步骤 2、3、4、5

## 日常运维

### 查看后端日志
```bash
tail -f data/logs/server-$(date +%Y-%m-%d).log
```

### 查看调度器状态
```bash
curl -b /tmp/qd-cookie.txt http://localhost:4001/api/scrape/scheduler | jq
```

### 手动备份
```bash
sqlite3 data/datalens.sqlite ".backup data/backups/datalens-manual-$(date +%Y%m%d-%H%M).sqlite"
```

### 还原备份
```bash
pkill -f 'ts-node-dev.*src/index|node dist/index.js'
mv data/datalens.sqlite data/datalens.sqlite.broken
cp data/backups/datalens-20260507.sqlite data/datalens.sqlite
npm start    # 或 npm run dev
```

### 数据完整性自检
```bash
npx ts-node -r tsconfig-paths/register src/scripts/verifyBackfillCoverage.ts
```
报告每个产品的"周覆盖 / 期望覆盖 / 缺口"。退出码 0 = 无 gap。

### 检查最近活动
登录 web UI → 用户管理 → 最近活动 tab。或直接查 DB：
```bash
sqlite3 data/datalens.sqlite "SELECT created_at, event_type, actor_id, target_user_id, ip, detail FROM auth_events ORDER BY created_at DESC LIMIT 30"
```

## 调度器细节

- 默认每天 03:00（local time）跑 `ScrapingWorker.run({})`，对所有产品的所有 panel 抓上一个完整自然周
- 配置存在 `scheduler_config` 表（单行，id=1），可改 mode（weekly/daily）、day_of_week、hour、minute
- web UI Schedule 面板（operator+ 可见）可以即时改并保存
- 调度器在以下情况会**抑制**自动跑：
  - `data/backfill_queue.json` 非空（历史回填中）
  - 全局 cooldown 已触发（最近撞过 Meta 限流）
  - `worker.running === true`（其他 scrape 正在跑）

## 历史回填

详见 `HERMES_BACKFILL.md` 和 `src/scripts/backfill-tick.ts`。

简版：往 `data/backfill_queue.json` 写入待跑周列表，跑 `scripts/run-backfill-continuous.py`，wrapper 每个 tick 调一次 `/api/scrape/run` 处理 6 周（默认）。

## 需要前置反代时

如果想给 dashboard 加 HTTPS / 域名访问：

```nginx
server {
  listen 443 ssl;
  server_name datalens.example.com;
  ssl_certificate /etc/letsencrypt/live/.../fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/.../privkey.pem;

  location / {
    proxy_pass http://127.0.0.1:4001;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;   # 让 cookie Secure flag 正确
    proxy_read_timeout 12h;                        # 长任务 /scrape/run 同步运行
  }
}
```

注意：当前 backend 默认绑定 `0.0.0.0:4001`，LAN 直连可达。如要严格只通过 nginx 进，把 `src/index.ts` 里的 `HOST = '0.0.0.0'` 改 `'127.0.0.1'`，或 docker-compose port 改成 `127.0.0.1:4001:4001`。

## 故障排查清单

| 症状 | 第一步看哪儿 |
|---|---|
| 浏览器 401 | 登录 cookie 过期，重登；或 `last_login_at` 显示昨天前 |
| 调度没跑 | `GET /api/scrape/scheduler` 看 `running` / `cooldown` / queue 是否非空 |
| 抓数据全失败 | Meta cookies 过期，operator 点 "Sync Data" 前先去 web UI 重登 Meta（或 SSH 跑 manual-login.ts） |
| DB 写入慢 | 查 `data/datalens.sqlite-wal` 是不是异常大；可能其他进程持锁 |
| 日志爆磁盘 | 单日已经 50MB cap 了，应该不会爆。除非旧日（不同 dateTag）累积，定期 `find data/logs -name "server-*.log" -mtime +30 -delete` |
| 唯一 admin 锁出 | 见 `docs/admin-recovery.md` 场景 1/2 |
