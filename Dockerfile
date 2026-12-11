FROM node:lts AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN npm install -g pnpm@11.5.2

FROM base AS build
WORKDIR /app
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
ENV NODE_ENV=production
RUN pnpm build:server

FROM base AS deploy
ENV NODE_ENV=production
ARG GIT_SHA
ENV GIT_SHA=$GIT_SHA
ENV UV_THREADPOOL_SIZE=16
WORKDIR /app
COPY --from=build /app /app

WORKDIR /app/apps/server
EXPOSE 3000 3001 4000 3015
CMD ["node", "-r", "dotenv/config", "./dist/bundle/index.mjs"]
