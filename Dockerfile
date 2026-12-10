FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src

# 不用 root 跑：镜像自带的 node 用户（uid 1000）。挂载的 ./data 需要它可写
RUN mkdir -p /app/data && chown node:node /app/data
USER node

# 配置通过 volume 挂载（config.json / data/tokens.json 不入镜像）
EXPOSE 9000

# 健康检查：/-/healthz 无需鉴权，只回 ok/不 ok（端口按默认 9000，改了端口这里同步改）
HEALTHCHECK --interval=30s --timeout=15s --start-period=30s --retries=3 \
  CMD wget -qO- http://127.0.0.1:9000/-/healthz >/dev/null || exit 1

CMD ["node", "src/index.js"]
