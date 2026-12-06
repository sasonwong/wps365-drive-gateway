// WPS365 Drive Gateway 入口
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WpsClient } from "./wps.js";
import { parseRate } from "./throttle.js";
import { createS3App } from "./s3.js";
import { createRestApp } from "./rest.js";
import { mergeBuckets, missingBuckets } from "./buckets.js";
import { createBrokerApp } from "./broker.js";
import { spawn } from "node:child_process";

// 网关是常驻代理：网络抖动的单次失败不该让整个服务退出（挂了就所有备份/客户端一起停）。
// 兜底记录后继续跑；真正的 bug 会在日志里留下堆栈。
process.on("unhandledRejection", (e) => console.error("[gateway] 未捕获的 promise 拒绝:", e?.stack ?? e));
process.on("uncaughtException", (e) => console.error("[gateway] 未捕获异常:", e?.stack ?? e));

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const configPath = process.env.WPS_GATEWAY_CONFIG ?? path.join(root, "config.json");

const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
const tokenFile = process.env.WPS_GATEWAY_TOKEN ?? path.join(root, "tokens.json");

const rates = {
  upload: parseRate(cfg.uploadRate),
  download: parseRate(cfg.downloadRate),
};
const uploadConcurrency = cfg.uploadConcurrency ?? 2;
// 两种角色：
//   brokerTokens 有值 → 本进程是 broker，独占 refresh_token，对外发 access token
//   tokenBroker 有值  → 本进程是客户端，只向 broker 要 access token，不持有刷新链
const brokerClient = cfg.tokenBroker ? { url: cfg.tokenBroker.url, token: cfg.tokenBroker.token } : null;
const wps = new WpsClient(cfg.wps, tokenFile, rates, brokerClient);

if (brokerClient) {
  try { await wps.ensureToken(); } catch (e) {
    console.error(`[broker] 取不到 access token（${cfg.tokenBroker.url}）：${e.message}`);
    process.exit(1);
  }
} else if (!wps.accessToken) {
  await wps.login(cfg.wps.scopes);
} else {
  try { await wps.ensureToken(); } catch (e) { console.warn("token 刷新失败，尝试重新登录:", e.message); await wps.login(cfg.wps.scopes); }
}

// 发现盘：校验配置、按需自动注册未配置的盘（autoBuckets）
let buckets = cfg.buckets;
try {
  const [drives, doclibs] = await Promise.all([wps.listDrives().catch(() => null), wps.listDoclibs().catch(() => null)]);
  const found = {
    drives: (drives?.items ?? []).map((d) => ({ id: d.id, name: d.name })),
    doclibs: (doclibs?.items ?? []).map((d) => ({ id: (d.drive ?? d).id, name: (d.drive ?? d).name })),
  };
  for (const b of missingBuckets(cfg.buckets, found)) {
    console.warn(`[config] bucket "${b.name}" 的 driveId ${b.driveId} 不在可访问列表中，请检查`);
  }
  const merged = mergeBuckets(cfg.buckets, found, cfg.autoBuckets ?? false);
  buckets = merged.buckets;
  if (merged.added.length) {
    console.log(`[config] autoBuckets: 发现 ${found.drives.length + found.doclibs.length} 个盘，自动注册 ${merged.added.length} 个未配置的：${merged.added.map((b) => b.name).join(", ")}`);
  }
} catch { /* 非致命 */ }

const app = express();

// token broker：需要人工重授权时把设备码链接交给外部通知命令。
// WPS_NOTIFY_CMD 指向任意可执行文件：第 1 个参数是标题，正文走 stdin；不设就只打日志。
const notifyLogin = (url) => {
  console.error(`[broker] 需要设备码授权：${url}`);
  if (!process.env.WPS_NOTIFY_CMD) return;
  const child = spawn(process.env.WPS_NOTIFY_CMD, ["🔑 WPS 网关需要重新授权"], { stdio: ["pipe", "ignore", "ignore"] });
  child.on("error", () => {});
  child.stdin.end(`打开并授权（10 分钟内有效）：\n${url}`);
};
if (cfg.brokerTokens?.length) {
  app.use("/oauth", createBrokerApp({
    wps,
    tokens: cfg.brokerTokens,
    scopes: cfg.wps.scopes,
    onLoginRequired: notifyLogin,
  }));
}

// REST 挂在 S3 之前：S3 的中间件会把整个请求体读进内存，restic 的 pack 不能走那条路
app.use("/rest", createRestApp({
  wps,
  buckets,
  creds: cfg.s3Credentials,
  readOnly: cfg.readOnly ?? false,
  appendOnlyPaths: cfg.appendOnlyPaths ?? [],
  uploadConcurrency,
}));
app.use(createS3App({
  wps,
  buckets,
  creds: cfg.s3Credentials,
  readOnly: cfg.readOnly ?? false,
  appendOnlyPaths: cfg.appendOnlyPaths ?? [],
  pruneEmptyDirs: cfg.pruneEmptyDirs ?? true,
  cacheTtlMs: cfg.cacheTtlMs ?? 30_000,
  listConcurrency: cfg.listConcurrency ?? 16,
  uploadConcurrency,
}));

// host 可以是字符串或数组：数组用于同时监听回环与 tailnet，供异地的 rustic 直连
const port = cfg.port ?? 9000;
const hosts = [cfg.host ?? "127.0.0.1"].flat();
for (const host of hosts) {
  const server = app.listen(port, host, () => console.log(`WPS365 Drive Gateway 监听 http://${host}:${port}`));
  // Node 18+ 默认的 5 分钟 requestTimeout 管的是「客户端把请求体送完」这段。
  // 异地慢速上行时一个 pack 要传很久，超了就是网关自己回 408 并掐掉，与 WPS 侧无关
  // （网关先收完落盘，再从盘传 WPS）。WPS 那段另有 uploadStoreHashed 的 600 s。
  server.requestTimeout = 1_800_000;
}
console.log(`S3 凭证: ${cfg.s3Credentials.map((c) => c.accessKey).join(", ")}`);
console.log(`Buckets: ${buckets.map((b) => b.name).join(", ")}${cfg.readOnly ? " (只读)" : ""}`);
console.log(`restic REST: rest:http://<user>:<pass>@<网关地址>:${port}/rest/<bucket>/<repo 路径>/`);
const fmt = (n) => (n ? `${(n / 1048576).toFixed(1)} MiB/s` : "不限");
console.log(`限速: 上传 ${fmt(rates.upload)}，下载 ${fmt(rates.download)}，写并发 ${uploadConcurrency}`);
const role = cfg.brokerTokens?.length
  ? `token broker（${cfg.brokerTokens.map((t) => t.name).join(", ")} 持有 Bearer）`
  : brokerClient ? `broker 客户端 → ${brokerClient.url}` : "自持 token";
console.log(`角色: ${role}\n`);
