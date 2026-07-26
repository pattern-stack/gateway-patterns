# Two stages: build the workspace with dev deps, ship only what runs.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json ./
COPY packages/core/package.json packages/core/
COPY packages/service/package.json packages/service/
RUN npm install --workspaces --include-workspace-root
COPY packages/core packages/core
COPY packages/service packages/service
RUN npm run build --workspace @gateway-patterns/core \
 && npm run build --workspace @gateway-patterns/service

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY packages/core/package.json packages/core/
COPY packages/service/package.json packages/service/
RUN npm install --workspaces --include-workspace-root --omit=dev
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/service/dist packages/service/dist
COPY packages/service/static packages/service/static
EXPOSE 8090
CMD ["node", "packages/service/dist/index.js"]
