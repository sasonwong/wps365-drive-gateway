// 目录缓存：S3 与 REST 共用一份，两条通道的写入互相立即可见。
//
// 每个目录缓存一张 name → node 的 Map（TTL 过期后整目录重拉），另按需生成按 S3 key 序
// 排好的数组供列举用。WPS 的 children 有最终一致窗口：刚上传的文件可能暂时列不出来、
// 刚删的可能还列得出来。所以本进程的写入/删除另记一份「近期覆盖层」，重拉目录时叠加上去，
// 窗口期内以本进程的操作为准。
import { createGate } from "./gate.js";

const MAX_PAGES = 2000;          // 2000 页 × 500 = 100 万条，防服务端一直给 token 造成死循环
const OVERLAY_MS = 60_000;       // 覆盖层保留时长：只需盖过 WPS 的最终一致窗口

// 目录在 S3 key 空间里是 "name/"：排序必须按这个比较，否则 "a.txt" 与 "a/" 的相对顺序会错
// （'.' < '/'），续页游标会把排在后面的条目当成已返回而漏掉。
export const sortKey = (f) => (f.type === "folder" ? `${f.name}/` : f.name);
const byKey = (a, b) => { const x = sortKey(a), y = sortKey(b); return x < y ? -1 : x > y ? 1 : 0; };

export const ROOT = Object.freeze({ id: "0", name: "", type: "folder" });

export class DirCache {
  constructor(wps, { ttlMs = 30_000, concurrency = 16 } = {}) {
    this.wps = wps;
    this.ttl = ttlMs;
    this.gate = createGate(concurrency); // 同时向 WPS 拉 children 的请求数（防 429 限流）
    this.entries = new Map();  // key → { map, sorted, ts }
    this.inflight = new Map(); // key → Promise<entry>
    this.overlay = new Map();  // key → Map(name → { node | null(已删), id, ts })
    this.creating = new Map(); // driveId/parentId/name → Promise<node>（建目录单飞）
  }

  #k(driveId, parentId) { return `${driveId}/${parentId}`; }

  async #fetch(driveId, parentId) {
    const map = new Map();
    let token = "", pages = 0;
    do {
      const d = await this.gate.run(() => this.wps.children(driveId, parentId, token));
      for (const f of d.items ?? []) map.set(f.name, f);
      token = d.next_page_token ?? "";
    } while (token && ++pages < MAX_PAGES);
    return map;
  }

  #applyOverlay(k, map) {
    const ov = this.overlay.get(k);
    if (!ov) return;
    const now = Date.now();
    for (const [name, o] of ov) {
      if (now - o.ts > OVERLAY_MS) { ov.delete(name); continue; }
      if (o.node) map.set(name, o.node);
      else if (map.get(name)?.id === o.id) map.delete(name); // 只盖掉被删的那一个，外部新建的同名不受影响
    }
    if (ov.size === 0) this.overlay.delete(k);
  }

  #record(k, name, rec) {
    let ov = this.overlay.get(k);
    if (!ov) this.overlay.set(k, (ov = new Map()));
    ov.set(name, { ...rec, ts: Date.now() });
  }

  // 目录条目。refresh=true 强制重拉（读路径上找不到时用，让外部新增可见）
  async entry(driveId, parentId, { refresh = false } = {}) {
    const k = this.#k(driveId, parentId);
    const pending = this.inflight.get(k);
    if (pending) return pending;
    const hit = this.entries.get(k);
    if (!refresh && hit && Date.now() - hit.ts < this.ttl) return hit;
    const p = this.#fetch(driveId, parentId)
      .then((map) => {
        // 叠加覆盖层与写入缓存在同一个同步段里完成：中间不能插进别的 put/remove
        this.#applyOverlay(k, map);
        const e = { map, sorted: null, ts: Date.now() };
        this.entries.set(k, e);
        return e;
      })
      .finally(() => this.inflight.delete(k));
    this.inflight.set(k, p);
    return p;
  }

  async map(driveId, parentId, opts) { return (await this.entry(driveId, parentId, opts)).map; }

  // 按 S3 key 序（目录按 "name/"）排好的条目数组
  async sorted(driveId, parentId) {
    const e = await this.entry(driveId, parentId);
    if (!e.sorted) e.sorted = [...e.map.values()].sort(byKey);
    return e.sorted;
  }

  // refreshOnMiss：缓存里没有时整目录重拉一次再找（读路径 / 覆盖前检查用）
  async child(driveId, parentId, name, { refreshOnMiss = false } = {}) {
    const hit = (await this.map(driveId, parentId)).get(name);
    if (hit || !refreshOnMiss) return hit ?? null;
    return (await this.map(driveId, parentId, { refresh: true })).get(name) ?? null;
  }

  // 写入后登记：立即可见，且在最终一致窗口内重拉目录也不会丢
  async put(driveId, parentId, node) {
    if (!node?.name) return;
    const k = this.#k(driveId, parentId);
    this.#record(k, node.name, { node });
    const e = this.entries.get(k);
    if (e) { e.map.set(node.name, node); e.sorted = null; }
  }

  // 删除后登记
  remove(driveId, parentId, name) {
    const k = this.#k(driveId, parentId);
    const e = this.entries.get(k);
    const id = e?.map.get(name)?.id ?? this.overlay.get(k)?.get(name)?.node?.id;
    if (id) this.#record(k, name, { node: null, id });
    else this.overlay.get(k)?.delete(name);
    if (e) { e.map.delete(name); e.sorted = null; }
  }

  invalidate(driveId, parentId) {
    this.entries.delete(this.#k(driveId, parentId));
  }

  // 路径 → 节点；空路径是根目录
  async resolve(driveId, parts, { refreshOnMiss = false } = {}) {
    let node = ROOT;
    for (const name of parts) {
      if (node.type !== "folder") return null;
      node = await this.child(driveId, node.id, name, { refreshOnMiss });
      if (!node) return null;
    }
    return node;
  }

  // 同一目录的并发创建合并成一次：两个请求同时发现缺目录（例如 restic 并发上传落到同一个
  // 新分片），各自 createFolder 的话第二个会被 rename 成 "name(1)"
  #createOnce(driveId, parentId, name) {
    const k = `${driveId}/${parentId}/${name}`;
    let p = this.creating.get(k);
    if (!p) {
      p = (async () => {
        const again = (await this.map(driveId, parentId)).get(name); // 排队期间可能已有人建好
        if (again) return again;
        const created = await this.wps.createFolder(driveId, parentId, name);
        const node = { ...created, name: created?.name ?? name, type: "folder" };
        await this.put(driveId, parentId, node);
        return node;
      })().finally(() => this.creating.delete(k));
      this.creating.set(k, p);
    }
    return p;
  }

  // 逐级确保目录存在，缺的就建。建之前强制重拉一次父目录：
  // 缓存过期之外的同名目录如果已存在，createFolder 的 rename 会造出 "name(1)"。
  async ensureDir(driveId, parts) {
    let parent = ROOT;
    for (const name of parts) {
      let node = await this.child(driveId, parent.id, name, { refreshOnMiss: true });
      if (node && node.type !== "folder") {
        const e = new Error(`path component is a file: ${name}`);
        e.status = 409;
        throw e;
      }
      if (!node) node = await this.#createOnce(driveId, parent.id, name);
      parent = node;
    }
    return parent;
  }
}
