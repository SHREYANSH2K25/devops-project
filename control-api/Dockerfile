FROM node:22-alpine
# Git reads the commits of the app being watched.
RUN apk add --no-cache git
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src ./src
COPY migrations ./migrations
COPY projects ./projects

# Holds the local copy of the watched repository.
RUN mkdir /data && chown node:node /data
USER node
CMD ["node", "src/server.js"]
