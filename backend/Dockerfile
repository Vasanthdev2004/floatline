# Floatline backend. Build from the repository root so the shared config.json is included:
#   docker build -f backend/Dockerfile -t floatline-backend .
FROM node:24-slim
WORKDIR /app
COPY skills/floatline/config.json skills/floatline/config.json
COPY backend/package.json backend/package-lock.json backend/
RUN cd backend && npm ci --omit=dev --no-audit --no-fund
COPY backend/src backend/src
COPY backend/scripts backend/scripts
COPY backend/datasets backend/datasets
WORKDIR /app/backend
ENV PORT=8787 DB_PATH=/data/floatline.sqlite
# The server runs as "node", so /data must belong to it before it becomes a volume: a new Docker
# volume copies this owner, and a root-owned one would stop SQLite from opening.
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 8787
USER node
CMD ["node", "src/server.mjs"]
