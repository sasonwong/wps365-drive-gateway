# WPS365 Drive Gateway

把 WPS 365 云文档（个人盘 + 团队文档库）暴露成两种标准接口：

- **S3**：任何 S3 客户端（aws cli、boto3、rclone、s3cmd、MinIO Client…）像用 S3 一样读写
- **restic REST**：restic / rustic 直接备份，不需要 `rclone serve` 再套一层

两条通道读写的是同一份目录树（同一个仓库既可用 S3 也可用 REST 访问）。

## 特性

- ✅ S3 兼容：`ListBuckets` / `ListObjectsV2` / `ListObjects`(V1) / `GetObject`(Range) / `PutObject` / `DeleteObject` / `HeadObject` / `CopyObject` / `GetBucketLocation` / **Multipart Upload**（Create/UploadPart/Complete/Abort + ListParts/ListMultipartUploads）
- ✅ 个人盘 + 团队文档库（`/v7/doclibs`）
- ✅ AWS Signature V4 鉴权（静态 AK/SK，标准 S3 SDK 零改造接入），含 aws-chunked 流式上传（新版 SDK 默认的 CRC32 校验）
- ✅ 支持 WPS 侧 **KSO-1 签名**（开发者后台「接口签名」开启时也能用）
- ✅ delegated token 自动续期（refresh_token 长期有效，首次授权后无需人工干预）
- ✅ 删除进回收站、只读模式、多凭证
- ✅ 空目录自动清理（`pruneEmptyDirs` 可关）+ S3 directory marker（PUT `dir/` 建文件夹）
- ✅ **restic / rustic 的 REST backend**（rest-server 兼容子集），备份不需要 rclone 中转
- ✅ 免鉴权健康检查 `/-/healthz`、优雅退出（等在途上传做完）
- ✅ 纯 Node.js（≥20），运行时只依赖 `express`

## 快速开始

```bash
git clone https://github.com/sasonwong/wps365-drive-gateway && cd wps365-drive-gateway
npm install
cp config.example.json config.json   # 填入你的 client_id / client_secret / bucket 映射
node src/index.js
```

首次启动会输出一个设备码授权链接，浏览器打开授权后即完成登录。之后 token 自动续期。

> 多机部署时用 token broker（`src/broker.js`）：一台机器独占刷新链，其它机器经内网
> 取 access token，数据各走各的。详见 `docs/DESIGN.md` §10。
>
> **一个应用只能有一个活跃会话**：同一 (应用, 用户) 再次走设备码授权会立刻作废之前的
> refresh_token（刷新返回 401）。所以别在另一台机器、另一个目录里重复登录同一个应用——
> 那会把正在跑的网关踢下线。多机部署要么各自申请应用，要么共用一台网关。

### 用 aws cli 验证

```bash
export AWS_ACCESS_KEY_ID=gateway-admin AWS_SECRET_ACCESS_KEY=change-me
aws --endpoint-url http://127.0.0.1:9000 s3 ls
aws --endpoint-url http://127.0.0.1:9000 s3 cp ./x.pdf s3://personal/归档/x.pdf
aws --endpoint-url http://127.0.0.1:9000 s3 cp s3://personal/归档/x.pdf ./
```

### 用 rclone

```ini
[wps]
type = s3
provider = Other
endpoint = http://127.0.0.1:9000
access_key_id = gateway-admin
secret_access_key = change-me

# 同步时加 --size-only：增量对比按大小（WPS mtime 是秒级上传时刻，备份场景推荐）
# 注意：size_only 不能写在 rclone.conf 里（会被静默忽略），必须用命令行 flag 或 RCLONE_SIZE_ONLY=true
```

## restic / rustic（REST 端点）

网关同时实现了 restic 的 REST backend 协议，restic / rustic 可以直接备份，
不需要 `rclone serve` 再套一层：

```bash
# 仓库路径 = /rest/<bucket>/<仓库目录>/，目录不存在时 init 自动创建
rustic -r rest:http://gateway-admin:change-me@127.0.0.1:9000/rest/personal/backups/restic/ init
rustic -r rest:http://gateway-admin:change-me@127.0.0.1:9000/rest/personal/backups/restic/ backup /data

restic -r rest:http://gateway-admin:change-me@127.0.0.1:9000/rest/personal/backups/restic/ init
restic -r rest:http://gateway-admin:change-me@127.0.0.1:9000/rest/personal/backups/restic/ backup /data
```

