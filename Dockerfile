FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg git ca-certificates && rm -rf /var/lib/apt/lists/*
RUN git config --global url."https://github.com/".insteadOf "ssh://git@github.com/"
WORKDIR /app
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
COPY package*.json ./
RUN npm install
COPY . .
RUN npm run build && npm prune --omit=dev
# Download the voice model now so the first voice note does not wait for it
RUN node -e "require('./dist/voice.js').load().then(()=>process.exit(0)).catch(e=>{console.error(e);process.exit(1)})"
ENV NODE_ENV=production
CMD ["node", "dist/index.js"]
