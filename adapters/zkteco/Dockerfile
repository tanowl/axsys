# Base image pinned to an exact digest so every machine builds the same thing.
# Refreshed by tools/update-stack.sh refresh (tested on the test machine, then promoted).
ARG NODE_IMAGE=node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
FROM ${NODE_IMAGE}
WORKDIR /app

# iproute2: the board setup helper (boardSetup.js) needs addresses that expire by themselves.
# /data: addresses set from the Board setup page (addressBook.js), a volume in docker-compose.yml.
RUN apk add --no-cache iproute2 && mkdir -p /data && chown node:node /data

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

# Run as the unprivileged user bundled with the node image.
USER node

CMD ["node", "index.js"]

