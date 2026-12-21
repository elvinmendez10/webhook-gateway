FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
WORKDIR /gateway
COPY . .
RUN bun install --production --frozen-lockfile --ignore-scripts && mkdir -p /var/lib/gateway/payloads && chown bun:bun /var/lib/gateway/payloads
USER bun
ENV NODE_ENV=production PAYLOAD_DIRECTORY=/var/lib/gateway/payloads
ENTRYPOINT ["bun"]
CMD ["apps/api/src/main.ts"]
