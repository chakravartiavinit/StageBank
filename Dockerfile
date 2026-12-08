FROM node:24-slim

LABEL org.opencontainers.image.source="https://github.com/chakravartiavinit/StageBank" \
      org.opencontainers.image.description="LocalStack for stablecoin neobanks" \
      org.opencontainers.image.licenses="Apache-2.0" \
      io.modelcontextprotocol.server.name="io.github.chakravartiavinit/stagebank"

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4810 \
    STAGEBANK_DATA=/data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public
COPY packs ./packs

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 4810

HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://localhost:4810/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/cli.ts", "up"]
