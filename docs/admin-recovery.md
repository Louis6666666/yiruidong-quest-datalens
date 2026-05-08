# Admin Recovery Procedures

需要 SSH 进部署机器才能执行的 break-glass 操作。**正常情况下不应使用**——优先用 Web UI 的用户管理页处理日常账号变更。

## 场景 1: 唯一的 admin 忘了密码

```bash
cd /Users/xutailang/Projects/quest-datalens
npx ts-node -r tsconfig-paths/register src/scripts/reset-admin-password.ts
# Email: <admin's email>
# New password: <enter twice; will be masked>
```

效果：
- 该用户的 `password_hash` 用新密码重新生成
- 该用户的所有现有 session 被撤销（旧 cookie 立刻失效）
- 如果账号是 deactivated 状态会自动 reactivate
- 写入 `auth_events`（`actor_id=null` 表示 CLI 操作）

非交互式（脚本化）：
```bash
RESET_EMAIL=foo@bar.com RESET_PASSWORD=newpw \
  npx ts-node -r tsconfig-paths/register src/scripts/reset-admin-password.ts
```

## 场景 2: 没有任何 admin 了

可能因为：误把唯一 admin 降级 / 直接动 SQL 把所有 admin deactivate / 数据库被部分还原。

```bash
cd /Users/xutailang/Projects/quest-datalens
npx ts-node -r tsconfig-paths/register src/scripts/create-admin.ts --force-additional
# Email / Password / Display name 交互填写
```

`--force-additional` 是必须的——脚本默认会拒绝创建第二个 admin（保护机制）。

## 场景 3: 完全锁出（不知道哪个用户能登）

```bash
sqlite3 data/datalens.sqlite "SELECT id, email, role, is_active, last_login_at FROM users"
```

看完确认要谁的密码后，用场景 1 的脚本重置。

## 场景 4: 想看最近谁干了什么

```bash
sqlite3 data/datalens.sqlite "SELECT created_at, event_type, actor_id, target_user_id, ip, detail FROM auth_events ORDER BY created_at DESC LIMIT 50"
```

或登录 web UI 用 admin 账号，进 "用户管理" → "最近活动" tab。

## 场景 5: SQLite DB 损坏 / 想从备份还原

每天 03:00 UTC 自动备份在 `data/backups/datalens-YYYYMMDD.sqlite`（保留 30 天）。

```bash
# 停 backend
pkill -f 'ts-node-dev.*src/index'

# 备份当前文件以防万一
mv data/datalens.sqlite data/datalens.sqlite.broken

# 还原最近的备份
cp data/backups/datalens-20260507.sqlite data/datalens.sqlite

# 重启 backend
npm run dev   # 或 npm start (production)
```

## 场景 6: Production 模式 vs Dev 模式

| 模式 | 命令 | 行为 |
|---|---|---|
| Dev | `npm run dev` | ts-node-dev `--respawn`：改 src/ 自动重启，**会杀正在跑的 scrape** |
| Production | `npm run build && npm start` | 编译后直接 node 跑，**不监听文件变化**，更稳定 |

**部署时建议用 production 模式**。dev 只在你正在改代码时用。

## 注意事项

1. **不要直接 UPDATE users SET password_hash = ...**——hash 必须用 scrypt 算法生成（格式 `scrypt:<salt>:<hash>`）。直接写明文密码进去会彻底破坏登录。
2. `--force-additional` 之后**必须立刻**改密：脚本默认密码（如果用环境变量传的）可能在 shell history 里。
3. CLI 脚本不会校验"是否合理"——比如可以创建 1000 个 admin。要克制使用。
