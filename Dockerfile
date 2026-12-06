# API de agendamento — imagem de produção
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY db ./db
COPY web ./web
COPY brand ./brand
USER node
EXPOSE 3000
# Aplica migrations pendentes e sobe a API (uma instância no MVP).
CMD ["sh", "-c", "node dist/db/migrate.js && node dist/main.js"]
