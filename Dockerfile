# syntax=docker/dockerfile:1.4

# ========================================
# Build stage
# ========================================
FROM node:22.20-alpine3.22 AS builder

WORKDIR /app

# Copy dependency files first (cache layer)
COPY package.json package-lock.json ./

# Install all dependencies (including devDependencies for build)
RUN --mount=type=cache,target=/root/.npm \
    npm ci

# Copy source files
COPY tsconfig.json ./
COPY src/ ./src/

# Build TypeScript
RUN npm run build

# ========================================
# Production stage
# ========================================
FROM node:22.20-alpine3.22

WORKDIR /app

# Install curl for healthcheck
RUN apk add --no-cache curl

# Copy dependency files
COPY --chown=node:node package.json package-lock.json ./

# Install production dependencies only
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev

# Copy built files from builder
COPY --from=builder --chown=node:node /app/dist ./dist

USER node

# Set environment variables
ENV NODE_ENV=production
ENV MCP_TRANSPORT=http
ENV MCP_PORT=3001

# Expose HTTP (Streamable HTTP) port
EXPOSE 3001

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD curl -f http://localhost:3001/health || exit 1

# Run the server
CMD ["node", "dist/server.js"]
