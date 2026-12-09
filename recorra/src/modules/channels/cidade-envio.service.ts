import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/common/prisma/prisma.service';
import { CANAIS_WHATSAPP, CidadeEnvio, DisparosPorCidadePref, lerDisparosPorCidade, normalizarCidade, RoteamentoCidade } from './cidade-envio';

/** Carrega o roteamento por cidade de um tenant (preferência + contas WhatsApp ativas). */
@Injectable()
export class CidadeEnvioService {
  /** Cache curto: o worker processa centenas de disparos por minuto do mesmo tenant. */
  private static readonly TTL_MS = 30_000;
  private readonly cache = new Map<string, { em: number; ctx: RoteamentoCidade }>();

  constructor(private readonly prisma: PrismaService) {}

  async contexto(tenantId: string, opts?: { semCache?: boolean }): Promise<RoteamentoCidade> {
    const hit = this.cache.get(tenantId);
    if (!opts?.semCache && hit && Date.now() - hit.em < CidadeEnvioService.TTL_MS) return hit.ctx;

    const t = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { config: true } });
    const pref = lerDisparosPorCidade(t?.config);
    const contas = new Map<string, { id: string; canal: (typeof CANAIS_WHATSAPP)[number] }>();
    // Desligado: nem consulta as contas (é o caso da maioria dos tenants).
    if (pref.ativo && pref.cidades.length) {
      const rows = await this.prisma.channelAccount.findMany({
        where: { tenantId, ativo: true, canal: { in: CANAIS_WHATSAPP } },
        select: { id: true, canal: true },
      });
      for (const r of rows) contas.set(r.id, r);
    }
    const ctx: RoteamentoCidade = { pref, contas };
    this.cache.set(tenantId, { em: Date.now(), ctx });
    return ctx;
  }

  /** Chamado ao salvar a configuração, para valer na hora. */
  invalidar(tenantId: string) {
    this.cache.delete(tenantId);
  }

  /**
   * Tela de configuração: a preferência salva + as cidades que existem na base de
   * clientes ativos (com quantos clientes cada), para o operador não digitar nome.
   */
  async obter(tenantId: string) {
    const [t, grupos, semCidade] = await Promise.all([
      this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { config: true } }),
      this.prisma.customer.groupBy({ by: ['cidade'], where: { tenantId, ativo: true, cidade: { not: null } }, _count: { _all: true } }),
      this.prisma.customer.count({ where: { tenantId, ativo: true, OR: [{ cidade: null }, { cidade: '' }] } }),
    ]);
    const pref = lerDisparosPorCidade(t?.config);
    // Junta grafias diferentes da mesma cidade ("Sao Jose" x "São José"); exibe a mais comum.
    const porChave = new Map<string, { cidade: string; clientes: number; maior: number }>();
    for (const g of grupos) {
      const chave = normalizarCidade(g.cidade);
      if (!chave) continue;
      const n = g._count._all;
      const atual = porChave.get(chave);
      if (!atual) porChave.set(chave, { cidade: g.cidade!.trim(), clientes: n, maior: n });
      else {
        atual.clientes += n;
        if (n > atual.maior) { atual.maior = n; atual.cidade = g.cidade!.trim(); }
      }
    }
    const cidadesBase = [...porChave.values()]
      .map(({ cidade, clientes }) => ({ cidade, clientes }))
      .sort((a, b) => b.clientes - a.clientes || a.cidade.localeCompare(b.cidade, 'pt-BR'));
    return { ...pref, cidadesBase, semCidade };
  }

  /** Grava preservando o resto do Tenant.config. Valida que cada número é um WhatsApp do tenant. */
  async salvar(tenantId: string, dto: { ativo?: boolean; cidades?: (Omit<CidadeEnvio, 'channelAccountId'> & { channelAccountId?: string | null })[] }) {
    const t = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { config: true } });
    const atual = (t?.config ?? {}) as Prisma.JsonObject;
    const antes = lerDisparosPorCidade(atual);

    const vistas = new Set<string>();
    const cidades: CidadeEnvio[] = [];
    for (const c of dto.cidades ?? antes.cidades) {
      const chave = normalizarCidade(c.cidade);
      if (!chave || vistas.has(chave)) continue;
      vistas.add(chave);
      const regra: CidadeEnvio = { cidade: c.cidade.trim(), channelAccountId: c.channelAccountId || null, disparosAtivos: c.disparosAtivos !== false };
      // Linha sem número e com disparos ligados = comportamento padrão: não precisa guardar.
      if (!regra.channelAccountId && regra.disparosAtivos) continue;
      cidades.push(regra);
    }

    const ids = [...new Set(cidades.map((c) => c.channelAccountId).filter((x): x is string => !!x))];
    if (ids.length) {
      const contas = await this.prisma.channelAccount.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true, canal: true } });
      const validas = new Set(contas.filter((c) => CANAIS_WHATSAPP.includes(c.canal)).map((c) => c.id));
      const invalida = ids.find((id) => !validas.has(id));
      if (invalida) throw new BadRequestException('Escolha um número de WhatsApp conectado para cada cidade.');
    }

    const disparosPorCidade: DisparosPorCidadePref = { ativo: dto.ativo ?? antes.ativo, cidades };
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { config: { ...atual, disparosPorCidade } as unknown as Prisma.InputJsonValue },
    });
    this.invalidar(tenantId);
    return this.obter(tenantId);
  }
}
