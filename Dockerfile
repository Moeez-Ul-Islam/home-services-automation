FROM node:24-slim
ENV NODE_ENV=production PORT=8080 DB_PATH=/data/home-services.db
WORKDIR /app
COPY package.json engine.js index.html ./
COPY public ./public
COPY server ./server
RUN mkdir -p /data && chown -R node:node /app /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]
