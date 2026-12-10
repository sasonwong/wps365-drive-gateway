// 并发闸门：同时最多 n 个持有者，其余排队（FIFO）。
// S3 与 REST 共用同一个写闸门，uploadConcurrency 才是「整个网关」的写并发；
// 目录缓存另用一个闸门限制同时向 WPS 拉 children 的请求数。
export function createGate(n) {
  const limit = Math.max(1, n | 0 || 1);
  let active = 0;
  const waiting = [];
  const acquire = () => {
    if (active < limit) { active++; return Promise.resolve(); }
    return new Promise((r) => waiting.push(r));
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next(); // 名额直接转交，active 不变
    else active--;
  };
  const run = async (fn) => {
    await acquire();
    try { return await fn(); } finally { release(); }
  };
  return { acquire, release, run, get active() { return active; }, get waiting() { return waiting.length; } };
}
