# API de agendamento das clínicas (MVP)

NestJS + PostgreSQL 16. Contrato em `openapi.yaml`.

## Rodar local

```bash
npm install
export DATABASE_URL=postgres://postgres@localhost:5432/agendamento
npm run build
npm run migrate                       # aplica db/migrations/*.sql
psql "$DATABASE_URL" -f db/seeds/dev.sql   # dados de exemplo (opcional)
npm start                             # http://localhost:3000/v1/health
```

Exemplo:

```bash
curl "http://localhost:3000/v1/clinics/22222222-2222-2222-2222-222222222222/availability?service_id=55555555-5555-5555-5555-555555555555&from=2026-12-01&to=2026-12-07"
```

## Testes

```bash
TEST_ADMIN_URL="postgres://postgres@localhost:5432/postgres" npm test
```

- `test/engine.spec.ts`: motor de disponibilidade (puro, sem banco).
- `test/availability.e2e.spec.ts`: sobe a API contra um banco descartável e testa os endpoints.

## Estrutura

```
db/migrations/        SQL versionado (001 = schema do MVP)
db/seeds/dev.sql      clínica piloto, 2 profissionais, ácido hialurônico 1 ml (preço placeholder)
src/availability/     motor (engine.ts), acesso a dados e endpoints de catálogo/disponibilidade
src/common/problem.ts erros no formato problem+json com code estável
src/db/               pool do Postgres, transação, runner de migrations
```

## Variáveis

| Nome | Padrão | Uso |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://postgres@localhost:5432/agendamento` | Conexão |
| `PORT` | `3000` | Porta HTTP |
| `MIN_LEAD_MINUTES` | `120` | Antecedência mínima para reservar |