- 认证：Basic，用户名/密码复用 `s3Credentials` 的 accessKey/secretKey
- `bucket` 就是 S3 的 bucket 映射（个人盘 / 团队文档库都可）
- 仓库是云盘里的一个普通目录（`config` / `data` / `index` / `keys` / `locks` / `snapshots`），可在 WPS 网页端看到
- `data/` 按 sha 前两位分片（`data/ab/abcdef…`），与 rest-server 的磁盘布局一致；
  所以同一个仓库既能用 S3 访问也能用 REST 访问（REST URL 始终是平的）
- `readOnly: true` 时拒绝写入，只允许删 `locks`（`restic unlock` 可用；读命令本身不写，`check` 会建锁，需加 `--no-lock`）
- REST 协议不使用 mtime，restic 自己保存时间戳，所以无需 `--size-only` 之类的开关

兼容性与限制：

- restic ≥ 0.7.1 即可（老版本走 v1 列举）；rustic 只认 v2，已用它跑通全流程
- 已在完整仓库上跑通 `snapshots` / `ls` / `dump` / 全量 `check`，
  细节见 [docs/restic-notes.md](docs/restic-notes.md)
- 每次读对象都要先向 WPS 取一次直链，全量 `check` 的调用次数等于 pack 数量；限流窗口内跑
- Basic 是明文认证，只适合本机/内网，公网请套 TLS

协议要点（改动时别踩）：

- 列举必须返回 `application/vnd.x.restic.rest.v2`，**不能带 charset**，否则客户端按 v1 解析
- 已存在的对象 `POST` 返回 `403`；不存在的对象 `DELETE` 返回 `200`（幂等）
- `GET` 的 `Range` 原样透传给 WPS 直链；`HEAD` 必须带准确的 `Content-Length`
- 上传先落临时文件并算 sha256（对象名就是 sha256），再走 WPS 三段式上传；pack 不进内存
  （临时文件放在 `os.tmpdir()` 下的进程私有目录，退出时删除；`TMPDIR` 可改位置）

## Docker 部署

```bash
mkdir -p data && sudo chown 1000:1000 data   # 容器以 node 用户（uid 1000）运行，data 要它可写
docker compose up -d --build
# 首次启动：从日志里拿设备码授权链接，浏览器打开完成登录
docker compose logs -f wps365-drive-gateway
```

- `config.json` 挂载为只读（不入镜像），按 `config.example.json` 准备
- `./data/tokens.json` 持久化登录态（refresh_token），重启不重新授权
- 容器内由环境变量 `WPS_GATEWAY_HOST=0.0.0.0` 监听所有地址，配置文件里的 `host` 不用改；
  对外暴露范围由 `docker-compose.yml` 的 `ports` 决定，默认只绑宿主机回环 `127.0.0.1:9000`
- 镜像自带 `HEALTHCHECK`（`/-/healthz`），`docker ps` 能看到健康状态

## 本机常驻（systemd 用户服务）

```bash
ln -sfn "$PWD/deploy/wps365-drive-gateway.service" ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now wps365-drive-gateway
```

- unit 里用 `/usr/bin/env node`，要求 `node` 在 PATH 上；仓库固定放在 `~/wps365-drive-gateway`
- 日志与首次授权链接：`journalctl --user -u wps365-drive-gateway -f`
- 配置与登录态：仓库根的 `config.json` / `tokens.json`，不随 unit 走
- 开机自启需要 `loginctl enable-linger $USER`

## 配置

见 [docs/DESIGN.md §8](docs/DESIGN.md) 与 `config.example.json`。关键项：

