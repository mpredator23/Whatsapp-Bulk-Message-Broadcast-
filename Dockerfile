FROM node:20-bookworm-slim

# Chromium + fonts for whatsapp-web.js Puppeteer + README PDF + QR rendering
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      git \
      chromium \
      fonts-liberation \
      fonts-dejavu-core \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    NODE_ENV=production

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

# Railway supplies PORT. WhatsApp session should use a persistent volume,
# e.g. mount /data and set WA_AUTH_PATH=/data/.wwebjs_auth.
EXPOSE 3000
CMD ["node", "server.js"]
