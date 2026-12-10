# 评审演示部署手册（Docker + Caddy）

本手册描述如何把 PiFileVault 后端与独立前端部署到一台 Linux VPS，并给出从零到上线的完整命令。
当前工作区没有目标机 SSH 会话，因此**这份文档是待执行的上线清单，仓库内没有已上线的实例**。

## 1. 站点与域名决策

| 项目 | 取值 |
| --- | --- |
| 公网域名 | `pifv.guobinquan.com` |
| 前端 | `/srv/web`（构建产物 `deploy/web-dist`），SPA 回退 `index.html` |
| API | 同源 `/api/*` → `pifv:4317` |
| 容器端口 | 后端只 `expose 4317`，公网只开 Caddy 的 `80/443` |

**为什么不用根域**：`guobinquan.com` 当前已经解析到 Cloudflare 并返回 `200`，说明根域上已有站点。按约束不覆盖现有站点，评审实例使用子域 `pifv.guobinquan.com`。仓库内的 `Caddyfile` 通过 `{$DEMO_DOMAIN}` 读取域名，不写死。

## 2. DNS 与 Cloudflare

上线前必须先加记录，否则 Caddy 申请证书会失败：

```text
类型   名称    内容                 代理状态
A      pifv    <VPS 公网 IPv4>      仅 DNS（首次签发建议灰云）
AAAA   pifv    <VPS 公网 IPv6>      可选
```

检查：

```bash
dig +short pifv.guobinquan.com
# 必须返回目标 VPS 的地址；为空就不要继续启动 Caddy
```

如果使用 Cloudflare 代理（橙云）：

1. SSL/TLS 模式设为 **Full (strict)**，源站 Caddy 仍然持有公开 CA 证书。
2. 不要给 `/api/*` 配置 Cache Everything 或 Rocket Loader，SSE 必须直通。
3. 首次签发建议先切灰云，确认证书成功后再开橙云；HTTP-01 校验在橙云下通常也可用。
4. 验证 SSE 没有被缓冲：`curl -N` 应在 15 秒内收到 `event: heartbeat`。

## 3. 服务器前置检查

目标机：Ubuntu 22.04 / 24.04，能访问 Docker Hub 与 Let's Encrypt。

```bash
# Docker Engine + compose 插件
sudo apt-get update
sudo apt-get install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker

# 80/443 必须空闲且放行
sudo ss -ltnp | grep -E ':(80|443)\b' || echo "80/443 free"
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
```

云厂商安全组同样只放行 `22/80/443`。

## 4. 代码落地与后端配置

```bash
sudo mkdir -p /opt/pifv
sudo chown "$USER":"$USER" /opt/pifv
# 把后端仓库放到 /opt/pifv（git clone 或 rsync 均可）
cd /opt/pifv

cd deploy
cp .env.example .env
chmod 600 .env
TOKEN="$(openssl rand -hex 32)"
sed -i "s|^PIFV_API_TOKEN=.*|PIFV_API_TOKEN=${TOKEN}|" .env
grep -E '^(DEMO_DOMAIN|PUBLIC_ORIGIN)=' .env
```

`.env` 只需要这几项：`DEMO_DOMAIN`、`PUBLIC_ORIGIN`、`PIFV_API_TOKEN`；`L4_PLUGIN_TOKEN` / `L4_INGEST_TOKEN` 留空时由 entrypoint 在数据卷内生成并保存为 `/data/.l4-secrets`（600），不会打印到日志。

> Token 只写进 `deploy/.env`，由 Caddy 在请求时注入。不要提交、不要贴到工单、不要放进镜像或前端 bundle。

## 5. 构建并复制前端

前端是独立工程（本机路径 `C:\Users\lenovo\Desktop\dic_manageui`），只通过 HTTP/SSE/Blob 访问后端。
在能构建的机器上（Node 22 + pnpm 12）：

```bash
cd dic_manageui
corepack enable
pnpm install --frozen-lockfile

# 前端不需要知道 Token；Caddy 在运行时注入。
VITE_AUTH_MODE=proxy \
VITE_API_BASE_URL=/api/v1 \
VITE_USE_MOCKS=false \
pnpm build

rm -rf /opt/pifv/deploy/web-dist
cp -r dist /opt/pifv/deploy/web-dist
test -f /opt/pifv/deploy/web-dist/index.html && echo "web-dist ready"
```

约束：不要用 `VITE_USE_MOCKS=true` 代替真实后端；`VITE_AUTH_MODE=proxy` 让前端认为凭据由代理持有，浏览器不保存、也不打包 Token。

