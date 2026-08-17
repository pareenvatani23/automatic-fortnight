# Single image for all three Node processes (worker, api, ingestion); the
# compose service picks which one to run via its command.
FROM node:22-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY config ./config
RUN npx tsc --build

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY config ./config

# Attachments land here; mount a volume so they survive a container restart.
RUN mkdir -p /var/lib/correspondence/documents \
  && chown -R node:node /var/lib/correspondence
ENV DOCUMENT_STORE_DIR=/var/lib/correspondence/documents

USER node
CMD ["node", "dist/src/worker.js"]