| 字段 | 说明 |
|------|------|
| `s3Credentials` | 网关对外签发的 S3 AK/SK 列表 |
| `wps.clientId / clientSecret` | WPS365 开发者后台应用凭证 |
| `wps.kso1Sign` | 是否启用 KSO-1 请求签名（后台「接口签名」开着则必须 true） |
| `buckets` | bucket 名 → WPS drive_id 映射（个人盘/团队文档库均可） |
| `readOnly` | true 时拒绝写操作 |
| `listConcurrency` | 递归列举时并发拉取子目录的数量，默认 16。调大可加速大仓库列举（如 rustic/restic 的 pack 列表），过高会撞 WPS 限流 |
| `cacheTtlMs` | 目录列表缓存时长，默认 30000（30s），S3 与 REST 共用一份缓存。网关自身的写入（任一通道）立即可见，只有外部（网页端/客户端）改动要等 TTL 生效 |
| `uploadRate` / `downloadRate` | 网关到 WPS 的限速，数字（字节/秒）或字符串（`"2MiB"`、`"500KiB/s"`），0 或不写=不限。只在上行带宽有限的节点上设。上传按 64 KiB 分片节流，削的是突发峰值不只是平均速率 |
| `uploadConcurrency` | 同时处理的写请求数，默认 2，S3 与 REST **合计**（共用一个闸门）。请求体一律先落临时文件再直传 WPS，不进内存；闸门卡在收 body 之前 |
| `appendOnlyPaths` | 路径级 append-only，条目形如 `"<bucket>/<路径>"`。其下只许新增：删除（含 S3 批量删除）被拒，S3 覆盖已有 key 被拒；restic 的 `locks` 照常可删 |
| `exitOnUncaughtException` | 未捕获异常时是否退出，默认 false（记录后继续跑）。有 systemd / Docker 负责拉起时建议 true |
| `shutdownTimeoutMs` | 收到 SIGTERM/SIGINT 后等在途请求完成的上限，默认 60000，超时强退 |

环境变量：`WPS_GATEWAY_CONFIG`（配置路径）、`WPS_GATEWAY_TOKEN`（token 文件路径）、
`WPS_GATEWAY_HOST`（监听地址，逗号分隔，优先于配置的 `host`）、`WPS_NOTIFY_CMD`（见 broker）。

### 新版 AWS SDK / CLI

新版 boto3 / AWS CLI v2 / SDK v3 默认给上传计算 CRC32，请求体用 aws-chunked 编码。网关会解码并校验
trailer 里的 CRC32（需 Node ≥ 20.15 / 22.2，更早的版本跳过 CRC32 校验）与 SHA256。
CRC32C / CRC64NVME 不校验。如果客户端因为别的原因报校验相关错误，可以设
`AWS_REQUEST_CHECKSUM_CALCULATION=when_required` 退回旧行为。

## 健康检查与停止

- `GET /-/healthz`：无需鉴权，返回 `{"ok":true}` 或 503 `{"ok":false}`，不含任何细节。
  access token 过期时会顺带刷新一次，所以它也反映「能否拿到 WPS 凭据」。
  路径以 `-` 开头，S3 bucket 名不能以 `-` 开头，不会冲突
- SIGTERM / SIGINT：停止接收新请求，等在途请求（尤其是上传）完成后退出，最长 `shutdownTimeoutMs`

## 安全说明

- 默认只监听 `127.0.0.1`。公网暴露请自行加 TLS 与 IP 白名单
- 删除操作走 WPS 回收站，可在网盘里恢复
- 签名错误的请求在读请求体之前就被拒；只读模式下写请求同样不收 body
- `tokens.json`（refresh_token）权限 600，请勿提交到 git
- 完整威胁模型见 [docs/DESIGN.md §5](docs/DESIGN.md)

## 目录语义与空目录策略

WPS 的"文件夹"是真实实体，S3 协议没有目录对象，两者差异通过以下机制弥合：

- **删除后自动清理空目录**（默认开启）：删除对象后，若父目录变空则级联删除（`rclone purge` 后不留空文件夹）。清理在后台进行、按目录合并，删除请求不等它，所以空目录会晚一两秒消失。设置 `"pruneEmptyDirs": false` 可关闭——关闭后删除文件不会删目录，可保留手动创建的空目录结构。
- **创建文件夹**：PUT 以 `/` 结尾的 key（S3 directory marker，如 `aws s3api put-object --key "dir/"`）；rclone 需在配置中加 `directory_markers = true` 后 `mkdir` 才生效。
- **rclone 注意**：`rmdir`/`rmdirs` 对 S3 后端是 no-op（rclone 设计如此，不发请求）；删空目录请用网关（`DELETE dir/`）或关掉 prune 后用 purge + 手动清理。HEAD 目录 key 无尾斜杠返回 404、带尾斜杠返回 200（`application/directory`），与 rclone 的判定逻辑对齐。

## 设计文档

[docs/DESIGN.md](docs/DESIGN.md) — 架构、映射、鉴权、API 依赖清单、功能取舍、REST backend 设计（§9）。
[docs/sync-notes.md](docs/sync-notes.md) — rclone sync 联调记录（覆盖语义/mtime/多部分上传坑）。
[docs/restic-notes.md](docs/restic-notes.md) — restic REST 端点的协议契约、WPS API 坑与限制。

## License

MIT

