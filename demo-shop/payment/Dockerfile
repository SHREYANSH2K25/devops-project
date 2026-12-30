FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

# Copied first, so packages are reinstalled only when they change.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src ./src
COPY migrations ./migrations

USER node
CMD ["node", "--require", "./src/tracing.js", "src/server.js"]
