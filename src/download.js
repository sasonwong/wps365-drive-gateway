// 下载代理（S3 GetObject 与 REST GET 共用）。
// WPS 直链要求 Bearer，客户端跟随 302 会丢凭据，所以由网关取直链后流式转发；Range 原样透传。
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { throttleStream } from "./throttle.js";

// headers：由调用方决定的响应头（ETag / Last-Modified 等），优先于上游
// 上游失败时返回 { ok:false, status }，由调用方按自己的协议格式回错误；成功返回 { ok:true }
export async function proxyDownload(wps, req, res, driveId, fileId, headers = {}) {
  const url = await wps.downloadUrl(driveId, fileId);
  const up = { Authorization: `Bearer ${wps.accessToken}` };
  if (req.headers.range) up.Range = req.headers.range;
  const upstream = await fetch(url, { headers: up, redirect: "follow" });
  if (!upstream.ok && upstream.status !== 206) {
    await upstream.body?.cancel().catch(() => {});
    return { ok: false, status: upstream.status };
  }
  res.status(upstream.status);
  for (const h of ["content-range", "accept-ranges", "content-length", "content-type"]) {
    const v = upstream.headers.get(h);
    if (v) res.set(h, v);
  }
  if (!res.get("Content-Type")) res.set("Content-Type", "application/octet-stream");
  for (const [k, v] of Object.entries(headers)) if (v !== undefined && v !== null) res.set(k, String(v));
  if (req.method === "HEAD" || !upstream.body) {
    await upstream.body?.cancel().catch(() => {});
    res.end();
    return { ok: true };
  }
  // 必须用 pipeline：客户端中途断开或 WPS 传一半 ECONNRESET 时正常收尾，
  // 否则 source 的 error 会变成未捕获异常（曾因此把整个进程打挂）。
  // 下载限速：节流下游写入，背压一路传回 WPS 的读取。
  const down = Readable.fromWeb(upstream.body);
  const streams = wps.downloadBucket ? [down, throttleStream(wps.downloadBucket), res] : [down, res];
  await pipeline(...streams).catch((e) => console.warn("[gateway] 下载中断:", e.message));
  return { ok: true };
}
