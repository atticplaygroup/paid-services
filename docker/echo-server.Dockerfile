FROM oven/bun:1.4.2
WORKDIR /app
COPY examples/echo-server/package.json examples/echo-server/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY examples/echo-server/server.ts ./
ENTRYPOINT ["bun", "run", "server.ts"]
