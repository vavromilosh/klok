# glibc-based image (not alpine) so @napi-rs/canvas prebuilt binaries work
FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY assets ./assets
# SQLite lives on a persistent volume mounted at /data
ENV DATA_DIR=/data
CMD ["node", "src/index.js"]
