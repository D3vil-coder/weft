FROM node:22-slim
WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY web ./web
ENV PORT=8080 KNOTS_DB=/data/knots.db NODE_NO_WARNINGS=1
VOLUME /data
EXPOSE 8080
HEALTHCHECK CMD node -e "fetch('http://localhost:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "bin/knots.js", "server"]
