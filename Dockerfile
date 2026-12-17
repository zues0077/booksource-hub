# booksource-hub —— 零 npm 依赖，Node 22 Alpine
FROM node:22-alpine

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    PORT=8736 \
    DATA_DIR=/data

WORKDIR /app
COPY src ./src
COPY config ./config
COPY package.json ./package.json
COPY tests ./tests

RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 8736

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||8736)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server/web.js"]
