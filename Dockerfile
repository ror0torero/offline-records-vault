FROM node:24-bookworm-slim
WORKDIR /app
RUN mkdir -p /app/data && chown node:node /app/data
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
ENV VAULT_BIND_HOST=0.0.0.0
USER node
EXPOSE 4173
CMD ["node", "src/server.mjs"]
