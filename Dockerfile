# Render Cron image for daily_tg_proof.sh
#
# Everything a stateless run needs: node + npx (explainroo), ffmpeg/ffprobe, a
# Chromium for the recorder, and an emoji-capable font. No browser profile and
# no writable state is carried between runs - the script signs in with
# SANDBOX_EMAIL / SANDBOX_PASSWORD every time.
FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Africa/Lagos \
    NODE_ENV=production

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl ffmpeg chromium \
      fonts-liberation fonts-noto-color-emoji \
      libasound2 libatk-bridge2.0-0 libatk1.0-0 libcups2 libdrm2 \
      libgbm1 libnss3 libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 \
      libxrandr2 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# App dependencies (the recorder only needs node/npx, but npm ci keeps the
# image consistent with the repo and lets the script re-render offline).
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev --no-audit --no-fund

COPY . .

# explainroo drives Chromium. The Debian package above is normally enough; the
# Playwright build is installed as well so a Chromium version mismatch cannot
# break a scheduled run. A failure here is not fatal - the system browser is
# still present.
RUN npx --yes playwright@1.49.1 install chromium --with-deps \
    || echo "playwright browser install skipped; using the system chromium"

RUN chmod +x ./daily_tg_proof.sh

# Overridden per cron job in render.yaml.
CMD ["./daily_tg_proof.sh", "--mode", "profits", "--angle", "overnight"]
