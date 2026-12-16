# ---------------------------------------------------------------------------
# Stage 1: build the CLSP Player bundle and the demo bundles
# ---------------------------------------------------------------------------
FROM node:22-alpine AS build

# chromedriver / wdio are only needed for e2e tests; don't download browsers
ENV CHROMEDRIVER_SKIP_DOWNLOAD=true \
    NODE_ENV=production

# The build scripts are bash scripts
RUN apk add --no-cache bash

WORKDIR /app

# Install dependencies first so this layer is cached until the lockfile changes.
# NODE_ENV is overridden for the install only, so devDependencies (webpack,
# babel) are installed; the build itself runs with NODE_ENV=production.
COPY package.json yarn.lock .npmrc ./
RUN NODE_ENV=development yarn install --frozen-lockfile \
    && yarn cache clean

COPY babel.config.js webpack.*.js ./
COPY scripts ./scripts
COPY src ./src
COPY demos ./demos

RUN yarn run build

# Lets you check which build a running container is serving: GET /version.json
ARG VERSION=dev
ARG VCS_REF=unknown
RUN printf '{"version":"%s","revision":"%s"}\n' "${VERSION}" "${VCS_REF}" > version.json

# ---------------------------------------------------------------------------
# Stage 2: serve with nginx (unprivileged, listens on 8080)
# ---------------------------------------------------------------------------
FROM nginxinc/nginx-unprivileged:stable-alpine AS runtime

# Set by CI (see .gitlab-ci.yml); defaults are for local builds
ARG VERSION=dev
ARG VCS_REF=unknown

LABEL org.opencontainers.image.title="CLSP Player" \
      org.opencontainers.image.description="Skyline CLSP Player and demos served by nginx" \
      org.opencontainers.image.vendor="Skyline Technology Solutions" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}"

COPY docker/nginx.conf /etc/nginx/conf.d/default.conf

# Same layout the dev server uses: / -> demos/, demos reference ../dist/
COPY index.html /usr/share/nginx/html/index.html
COPY demos /usr/share/nginx/html/demos
COPY --from=build /app/dist /usr/share/nginx/html/dist
COPY --from=build /app/version.json /usr/share/nginx/html/version.json

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
