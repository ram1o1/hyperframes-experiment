FROM ghcr.io/puppeteer/puppeteer:latest

# Switch to root to install FFmpeg
USER root
RUN apt-get update && \
    apt-get install -y ffmpeg && \
    rm -rf /var/lib/apt/lists/*

# Switch back to the unprivileged puppeteer user
USER pptruser

WORKDIR /home/pptruser/app

# Install Node.js dependencies
COPY package.json ./
RUN npm install

# Copy application files
COPY . .

# Start the render script
CMD ["node", "render.js"]
