# ============================================================================
# CoBuy production image
# Node 22 (Debian slim, not Alpine: Prisma's query engine needs OpenSSL/glibc).
# ============================================================================
FROM node:22-bookworm-slim

# Prisma downloads a native engine and links against OpenSSL.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production

# Dependencies first so code edits don't invalidate the npm layer.
COPY package.json package-lock.json ./
RUN npm ci --include=dev

# Prisma needs the schema at generate time. Generation does not touch the DB.
COPY prisma ./prisma
RUN npx prisma generate

# Drop dev-only packages (nodemon, prisma CLI) after generating.
RUN npm prune --omit=dev \
 && node -e "require('@prisma/client'); console.log('[build] prisma client loads after prune')"

# Application code and the SPA that express.static serves.
COPY . .

# The official Node image ships a non-root `node` user.
USER node
EXPOSE 5055

# /health returns 503 when MySQL is unreachable, so this fails until the DB is up.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5055)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/app.js"]
