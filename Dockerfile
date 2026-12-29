FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S ada && adduser -S ada -G ada
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist
COPY config/config.example.yaml ./config/config.example.yaml
RUN mkdir -p /app/data /app/keys /app/logs /app/config && chown -R ada:ada /app
USER ada
CMD ["node", "dist/cli.js", "start"]
