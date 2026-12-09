import { describe, expect, it, vi } from 'vitest';
import { DispatchService } from '@/modules/dunning/dispatch.service';
import type { RoteamentoCidade } from '@/modules/channels/cidade-envio';

/** Disparos por cidade desligado (padrão dos tenants). */
const semCidade = { contexto: async (): Promise<RoteamentoCidade> => ({ pref: { ativo: false, cidades: [] }, contas: new Map() }) };

function dispatch(cadeiaCanais = ['WHATSAPP_CLOUD', 'EMAIL', 'SMS']) {
  return {
    id: 'dispatch-1', tenantId: 'tenant-1', customerId: 'customer-1',
    canal: 'WHATSAPP_CLOUD', cadeiaCanais, tentativaFallback: 0,
    // conta específica do canal ANTERIOR: precisa ser zerada ao trocar de canal,
    // senão o envio sairia pela conta/provedor errado.
    channelAccountId: 'conta-whatsapp-1',
    status: 'FILA', templateName: 'cobranca', templateParams: [],
    customer: { telefone: '+5511999999999', email: 'cliente@example.com' },
  };
}

describe('DispatchService — fallback e opt-out', () => {
  it('usa o primeiro fallback permitido quando o canal principal já está revogado', async () => {
    const update = vi.fn().mockResolvedValue({});
    const prisma = {
      messageDispatch: { findUnique: vi.fn().mockResolvedValue(dispatch()), update },
      consent: { findFirst: vi.fn(({ where }) => Promise.resolve(where.canal === 'WHATSAPP_CLOUD' ? { id: 'revogado' } : null)) },
    };
    const service = new DispatchService(prisma as never, {} as never, semCidade as never);

    await expect(service.processOne('dispatch-1')).rejects.toThrow('fallback: opt-out');
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'dispatch-1' },
      // channelAccountId ZERADO: o envio no novo canal usa a conta padrão dele,
      // não a conta do canal anterior (WhatsApp).
      data: expect.objectContaining({ canal: 'EMAIL', channelAccountId: null, tentativaFallback: 1, status: 'FILA' }),
    }));
  });

  it('pula um fallback revogado e escolhe o próximo canal permitido', async () => {
    const update = vi.fn().mockResolvedValue({});
    const prisma = {
      messageDispatch: { findUnique: vi.fn().mockResolvedValue(dispatch()), update },
      consent: { findFirst: vi.fn(({ where }) => Promise.resolve(
        where.canal === 'WHATSAPP_CLOUD' || where.canal === 'EMAIL' ? { id: 'revogado' } : null,
      )) },
    };
    const service = new DispatchService(prisma as never, {} as never, semCidade as never);

    await expect(service.processOne('dispatch-1')).rejects.toThrow('fallback: opt-out');
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ canal: 'SMS', channelAccountId: null, tentativaFallback: 2 }),
    }));
  });
});

describe('DispatchService — disparos por cidade', () => {
  const rota: RoteamentoCidade = {
    pref: {
      ativo: true,
      cidades: [
        { cidade: 'Cidade Y', channelAccountId: 'numero-y', disparosAtivos: true },
        { cidade: 'Cidade X', channelAccountId: null, disparosAtivos: false },
      ],
    },
    contas: new Map([['numero-y', { id: 'numero-y', canal: 'NX_SYSTEMS' as const }]]),
  };
  const cidades = { contexto: async () => rota };

  function montar(cidade: string, origem: string | null = 'REGUA') {
    const update = vi.fn().mockResolvedValue({});
    const send = vi.fn().mockResolvedValue({ status: 'ENVIADO', providerMsgId: 'm1' });
    const forTenantChannel = vi.fn().mockResolvedValue({ send });
    const prisma = {
      messageDispatch: { findUnique: vi.fn().mockResolvedValue({ ...dispatch(), origem, customer: { ...dispatch().customer, cidade } }), update },
      consent: { findFirst: vi.fn().mockResolvedValue(null) },
      whatsAppTemplate: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    const service = new DispatchService(prisma as never, { forTenantChannel } as never, cidades as never);
    return { service, update, forTenantChannel, send };
  }

  it('cidade com disparos desligados: não envia e marca IGNORADO com o motivo', async () => {
    const { service, update, send } = montar('cidade x');
    await expect(service.processOne('dispatch-1')).resolves.toBe('IGNORADO');
    expect(send).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'IGNORADO', erro: expect.stringContaining('Cidade X') }) }));
  });

  it('número da cidade passa por cima da conta gravada no disparo', async () => {
    const { service, update, forTenantChannel } = montar('Cidade Y');
    await expect(service.processOne('dispatch-1')).resolves.toBe('ENVIADO');
    expect(forTenantChannel).toHaveBeenCalledWith('tenant-1', 'NX_SYSTEMS', 'numero-y');
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { canal: 'NX_SYSTEMS', channelAccountId: 'numero-y' } }));
  });

  it('envio MANUAL do operador não é bloqueado nem trocado', async () => {
    const { service, forTenantChannel } = montar('Cidade X', 'MANUAL');
    await expect(service.processOne('dispatch-1')).resolves.toBe('ENVIADO');
    expect(forTenantChannel).toHaveBeenCalledWith('tenant-1', 'WHATSAPP_CLOUD', 'conta-whatsapp-1');
  });

  it('cidade sem regra: mantém a conta do disparo', async () => {
    const { service, forTenantChannel } = montar('Outra');
    await expect(service.processOne('dispatch-1')).resolves.toBe('ENVIADO');
    expect(forTenantChannel).toHaveBeenCalledWith('tenant-1', 'WHATSAPP_CLOUD', 'conta-whatsapp-1');
  });
});
