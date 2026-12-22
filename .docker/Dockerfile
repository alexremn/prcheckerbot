FROM node:26-alpine

ENV NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY config ./config
COPY src ./src

# Owned by root, so the server cannot rewrite its own code.
RUN chmod -R a+rX /app

# No USER: this image is also the GitHub Action, and GitHub requires Docker actions
# to run as root — another user cannot write GITHUB_OUTPUT or the step summary.
# src/server.js drops to SERVER_USER before it does anything else.
ENV SERVER_USER=node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://127.0.0.1:${PORT:-3000}/healthz || exit 1

CMD ["node", "src/server.js"]