## 6. 启动

```bash
cd /opt/pifv/deploy
mkdir -p runtime/caddy-data runtime/caddy-config
docker compose build
docker compose up -d
docker compose ps
```

首次启动顺序：`seed.mjs --reset` 生成基线 → 起 API（0.0.0.0:4317）→ 健康检查 → 后台启动 L4 mock 插件与自举 → Caddy 申请证书。
`pifv` 的 healthcheck 通过后 Caddy 才会启动。

查看日志：

```bash
docker compose logs -f pifv
docker compose logs -f caddy
docker compose exec pifv cat /data/.seeded
```

## 7. 验收

把 `$TOKEN` 设为 `deploy/.env` 里的 `PIFV_API_TOKEN`：

```bash
cd /opt/pifv/deploy
TOKEN="$(grep '^PIFV_API_TOKEN=' .env | cut -d= -f2-)"
```

```bash
# 1. 首页与证书
curl -I https://pifv.guobinquan.com
curl -fsS https://pifv.guobinquan.com/ | grep '<div id="root">'

# 2. 健康检查（无需鉴权，但必须 authRequired=true）
curl -fsS https://pifv.guobinquan.com/api/v1/health | jq .

# 3. 鉴权后的状态
curl -fsS -H "Authorization: Bearer $TOKEN" \
  https://pifv.guobinquan.com/api/v1/status \
  | jq '{sandboxRoot: .data.sandboxRoot, stats: .data.stats, sources: (.data.sources | length), pending: .data.pendingReviewsCount}'

# 4. SSE：15 秒内应看到 event: heartbeat
curl -N --max-time 20 -H "Authorization: Bearer $TOKEN" \
  https://pifv.guobinquan.com/api/v1/events

# 5. 预演 → 归档 → 撤销（在服务器上执行，路径是容器内路径）
FILE=/data/source/产品界面截图-2026-03.png
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"path\":\"$FILE\",\"sourceId\":\"demo-inbox\",\"dryRun\":true}" \
  https://pifv.guobinquan.com/api/v1/process | jq '{status: .data.status, target: .data.plan.targetDir}'

curl -fsS -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"path\":\"$FILE\",\"sourceId\":\"demo-inbox\",\"dryRun\":false}" \
  https://pifv.guobinquan.com/api/v1/process | jq '{status: .data.status, tx: .data.record.txId}'

TX=$(curl -fsS -H "Authorization: Bearer $TOKEN" \
  "https://pifv.guobinquan.com/api/v1/transactions?status=applied&limit=1" | jq -r '.data.items[0].txId')

curl -fsS -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"reason":"review demo"}' \
  "https://pifv.guobinquan.com/api/v1/transactions/$TX/undo" \
  | jq '{status: .data.record.status, restored: .data.restored}'

# 6. L4（若自举成功）
curl -fsS -H "Authorization: Bearer $TOKEN" \
  https://pifv.guobinquan.com/api/v1/l4/status | jq '{enabled: .data.enabled, state: .data.state, index: .data.index.state}'

curl -fsS -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"query":"银河","limit":3}' \
  https://pifv.guobinquan.com/api/v1/l4/search | jq '.data.hits | map({title, relativePath})'
```

浏览器验收：打开首页不应出现连接页；顶部固定显示“演示环境 · 预置样本数据 · 离线规则路由 · 操作可撤销”；SSE 显示“已连接”；仪表盘 `counts.files > 0` 且 `pendingReviewsCount > 0`。

证书签发者与到期时间：

```bash
openssl s_client -connect pifv.guobinquan.com:443 -servername pifv.guobinquan.com </dev/null 2>/dev/null \
  | openssl x509 -noout -issuer -dates
```

## 8. 重置与定时重置

```bash
cd /opt/pifv/deploy
./reset.sh
```

`reset.sh` 执行 `docker compose down -v` + `up -d`，删除 `pifv-data`，entrypoint 重新 seed。
Caddy 证书存放在 `./runtime/caddy-data`（bind mount），不会被 `down -v` 删除，避免重复申请触发 Let's Encrypt 限流。

每 2 小时重置一次（crontab，root 执行）：

```cron
0 */2 * * * cd /opt/pifv/deploy && ./reset.sh >> /var/log/pifv-reset.log 2>&1
```

注意：重置会清空评审期间产生的归档与撤销记录，回到 seed 基线。评审开始前建议手动执行一次 `./reset.sh`。

