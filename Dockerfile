# DEAD END server. No dependencies to install: the image is the code plus Node.
# Build:  docker build -t dead-end-server .
# Run:    docker run -p 8080:8080 -v dedata:/data -e DATA_DIR=/data dead-end-server
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY vendor ./vendor
COPY public ./public
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data
RUN mkdir -p /data && chown -R node:node /data /app
USER node
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/index.js"]
