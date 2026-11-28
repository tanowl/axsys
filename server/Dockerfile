# Base image pinned to an exact digest so every machine builds the same thing.
# Refreshed by tools/update-stack.sh refresh (tested on the test machine, then promoted).
ARG NODE_IMAGE=node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a

# Stage 1: Build the React frontend (Vite)
# Vite 8 requires Node >= 20.19; Node 22 (LTS) throughout.
FROM ${NODE_IMAGE} AS client-builder
WORKDIR /client
COPY client/package*.json ./
RUN npm ci
COPY client/ ./
RUN npm run build   # outputs to /client-dist

# Stage 2: API runtime — Express serves the SPA, /api and /ws on one port
FROM ${NODE_IMAGE}
WORKDIR /app
COPY server/package*.json ./
RUN npm ci --omit=dev
COPY server/ ./
COPY --from=client-builder /server/client-dist /app/client-dist

# Run as the unprivileged user bundled with the node image.
USER node

EXPOSE 3005
CMD ["node", "index.js"]