## 9. 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| Caddy 日志出现 ACME 失败 | DNS 未指向本机或 80 端口未放行；先 `dig +short` 和 `ss -ltnp` 确认 |
| 打开首页仍是连接页 | 前端构建时没有设置 `VITE_AUTH_MODE=proxy`；重新构建并复制 `web-dist` |
| 页面持续返回 401 | Caddy 没有拿到 `PIFV_API_TOKEN`，或 Token 与后端不一致；检查 `docker compose config` 与 Caddy 日志，不要在前端重新粘贴 Token |
| SSE 每 15 秒才整段输出 | 反向代理缓冲；确认请求走的是 Caddyfile 的 `/api/*` 且 `flush_interval -1` 生效，Cloudflare 侧关闭缓存规则 |
| L4 状态一直 `indexing` | 插件日志 `/data/l4-plugin.log`；自举日志 `/data/l4-bootstrap.log`；主站不受影响 |
| `docker compose up` 报 `DEMO_DOMAIN must be set` | `deploy/.env` 缺少 `DEMO_DOMAIN` |
| 80/443 被占用 | 先停掉现有站点；不要改用非标准端口，DNS 与证书假设都是 80/443 |

## 10. 已知限制

- L4 自举依赖容器内的 `scripts/l4-mock-plugin.mjs`，仅覆盖 `Workspace/Projects`，是演示用索引，不是生产检索。
- Web 端没有独立的 L4 页面；L4 通过 API 与 Copilot 工具使用。
- 演示镜像不安装 Python，`extraction.enabled=false`；PDF/图片只做基础嗅探与离线路由。
- `VITE_AUTH_MODE=proxy` 适合放在本机 Caddy/Vite 之后；代理必须只监听 `127.0.0.1`，或在前面加 Cloudflare Access、Basic Auth。否则等于把 API 公开。
- 演示数据固定为 9 个样本，重置后账本与 `_Review` 队列回到基线。

## 11. 无公网 IPv4 的路径（cloudflared 隧道）

评审机没有公网地址、或家宽封 80/443 时，用隧道替代上面的 A 记录 + ACME 证书。前 10 节仍然适用于 VPS 部署，两条路互斥，不要同时跑。

隧道态的差异：

- `docker-compose.tunnel.yml`：与默认栈同项目名同数据卷，`pifv` 不再 `0.0.0.0`，Caddy 只发布到 `127.0.0.1:8080`，不占 80/443。
- `Caddyfile.tunnel`：站点写 `:8080`，不触发 ACME；`/api/*` 仍转发到 `pifv:4317` 并改写 Host。
- `cloudflared/config.example.yml`：复制到 `%USERPROFILE%\.cloudflared\config.yml` 后填 UUID；凭据 JSON 和真实 config 都不入库。

```powershell
# 1. 安装（用户级，不写 Program Files）
$dst = "$env:LOCALAPPDATA\tools\cloudflared"
New-Item -ItemType Directory -Force -Path $dst | Out-Null
Invoke-WebRequest https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe -OutFile "$dst\cloudflared.exe"
$env:Path = "$dst;$env:Path"

# 2. 授权并创建隧道（浏览器里选中 guobinquan.com）
cloudflared tunnel login
cloudflared tunnel create pifv-review

# 3. 建 DNS：生成指向 <UUID>.cfargotunnel.com 的代理 CNAME
cloudflared tunnel route dns pifv-review pifv.guobinquan.com

# 4. 前台跑通再托管
cloudflared --config "$env:USERPROFILE\.cloudflared\config.yml" tunnel run pifv-review
cloudflared --config "$env:USERPROFILE\.cloudflared\config.yml" service install
```

隧道模式下 zone 级 SSL 模式不参与决策：TLS 在 Cloudflare 边缘终止，源站侧是隧道连接，`pifv.guobinquan.com` 只是指向隧道的代理 CNAME。因此不需要改 SSL 模式，也不需要 Page Rule。SSE 靠 Caddy 的 `flush_interval -1` 不缓冲，Cloudflare 免费版 100 秒源站超时由 15 秒心跳覆盖。

服务安装需要管理员 PowerShell，且必须带 `--config` 绝对路径：Windows 服务以 LocalSystem 运行，不会读取当前用户的 `%USERPROFILE%`。

隧道会把能写文件的 API 直接公开。Token 由 Caddy 注入，不再打包进前端，但 URL 泄露仍等于 API 泄露；上线前在 Zero Trust → Access → Applications 给 `pifv.guobinquan.com` 加一条邮箱 OTP 策略。
