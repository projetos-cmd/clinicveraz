import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Uso só interno: o site da cliente sai do ar; todo endereço leva ao painel da equipe.
describe('modo interno (PUBLIC_SITE=off)', () => {
  let app: any;
  let root: string;
  beforeAll(async () => {
    process.env.PUBLIC_SITE = 'off';
    process.env.DATABASE_URL = process.env.TEST_ADMIN_URL ?? 'postgres://postgres@localhost:5433/postgres?host=/tmp';
    const { createApp } = require('../dist/main');
    app = await createApp();
    await app.listen(0);
    root = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  });
  afterAll(async () => { delete process.env.PUBLIC_SITE; await app?.close(); });

  it('site da cliente leva ao painel; painel, marca e API seguem no ar', async () => {
    for (const path of ['/', '/penha', '/index.html', '/app.js']) {
      const r = await fetch(root + path, { redirect: 'manual' });
      expect([path, r.status, r.headers.get('location')]).toEqual([path, 302, '/equipe/']);
    }
    expect((await fetch(root + '/equipe/')).status).toBe(200);
    expect((await fetch(root + '/equipe/equipe.js')).status).toBe(200);
    expect((await fetch(root + '/marca.js')).status).toBe(200);
    expect((await fetch(root + '/brand/marca.css')).status).toBe(200);
    expect(await (await fetch(root + '/v1/health')).json()).toEqual({ status: 'ok' });
  });
});
