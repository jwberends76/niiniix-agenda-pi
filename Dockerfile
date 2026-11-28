FROM mcr.microsoft.com/playwright:v1.58.0-noble

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:99 \
    HOME=/home/pwuser

RUN apt-get update \
    && apt-get install -y --no-install-recommends xvfb x11vnc novnc websockify gosu \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev --no-audit --no-fund
COPY index.js ./
COPY start.sh ./
RUN chmod 0755 /app/start.sh

CMD ["/app/start.sh"]
