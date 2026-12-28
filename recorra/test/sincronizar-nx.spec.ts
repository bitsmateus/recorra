import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';

// env dummy só para o import de @/config/env (usado pelo serviço) passar sem .env.
process.env.DATABASE_URL ||= 'postgresql://u:p@localhost:5432/db';
process.env.REDIS_URL ||= 'redis://localhost:6379';
process.env.JWT_SECRET ||= 'x'.repeat(40);
process.env.ENCRYPTION_KEY ||= 'y'.repeat(40);

// Import dinâmico: um import estático subiria antes do env acima.
let ConnectionsService: typeof import('../src/modules/channels/connections.service').ConnectionsService;
beforeAll(async () => {
  ({ ConnectionsService } = await import('../src/modules/channels/connections.service'));
});

type Conta = { id: string; tenantId: string; canal: string; apelido: string; ativo: boolean; credentials: string };
const API = 'https://nx.test/v2/api/external';

/** Prisma e cripto em memória: só o que sincronizarNx usa. */
function montar(contas: { id: string; apelido: string; creds: Record<string, unknown> }[]) {
  const rows: Conta[] = contas.map((c) => ({ id: c.id, tenantId: 't1', canal: 'NX_SYSTEMS', apelido: c.apelido, ativo: true, credentials: JSON.stringify(c.creds) }));
  const channelAccount = {
    findMany: vi.fn(async () => rows.map((r) => ({ ...r }))),
    update: vi.fn(async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id)!, data)),
    create: vi.fn(async ({ data }: any) => { const r = { id: `novo${rows.length}`, ...data }; rows.push(r); return r; }),
    deleteMany: vi.fn(async () => ({ count: 0 })),
  };
  const crypto = { encryptJson: (o: unknown) => JSON.stringify(o), decryptJson: (s: string) => JSON.parse(s) };
  const svc = new ConnectionsService({ channelAccount } as any, crypto as any);
  const creds = (id: string) => JSON.parse(rows.find((r) => r.id === id)!.credentials);
  return { svc, creds, rows };
}

const base = (id: string, apelido: string, api: string, token: string) => ({ id, apelido, creds: { nxBaseUrl: `${API}/${api}`, nxToken: token } });
const canal = (id: string, apelido: string, api: string, token: string, nxChannelId: string) => ({ id, apelido, creds: { nxBaseUrl: `${API}/${api}`, nxToken: token, nxOficial: true, nxChannelId, bmToken: 'bm' } });

describe('sincronizarNx com mais de uma integração', () => {
  beforeEach(() => {
    // Toda API do NX devolve todos os canais do tenant.
    const lista = [{ id: 994, name: 'SUPORTE UBERLANDIA', type: 'waba', status: 'CONNECTED' }, { id: 1146, name: 'SUPORTE Uberaba', type: 'waba', status: 'CONNECTED' }];
    vi.spyOn(axios, 'create').mockReturnValue({ get: async () => ({ data: { data: lista } }) } as any);
  });

  it.each([['base antiga primeiro', false], ['base nova primeiro', true]])('canal já importado mantém a API dele (%s)', async (_n, inverter) => {
    const bases = [base('b1', 'NX', 'api-994', 'tok-994'), base('b2', 'UBERABA 02', 'api-1146', 'tok-1146')];
    if (inverter) bases.reverse();
    const { svc, creds } = montar([...bases, canal('c1', 'SUPORTE UBERLANDIA', 'api-994', 'tok-994', '994'), canal('c2', 'SUPORTE Uberaba', 'api-1146', 'tok-1146', '1146')]);
    await svc.sincronizarNx('t1');
    expect(creds('c1')).toMatchObject({ nxBaseUrl: `${API}/api-994`, nxToken: 'tok-994', bmToken: 'bm' });
    expect(creds('c2')).toMatchObject({ nxBaseUrl: `${API}/api-1146`, nxToken: 'tok-1146' });
  });

  it('token renovado na integração continua chegando ao canal', async () => {
    const { svc, creds } = montar([base('b1', 'NX', 'api-994', 'tok-novo'), canal('c1', 'SUPORTE UBERLANDIA', 'api-994', 'tok-velho', '994')]);
    await svc.sincronizarNx('t1');
    expect(creds('c1').nxToken).toBe('tok-novo');
  });

  it('integração do canal removida: ele adota a que sobrou', async () => {
    const { svc, creds } = montar([base('b1', 'NX', 'api-nova', 'tok-nova'), canal('c1', 'SUPORTE UBERLANDIA', 'api-antiga', 'tok-antiga', '994')]);
    await svc.sincronizarNx('t1');
    expect(creds('c1')).toMatchObject({ nxBaseUrl: `${API}/api-nova`, nxToken: 'tok-nova' });
  });

  it('não duplica canal novo quando há duas integrações', async () => {
    const { svc, rows } = montar([base('b1', 'NX', 'api-994', 'a'), base('b2', 'UBERABA 02', 'api-1146', 'b')]);
    const r = await svc.sincronizarNx('t1');
    expect(r.importados).toBe(2);
    expect(rows).toHaveLength(4);
  });
});
