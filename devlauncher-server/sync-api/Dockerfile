FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY schema.sql ./
ENV SYNC_API_HOST=0.0.0.0 SYNC_API_PORT=8787
EXPOSE 8787
USER node
CMD ["node", "src/server.mjs"]
