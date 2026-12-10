import { ForbiddenException, Injectable, NotFoundException , BadRequestException } from '@nestjs/common';
import { ChargeMethod, InvoiceStatus, Prisma } from '@prisma/client';
import { AuthUser } from '@/common/auth/jwt.types';
import { PrismaService } from '@/common/prisma/prisma.service';
import { AuditService } from '@/common/audit/audit.service';
import { PaymentProviderFactory } from './payment-provider.factory';
import { ConnectorFactory } from '@/modules/connectors/connector.factory';
import { SyncService } from '@/modules/connectors/sync.service';
import { venceuAntesDeHoje } from '@/modules/connectors/source-connector.interface';
import { assinarPagamento } from './pay-token';
import { SplitRuleInput } from './payment-provider.interface';
import { computeSplit } from './split';
import { canTransition } from './invoice-status';
import { featureEnabled, PlanTier, Feature } from '@/modules/platform/plans';
import { onlyDigits } from "@/common/util/normalize";
import { parseDateOrThrow, parseDateFilter, parseNumberFilter } from '@/common/util/parse';
import * as XLSX from 'xlsx';
import { resolverVencimento } from './vencimento';
import { SyncJobStore } from './sync-job.store';
import { mensagemFalhaImportacao } from './falha-importacao';
import { nomeGateway, normalizarApelido } from './nome-gateway';

export interface InvoiceFiltros {
  status?: string;
  customerId?: string;
  q?: string;
  metodo?: string;
  origem?: string;
  geracao?: 'gerada' | 'pendente';
  de?: string;
  ate?: string;
  valorMin?: string;
  valorMax?: string;
  etiqueta?: string;
  /** Cobrador: id do usuário, ou "sem" para quem não tem. Ver buildInvoiceWhere. */
  cobrador?: string;
  page?: string | number;
  pageSize?: string | number;
  sortCampo?: string;
  sortDir?: string;
}

@Injectable()
export class ChargesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly factory: PaymentProviderFactory,
    private readonly connectors: ConnectorFactory,
    private readonly audit: AuditService,
    private readonly sync: SyncService,
    private readonly syncJobs: SyncJobStore,
  ) {}

  // ── Origem do atendimento (Ligação, Omni, Chamado...) ─────────────────────────────
  private static readonly ORIGENS_PADRAO = ['Ligação', 'Omni', 'WhatsApp (outro número)', 'Chamado', 'Presencial'];

  /** Opções da empresa; na primeira vez já nasce com as mais comuns. */
  async listarOrigens(tenantId: string) {
    const n = await this.prisma.origemAtendimento.count({ where: { tenantId } });
    if (n === 0) {
      await this.prisma.origemAtendimento.createMany({
        data: ChargesService.ORIGENS_PADRAO.map((nome, ordem) => ({ tenantId, nome, ordem })),
        skipDuplicates: true,
      });
    }
    return this.prisma.origemAtendimento.findMany({ where: { tenantId }, orderBy: [{ ordem: 'asc' }, { nome: 'asc' }], select: { id: true, nome: true } });
  }

  async criarOrigem(tenantId: string, nomeBruto: string) {
    const nome = (nomeBruto ?? '').trim().slice(0, 40);
    if (!nome) throw new BadRequestException('Informe o nome da origem');
    await this.listarOrigens(tenantId); // garante as padrão antes de acrescentar
    const max = await this.prisma.origemAtendimento.aggregate({ where: { tenantId }, _max: { ordem: true } });
    return this.prisma.origemAtendimento.upsert({
      where: { tenantId_nome: { tenantId, nome } },
      update: {},
      create: { tenantId, nome, ordem: (max._max.ordem ?? 0) + 1 },
      select: { id: true, nome: true },
    });
  }

  async removerOrigem(tenantId: string, id: string) {
    const o = await this.prisma.origemAtendimento.findFirst({ where: { id, tenantId } });
    if (!o) throw new NotFoundException('Origem não encontrada');
    await this.prisma.origemAtendimento.delete({ where: { id } });
    return { ok: true }; // faturas já marcadas mantêm o nome gravado
  }

  /**
   * Registra de onde veio o atendimento/pagamento desta cobrança e quem negociou. Com "negociado
   * por", o crédito da recuperação passa a ser dessa pessoa (contato manual) — é o caso do cliente
   * que liga ou entra por outro canal e é atendido por quem não é a responsável. Operador só
   * registra em seu próprio nome; gestão pode indicar qualquer pessoa.
   */
  async definirOrigem(tenantId: string, invoiceId: string, dto: { origem?: string | null; negociadoPorId?: string | null }, actor: AuthUser) {
    const inv = await this.prisma.invoice.findFirst({ where: { id: invoiceId, tenantId } });
    if (!inv) throw new NotFoundException('Fatura não encontrada');
    const gestao = ['OWNER', 'ADMIN', 'FINANCEIRO'].includes(actor.role);
    const origem = (dto.origem ?? '').trim().slice(0, 40) || null;
    let negociadoPorId = origem ? (dto.negociadoPorId === undefined ? inv.negociadoPorId ?? actor.id : dto.negociadoPorId) : null;
    if (origem && !negociadoPorId) negociadoPorId = actor.id;
    if (negociadoPorId && negociadoPorId !== actor.id) {
      if (!gestao) throw new ForbiddenException('Só a gestão pode indicar outra pessoa como responsável pela negociação.');
      const u = await this.prisma.user.findFirst({ where: { id: negociadoPorId, tenantId }, select: { id: true } });
      if (!u) throw new BadRequestException('Usuário não encontrado neste tenant');
    }
    if (origem) await this.criarOrigem(tenantId, origem); // uma origem digitada à mão vira opção da lista
    const base = { origemAtendimento: origem, negociadoPorId, origemAtendimentoEm: origem ? new Date() : null };
    // Já paga: o crédito muda na hora (negociou → manual para ela); sem origem, a atribuição é refeita pelo worker.
    const extra: Record<string, unknown> =
      inv.status === 'PAGA'
        ? origem && negociadoPorId ? { recuperadoOrigem: 'MANUAL', recuperadoPorId: negociadoPorId } : { atribuidoEm: null }
        : {};
    await this.prisma.invoice.update({ where: { id: invoiceId }, data: { ...base, ...extra } });
    await this.audit.record({
      tenantId, userId: actor.id, acao: 'invoice.origem', entidade: 'Invoice', entidadeId: invoiceId,
      antes: { origem: inv.origemAtendimento, negociadoPorId: inv.negociadoPorId }, depois: { origem, negociadoPorId },
    });
    return { ok: true, origem, negociadoPorId };
  }

  /**
   * Busca sob demanda o Pix/boleto/link de UMA fatura, na fonte certa:
   *  - Gateway: Pix copia-e-cola.
   *  - ERP (SGP...): 2ª via do título (Pix + boleto + link), como "Imprimir Pix".
   * Persiste o que achou e devolve os dados. Diferente do envio, aqui o erro do ERP
   * é propagado — o usuário clicou no botão e quer ver o motivo se falhar.
   */
  async buscarPagamento(tenantId: string, invoiceId: string) {
    const inv = await this.prisma.invoice.findFirst({ where: { id: invoiceId, tenantId } });
    if (!inv) throw new NotFoundException('Fatura não encontrada');

    if (inv.providerAccountId && inv.externalId) {
      if (!inv.pixCopiaCola) {
        try {
          const provider = await this.factory.forAccount(inv.providerAccountId, tenantId);
          const pix = provider.getPixCopiaCola ? await provider.getPixCopiaCola(inv.externalId) : null;
          if (pix) { await this.prisma.invoice.update({ where: { id: inv.id }, data: { pixCopiaCola: pix } }); inv.pixCopiaCola = pix; }
        } catch (e) {
          throw new BadRequestException(`Não foi possível buscar o Pix no gateway: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } else if (inv.sourceSystem && inv.sourceExternalId) {
      // Muitos ERPs (ex.: SGP) já mandam Pix/boleto na sincronização. A busca sob
      // demanda é um extra: se falhar (endpoint indisponível nesta instância) mas já
      // houver dados do sync, ignoramos o erro e devolvemos o que temos. Só erra se
      // não houver nada e a busca também falhar.
      const jaTem = !!(inv.pixCopiaCola || inv.boletoLinha || inv.boletoUrl || inv.linkPagamento);
      const connector = await this.connectors.forSystem(tenantId, inv.sourceSystem);
      try {
        const pag = connector?.fetchInvoicePayment ? await connector.fetchInvoicePayment(inv.sourceExternalId) : null;
        if (pag && (pag.pixCopiaCola || pag.boletoLinha || pag.boletoUrl || pag.linkPagamento)) {
          const data = {
            ...(pag.pixCopiaCola ? { pixCopiaCola: pag.pixCopiaCola } : {}),
            ...(pag.boletoLinha ? { boletoLinha: pag.boletoLinha } : {}),
            ...(pag.boletoUrl ? { boletoUrl: pag.boletoUrl } : {}),
            ...(pag.linkPagamento ? { linkPagamento: pag.linkPagamento } : {}),
          };
          await this.prisma.invoice.update({ where: { id: inv.id }, data });
          Object.assign(inv, data);
        } else if (!jaTem && !connector?.fetchInvoicePayment) {
          throw new BadRequestException(`Buscar 2ª via não está disponível para ${inv.sourceSystem}.`);
        }
      } catch (e) {
        if (e instanceof BadRequestException) throw e;
        if (!jaTem) throw new BadRequestException(`${inv.sourceSystem}: ${e instanceof Error ? e.message : String(e)}`);
        // Já tem dado do sync — o erro da 2ª via é irrelevante.
      }
    } else {
      throw new BadRequestException('Esta fatura não tem gateway nem origem de ERP para buscar Pix/boleto.');
    }

    return {
      pixCopiaCola: inv.pixCopiaCola ?? null,
      boletoLinha: inv.boletoLinha ?? null,
      boletoUrl: inv.boletoUrl ?? null,
      linkPagamento: inv.linkPagamento ?? null,
    };
  }

  async gerarCobranca(
    tenantId: string,
    invoiceId: string,
    accountId: string,
    metodo: ChargeMethod = 'PIX',
    splits?: SplitRuleInput[],
    origem = 'avulsa',
    actorId?: string,
  ) {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const flags = (tenant.featureFlags as Partial<Record<Feature, boolean>>) ?? undefined;
    if (!featureEnabled(tenant.plano as PlanTier, 'cobranca', flags)) {
      throw new ForbiddenException('Seu plano nao inclui geracao de cobranca. Faca upgrade para o Essencial ou superior.');
    }

    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, tenantId },
      include: { customer: true },
    });
    if (!invoice) throw new NotFoundException('Fatura nao encontrada');

    // Valida posse da conta de gateway pelo tenant (impede usar credenciais de outro tenant — IDOR).
    const account = await this.prisma.paymentProviderAccount.findFirst({ where: { id: accountId, tenantId } });
    if (!account) throw new NotFoundException('Conta de gateway nao encontrada');

    const provider = await this.factory.forAccount(accountId, tenantId);
    const result = await provider.createCharge({
      customer: {
        nome: invoice.customer.nome,
        doc: invoice.customer.doc,
        email: invoice.customer.email ?? undefined,
        telefone: invoice.customer.telefone ?? undefined,
      },
      valor: Number(invoice.valor),
      vencimento: invoice.vencimento,
      metodo,
      descricao: invoice.descricao ?? undefined,
      externalRef: invoice.id,
      splits,
    });

    const splitCalc = splits?.length ? computeSplit(Number(invoice.valor), splits) : undefined;

    const upd = await this.prisma.invoice.update({
      where: { id: invoice.id },
      data: {
        providerAccountId: accountId,
        provider: account.provider,
        externalId: result.externalId,
        metodo,
        pixCopiaCola: result.pixCopiaCola,
        boletoLinha: result.boletoLinha,
        boletoUrl: result.boletoUrl,
        linkPagamento: result.linkPagamento,
        splitConfig: splitCalc ? (splitCalc as unknown as object) : undefined,
        origem,
      },
    });
    await this.audit.record({
      tenantId, userId: actorId, acao: 'invoice.charge.generate', entidade: 'Invoice', entidadeId: invoice.id,
      depois: { provider: account.provider, accountId, metodo, valor: Number(invoice.valor), externalId: result.externalId, origem },
    });
    return upd;
  }

  /** Cria uma fatura avulsa para o cliente e, se accountId for informado, ja gera o Pix. */
  async criarFatura(
    tenantId: string,
    input: { customerId: string; valor: number; vencimento: string | Date; descricao?: string; accountId?: string; metodo?: ChargeMethod },
  ) {
    const customer = await this.prisma.customer.findFirst({ where: { id: input.customerId, tenantId } });
    if (!customer) throw new NotFoundException("Cliente nao encontrado");
    const valor = Number(input.valor);
    if (!(valor > 0)) throw new BadRequestException("Valor invalido");
    const vencimento = new Date(input.vencimento);
    if (isNaN(vencimento.getTime())) throw new BadRequestException("Vencimento invalido");

    const fatura = await this.prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        valor,
        vencimento,
        descricao: input.descricao || null,
        status: venceuAntesDeHoje(vencimento) ? "VENCIDA" : "PENDENTE",
        origem: "avulsa",
      },
    });

    if (input.accountId) {
      return this.gerarCobranca(tenantId, fatura.id, input.accountId, input.metodo ?? "PIX");
    }
    return fatura;
  }

  async gerarLote(
    tenantId: string,
    accountId: string,
    metodo: ChargeMethod = 'PIX',
    invoiceIds?: string[],
    splits?: SplitRuleInput[],
  ) {
    const where = invoiceIds?.length
      ? { tenantId, id: { in: invoiceIds } }
      : { tenantId, status: { in: ['PENDENTE', 'VENCIDA'] as InvoiceStatus[] }, gestaoCobranca: 'ATIVA' as const, externalId: null };

    const faturas = await this.prisma.invoice.findMany({ where, select: { id: true }, take: 500 });

    let ok = 0;
    const erros: string[] = [];
    for (const f of faturas) {
      try {
        await this.gerarCobranca(tenantId, f.id, accountId, metodo, splits, 'lote');
        ok++;
      } catch (e) {
        erros.push(`${f.id}: ${String(e)}`);
      }
    }
    return { total: faturas.length, geradas: ok, erros };
  }

  async setContestada(tenantId: string, invoiceId: string, contestada: boolean) {
    const inv = await this.prisma.invoice.findFirst({ where: { id: invoiceId, tenantId } });
    if (!inv) throw new NotFoundException('Fatura nao encontrada');
    return this.prisma.invoice.update({ where: { id: invoiceId }, data: { contestada } });
  }

  /**
   * Importa clientes e cobranças existentes de um gateway (ex.: Asaas) para o Recorrai.
   *
   * Por padrão traz só cobranças **a receber** (PENDENTE/VENCIDA) — cobranças já pagas
   * (e canceladas/estornadas) NÃO entram na sincronização geral. Para trazer as pagas de
   * um cliente específico, use `{ somentePagas: true, customerId }` (ação na tela do cliente).
   */
  /**
   * Sincroniza TODAS as fontes do tenant de uma vez — é o que o botão "Sincronizar"
   * chama (em Cobranças e Clientes). Traz clientes + cobranças novas:
   *  - Gateways (Asaas, Efí...): importa na hora, usando a janela padrão de cada
   *    conta (mesmo comportamento da importação automática diária). Os que não
   *    suportam importação (MP/Stripe) são pulados sem falhar.
   *  - ERPs (SGP/IXC...): dispara o sync em SEGUNDO PLANO (um ERP grande leva
   *    minutos e estouraria o timeout); a lista atualiza sozinha em seguida.
   * O erro de uma fonte não impede as demais.
   */
  /**
   * Dispara a sincronização de fontes em segundo plano. Em contas grandes ela leva
   * minutos e a requisição síncrona era cortada pelo proxy (o navegador mostrava
   * como erro de CORS). A tela acompanha por `statusSincronizacao`.
   */
  async iniciarSincronizacao(tenantId: string) {
    const atual = await this.syncJobs.ler(tenantId);
    if (SyncJobStore.rodando(atual)) return { iniciado: false, jaRodando: true, estado: atual };
    const iniciadoEm = new Date().toISOString();
    await this.syncJobs.gravar(tenantId, { emCurso: true, iniciadoEm });
    void this.sincronizarFontes(tenantId)
      .then((resultado) => this.syncJobs.gravar(tenantId, { emCurso: false, iniciadoEm, terminadoEm: new Date().toISOString(), resultado }))
      .catch((e) => {
        console.error('[sincronizarFontes] falhou:', e);
        return this.syncJobs.gravar(tenantId, {
          emCurso: false, iniciadoEm, terminadoEm: new Date().toISOString(),
          erro: 'Falha ao sincronizar. Tente novamente em instantes.',
        });
      })
      .catch(() => undefined);
    return { iniciado: true, jaRodando: false };
  }

  async statusSincronizacao(tenantId: string) {
    const estado = await this.syncJobs.ler(tenantId);
    if (!estado) return { emCurso: false };
    // Estado preso por queda do servidor não pode travar a tela para sempre.
    if (estado.emCurso && !SyncJobStore.rodando(estado)) {
      return { ...estado, emCurso: false, erro: 'A sincronização anterior foi interrompida. Tente novamente.' };
    }
    return estado;
  }

  async sincronizarFontes(tenantId: string) {
    const [contas, integracoes] = await Promise.all([
      this.prisma.paymentProviderAccount.findMany({
        where: { tenantId, ativo: true },
        select: { id: true, provider: true, importLookbackDays: true, apelido: true },
      }),
      this.prisma.sourceIntegration.findMany({
        where: { tenantId, ativo: true, sistema: { in: ['IXC', 'SGP', 'HUBSOFT', 'VOALLE', 'MKAUTH'] } },
        select: { id: true, sistema: true },
      }),
    ]);
    const total = { clientes: 0, clientesAtualizados: 0, faturas: 0, faturasAtualizadas: 0, falhas: 0 };
    const erros: string[] = [];
    let contasOk = 0;
    // "Asaas - Matriz". Com duas contas do mesmo gateway sem nome, o final do id diz qual.
    const semNome = (acc: (typeof contas)[number]) => !normalizarApelido(acc.provider, acc.apelido);
    const repetido = (acc: (typeof contas)[number]) => contas.filter((c) => c.provider === acc.provider && semNome(c)).length > 1;
    const rotulo = (acc: (typeof contas)[number]) =>
      repetido(acc) && semNome(acc) ? `${nomeGateway(acc)} (conta …${acc.id.slice(-6)})` : nomeGateway(acc);
    for (const acc of contas) {
      try {
        const r = await this.importarDoGateway(tenantId, acc.id, { lookbackDays: acc.importLookbackDays });
        total.clientes += r.clientes;
        total.clientesAtualizados += r.clientesAtualizados;
        total.faturas += r.faturas;
        total.faturasAtualizadas += r.faturasAtualizadas;
        total.falhas += r.falhas;
        if (r.falhas) erros.push(`${rotulo(acc)}: ${r.falhas} registro(s) não puderam ser gravados (detalhe no log do servidor)`);
        contasOk++;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // "não suporta importação" não é erro do usuário — só pula esse gateway.
        if (!/n[ãa]o suporta importa/i.test(msg)) erros.push(`${rotulo(acc)}: ${msg}`);
      }
    }
    // ERP em segundo plano — não trava a resposta.
    let erpIniciados = 0;
    for (const it of integracoes) {
      try {
        const r = await this.sync.iniciarSync(tenantId, it.id);
        if (r.iniciado || r.jaRodando) erpIniciados++;
      } catch (e) {
        erros.push(`${it.sistema}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { contas: contas.length, contasOk, erpIntegracoes: integracoes.length, erpIniciados, ...total, erros };
  }

  async importarDoGateway(
    tenantId: string,
    accountId: string,
    opts: { somentePagas?: boolean; incluirPagas?: boolean; customerId?: string; lookbackDays?: number | null } = {},
  ) {
    const { somentePagas = false, incluirPagas = false, customerId: escopoCustomerId } = opts;
    const account = await this.prisma.paymentProviderAccount.findFirst({ where: { id: accountId, tenantId } });
    if (!account) throw new NotFoundException("Conta de gateway nao encontrada");
    const provider = await this.factory.forAccount(accountId);
    if (!provider.supportsImport?.() || !provider.listCustomers || !provider.listPayments) {
      throw new BadRequestException("Este gateway ainda nao suporta importacao");
    }
    const lookbackDays = this.normalizarLookback(opts.lookbackDays !== undefined ? opts.lookbackDays : account.importLookbackDays);
    if (opts.lookbackDays !== undefined && !somentePagas && !escopoCustomerId) {
      await this.prisma.paymentProviderAccount.update({ where: { id: account.id }, data: { importLookbackDays: lookbackDays } });
    }

    // Filtro de status: só pagas / todas / apenas a receber (padrão).
    const statusPermitido = (s: string) => {
      if (somentePagas) return s === "PAGA";
      if (incluirPagas) return true;
      return s === "PENDENTE" || s === "VENCIDA";
    };

    const result = { clientes: 0, clientesAtualizados: 0, faturas: 0, faturasAtualizadas: 0, ativas: 0, legado: 0, ignorados: 0, falhas: 0 };
    // Um registro com problema não pode abortar a conta inteira: conta, loga o 1º e segue.
    const falhou = (onde: string, id: string, e: unknown) => {
      if (result.falhas++ === 0) console.error(`[importarDoGateway] ${onde} ${id} falhou:`, e);
    };
    const extToCustomerId = new Map<string, string>();

    try {
      if (escopoCustomerId) {
        // Escopo em um único cliente (ex.: sincronizar as pagas dele): não reimporta a base toda.
        const cust = await this.prisma.customer.findFirst({ where: { id: escopoCustomerId, tenantId } });
        if (!cust) throw new NotFoundException("Cliente nao encontrado");
        if (!cust.externalId) throw new BadRequestException("Este cliente nao tem vinculo com o gateway. Importe pelo gateway primeiro.");
        extToCustomerId.set(cust.externalId, cust.id);
      } else {
        const clientes = await provider.listCustomers();
        for (const c of clientes) {
          const doc = onlyDigits(c.doc);
          if (!doc) { result.ignorados++; continue; }
          try {
          const existing = await this.prisma.customer.findUnique({ where: { tenantId_doc: { tenantId, doc } } });
          const data = {
            nome: c.nome?.trim() || doc,
            email: c.email?.trim() || null,
            telefone: c.telefone || null,
            cidade: c.cidade != null ? String(c.cidade) : null,
            uf: c.uf != null ? String(c.uf).toUpperCase().slice(0, 2) : null,
            externalId: c.externalId,
          };
          if (existing) {
            const upd = await this.prisma.customer.update({ where: { id: existing.id }, data });
            extToCustomerId.set(c.externalId, upd.id);
            result.clientesAtualizados++;
          } else {
            const created = await this.prisma.customer.create({ data: { tenantId, doc, ...data } });
            extToCustomerId.set(c.externalId, created.id);
            result.clientes++;
          }
          } catch (e) { falhou('cliente', c.externalId, e); }
        }
      }

    // Meia-noite UTC de hoje (igual ao vencimento gravado), para não rebaixar
    // uma fatura já vencida a PENDENTE só porque o gateway ainda a reporta assim.
    const nAgora = new Date();
    const hojeUtc = new Date(Date.UTC(nAgora.getUTCFullYear(), nAgora.getUTCMonth(), nAgora.getUTCDate()));

    const pagamentos = await provider.listPayments();
    for (const p of pagamentos) {
      const customerId = extToCustomerId.get(p.customerExternalId);
      // Sem cliente correspondente (só conta como ignorado na sync geral, não na escopada).
      if (!customerId) { if (!escopoCustomerId) result.ignorados++; continue; }
      // Pula pelo status (ex.: pagas na sync geral).
      if (!statusPermitido(String(p.status))) continue;
      try {
      const existing = await this.prisma.invoice.findFirst({ where: { tenantId, provider: account.provider, externalId: p.externalId } });
      // Rolagem de multa (vale a data original) x remarcação de parcela futura (vale a nova).
      const vencimento = resolverVencimento({
        vencimento: p.vencimento,
        vencimentoOriginal: p.vencimentoOriginal,
        vencimentoLocal: existing?.vencimento ?? null,
        hoje: hojeUtc,
      });
      // Vencida pela data manda sobre o "pendente" do gateway.
      const status = String(p.status) === 'PENDENTE' && vencimento && new Date(vencimento) < hojeUtc ? 'VENCIDA' : p.status;
      const data = {
        valor: p.valor,
        vencimento,
        status: status as any,
        gestaoCobranca: somentePagas || status === 'PAGA' || this.dentroDaJanela(vencimento, lookbackDays) ? 'ATIVA' as const : 'LEGADO' as const,
        metodo: p.metodo,
        descricao: p.descricao || null,
        linkPagamento: p.linkPagamento || null,
        boletoUrl: p.boletoUrl || null,
        pixCopiaCola: p.pixCopiaCola || null,
        pagoEm: p.pagoEm || null,
        provider: account.provider,
        providerAccountId: account.id,
        externalId: p.externalId,
        origem: "import-gateway",
      };
      if (data.gestaoCobranca === 'ATIVA') result.ativas++;
      else result.legado++;
      if (existing) {
        await this.prisma.invoice.update({ where: { id: existing.id }, data });
        result.faturasAtualizadas++;
      } else {
        await this.prisma.invoice.create({ data: { tenantId, customerId, ...data } });
        result.faturas++;
      }
      } catch (e) { falhou('cobranca', p.externalId, e); }
    }
    return result;
    } catch (e: any) {
      const detail = e?.response?.data
        ? JSON.stringify(e.response.data)
        : e?.message || String(e);
      // Detalhe do upstream fica só no log do servidor; o cliente recebe mensagem genérica.
      console.error("[importarDoGateway] falhou:", detail, e?.stack);
      const msg = mensagemFalhaImportacao(e);
      throw new BadRequestException(msg.charAt(0).toUpperCase() + msg.slice(1));
    }
  }

  async previaImportacaoGateway(tenantId: string, accountId: string, lookbackDays?: number | null) {
    const account = await this.prisma.paymentProviderAccount.findFirst({ where: { id: accountId, tenantId } });
    if (!account) throw new NotFoundException('Conta de gateway nao encontrada');
    const provider = await this.factory.forAccount(accountId, tenantId);
    if (!provider.supportsImport?.() || !provider.listPayments) throw new BadRequestException('Este gateway ainda nao suporta importacao');
    const janela = this.normalizarLookback(lookbackDays !== undefined ? lookbackDays : account.importLookbackDays);
    const agora = new Date();
    const hoje = new Date(Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth(), agora.getUTCDate()));
    const pagamentos = (await provider.listPayments()).map((p) => ({
      ...p,
      vencimento: resolverVencimento({ vencimento: p.vencimento, vencimentoOriginal: p.vencimentoOriginal, hoje }),
    }));
    const abertas = pagamentos.filter((p) => p.status === 'PENDENTE' || p.status === 'VENCIDA');
    const ativas = abertas.filter((p) => this.dentroDaJanela(p.vencimento, janela));
    const legado = abertas.filter((p) => !this.dentroDaJanela(p.vencimento, janela));
    const soma = (rows: typeof abertas) => rows.reduce((total, p) => total + Number(p.valor), 0);
    return {
      lookbackDays: janela,
      total: { quantidade: abertas.length, valor: soma(abertas) },
      ativas: { quantidade: ativas.length, valor: soma(ativas) },
      legado: { quantidade: legado.length, valor: soma(legado) },
    };
  }

  private normalizarLookback(value: number | null | undefined): number | null {
    if (value === null) return null;
    const n = Number(value ?? 30);
    if (!Number.isInteger(n) || n < 0 || n > 3650) throw new BadRequestException('Janela de importacao invalida');
    return n;
  }

  private dentroDaJanela(vencimento: Date, lookbackDays: number | null): boolean {
    if (lookbackDays === null) return true;
    const agora = new Date();
    const limite = new Date(Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth(), agora.getUTCDate()));
    limite.setUTCDate(limite.getUTCDate() - lookbackDays);
    return new Date(vencimento) >= limite;
  }

  /**
   * Remove as cobranças PAGAS que vieram da importação de gateway (origem "import-gateway").
   * Não toca em cobranças geradas/manuais nem em pendentes/vencidas. As pagas podem ser
   * trazidas de volta por cliente via "Sincronizar pagas". Os disparos ligados a essas
   * faturas têm o vínculo anulado (invoiceId = null), preservando o histórico de envios.
   */
  async limparPagasImportadas(tenantId: string) {
    const r = await this.prisma.invoice.deleteMany({
      where: { tenantId, origem: "import-gateway", status: "PAGA" },
    });
    return { excluidas: r.count };
  }

  /** Monta o `where` das faturas a partir dos filtros — compartilhado por lista/resumo/export. */
  private buildInvoiceWhere(tenantId: string, filtros: InvoiceFiltros): Prisma.InvoiceWhereInput {
    const where: any = { tenantId };
    if (filtros.status) where.status = filtros.status;
    if (filtros.customerId) where.customerId = filtros.customerId;
    if (filtros.metodo) where.metodo = filtros.metodo;
    if (filtros.origem) where.origem = filtros.origem;
    if (filtros.geracao === 'gerada') where.externalId = { not: null };
    if (filtros.geracao === 'pendente') where.externalId = null;
    if (filtros.q) {
      const q = filtros.q.trim();
      const digitos = q.replace(/\D/g, '');
      // Só busca por doc quando há dígitos: `doc contains ""` casaria com todo
      // mundo e anularia o filtro por nome (ex.: buscar "mateus" trazia tudo).
      const alternativas: Prisma.CustomerWhereInput[] = [{ nome: { contains: q, mode: 'insensitive' } }];
      if (digitos) alternativas.push({ doc: { contains: digitos } });
      where.customer = { OR: alternativas };
    }
    if (filtros.etiqueta) {
      where.customer = { ...(where.customer ?? {}), tags: { has: filtros.etiqueta.toLowerCase() } };
    }
    // Cobrador da fatura: quem levou o crédito da recuperação (fatura paga e já
    // atribuída) ou, enquanto não há atribuição, o responsável atual pelo cliente.
    if (filtros.cobrador) {
      const and = (where.AND ??= []) as Prisma.InvoiceWhereInput[];
      if (filtros.cobrador === 'sem') {
        and.push({ recuperadoPorId: null, customer: { responsavelId: null } });
      } else {
        and.push({ OR: [
          { recuperadoPorId: filtros.cobrador },
          { recuperadoPorId: null, customer: { responsavelId: filtros.cobrador } },
        ] });
      }
    }
    const de = parseDateFilter(filtros.de);
    const ate = parseDateFilter(filtros.ate ? filtros.ate + 'T23:59:59' : undefined);
    // Busca por nome/documento ignora o período: procurar um cliente tem que achá-lo
    // em qualquer mês (senão o filtro padrão "Este mês" esconde faturas futuras/antigas).
    if ((de || ate) && !filtros.q) {
      where.vencimento = { ...(de ? { gte: de } : {}), ...(ate ? { lte: ate } : {}) };
    }
    const valorMin = parseNumberFilter(filtros.valorMin);
    const valorMax = parseNumberFilter(filtros.valorMax);
    if (valorMin !== undefined || valorMax !== undefined) {
      where.valor = { ...(valorMin !== undefined ? { gte: valorMin } : {}), ...(valorMax !== undefined ? { lte: valorMax } : {}) };
    }
    return where;
  }

  /** Página de faturas (paginação de servidor) + total do filtro. Ordena por valor/vencimento. */
  async listInvoices(tenantId: string, filtros: InvoiceFiltros = {}) {
    const where = this.buildInvoiceWhere(tenantId, filtros);
    const pageSize = Math.min(200, Math.max(1, Math.floor(Number(filtros.pageSize)) || 50));
    const page = Math.max(1, Math.floor(Number(filtros.page)) || 1);
    const campo = filtros.sortCampo === 'valor' ? 'valor' : 'vencimento';
    const dir = filtros.sortDir === 'desc' ? 'desc' : 'asc';
    const [items, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        // telefone/e-mail entram para marcar na linha quem não tem como ser
        // avisado — a cobrança aparecia normal e nunca saía mensagem nenhuma.
        include: {
          customer: { select: { nome: true, doc: true, telefone: true, email: true, responsavel: { select: { nome: true } } } },
          recuperadoPor: { select: { nome: true } },
        },
        // Desempate por id: ordenar só por valor/vencimento (não únicos) não é
        // determinístico entre páginas — o id estabiliza e evita pular/repetir.
        orderBy: [{ [campo]: dir }, { id: dir }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.invoice.count({ where }),
    ]);
    // `semContato`: sem telefone E sem e-mail = não recebe por canal nenhum.
    const comAviso = items.map((i) => {
      const c = i.customer as { telefone?: string | null; email?: string | null } | null;
      // paginaToken: sufixo da URL pública de pagamento (mesma do botão do WhatsApp) — para prévia na tela.
      return { ...i, semContato: !c?.telefone?.trim() && !c?.email?.trim(), paginaToken: assinarPagamento(i.id) };
    });
    return { items: comAviso, total, page, pageSize };
  }

  /** Resumo agregado sobre a base FILTRADA inteira (não só a página). */
  async resumoInvoices(tenantId: string, filtros: InvoiceFiltros = {}) {
    const where = this.buildInvoiceWhere(tenantId, filtros);
    // Início do dia (UTC), como no resto da plataforma — não o instante atual.
    const n = new Date();
    const limite30 = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() - 30));
    const [agg, porStatusRaw, clientes, critico, clientesPorStatusRaw, semContato] = await Promise.all([
      this.prisma.invoice.aggregate({ where, _sum: { valor: true }, _count: true }),
      this.prisma.invoice.groupBy({ by: ['status'], where, _sum: { valor: true }, _count: { _all: true } }),
      this.prisma.invoice.findMany({ where, select: { customerId: true }, distinct: ['customerId'] }),
      this.prisma.invoice.aggregate({ where: { AND: [where, { status: 'VENCIDA', vencimento: { lt: limite30 } }] }, _sum: { valor: true }, _count: true }),
      // Clientes distintos por status (uma linha por par status+cliente).
      this.prisma.invoice.groupBy({ by: ['status', 'customerId'], where }),
      // Em aberto de quem não tem NENHUM contato: essas cobranças nunca geram
      // mensagem, então ficariam paradas sem nenhum aviso na tela.
      this.prisma.invoice.aggregate({
        where: {
          AND: [
            where,
            { status: { in: ['PENDENTE', 'VENCIDA'] } },
            { customer: { AND: [{ OR: [{ telefone: null }, { telefone: '' }] }, { OR: [{ email: null }, { email: '' }] }] } },
          ],
        },
        _sum: { valor: true },
        _count: true,
      }),
    ]);
    const clientesPorStatus: Record<string, number> = {};
    for (const g of clientesPorStatusRaw) clientesPorStatus[g.status] = (clientesPorStatus[g.status] ?? 0) + 1;
    const porStatus: Record<string, { n: number; valor: number; clientes: number }> = {};
    let emAberto = 0;
    for (const g of porStatusRaw) {
      const valor = Number(g._sum.valor ?? 0);
      porStatus[g.status] = { n: g._count._all, valor, clientes: clientesPorStatus[g.status] ?? 0 };
      if (g.status === 'PENDENTE' || g.status === 'VENCIDA') emAberto += valor;
    }
    const total = agg._count;
    const soma = Number(agg._sum.valor ?? 0);
    return {
      total,
      soma,
      emAberto,
      ticketMedio: total ? soma / total : 0,
      clientesDistintos: clientes.length,
      critico: { n: critico._count, valor: Number(critico._sum.valor ?? 0) },
      // Em aberto que hoje NÃO gera cobrança nenhuma (cliente sem telefone e sem e-mail).
      semContato: { n: semContato._count, valor: Number(semContato._sum.valor ?? 0) },
      porStatus,
    };
  }

  /** Exportação da base filtrada inteira (limitada a um teto de segurança). */
  async exportInvoices(tenantId: string, filtros: InvoiceFiltros = {}) {
    const where = this.buildInvoiceWhere(tenantId, filtros);
    const CAP = 20000;
    // Busca CAP+1 para saber se REALMENTE truncou (exatamente CAP não é truncamento).
    const rows = await this.prisma.invoice.findMany({
      where,
      include: { customer: { select: { nome: true, doc: true, responsavel: { select: { nome: true } } } }, recuperadoPor: { select: { nome: true } } },
      orderBy: [{ vencimento: 'asc' }, { id: 'asc' }],
      take: CAP + 1,
    });
    const truncado = rows.length > CAP;
    return { items: truncado ? rows.slice(0, CAP) : rows, truncado };
  }

  /** Edita campos locais de uma fatura (nao altera a cobranca ja emitida no gateway). */
  async updateInvoice(
    tenantId: string,
    id: string,
    dto: { valor?: number; vencimento?: string; descricao?: string; status?: string },
    actorId?: string,
  ) {
    const inv = await this.prisma.invoice.findFirst({ where: { id, tenantId } });
    if (!inv) throw new NotFoundException('Fatura nao encontrada');
    const data: any = {};
    if (dto.valor != null) {
      const valor = Number(dto.valor);
      if (!(valor > 0)) throw new BadRequestException('Valor invalido');
      // Não permite alterar o valor depois que a cobrança já foi emitida no gateway
      // (evita divergência Recorrai × gateway).
      if (inv.externalId) throw new BadRequestException('Fatura ja emitida no gateway: valor nao pode ser alterado. Cancele e gere uma nova.');
      data.valor = valor;
    }
    if (dto.vencimento) data.vencimento = parseDateOrThrow(dto.vencimento, 'vencimento');
    if (dto.descricao !== undefined) data.descricao = dto.descricao || null;
    if (dto.status && dto.status !== inv.status) {
      // Valida a transição de estado (bloqueia CANCELADA→PAGA, PAGA→PENDENTE, etc.).
      if (!canTransition(inv.status, dto.status as InvoiceStatus)) {
        throw new BadRequestException(`Transicao de status invalida: ${inv.status} → ${dto.status}`);
      }
      data.status = dto.status;
    }
    const upd = await this.prisma.invoice.update({ where: { id }, data });
    await this.audit.record({
      tenantId, userId: actorId, acao: 'invoice.update', entidade: 'Invoice', entidadeId: id,
      antes: { status: inv.status, valor: Number(inv.valor) },
      depois: { status: upd.status, valor: Number(upd.valor) },
    });
    return upd;
  }

  /** Gera um arquivo .xlsx modelo para importacao de cobrancas. */
  modeloExcel() {
    const header = ['nome', 'cpfCnpj', 'email', 'telefone', 'plano', 'valor', 'vencimento', 'descricao'];
    const exemplos = [
      ['Joao da Silva', '39053344705', 'joao@email.com', '11987654321', 'Plano 300MB', '99,90', '2026-08-10', 'Mensalidade agosto'],
      ['Empresa XYZ LTDA', '11222333000181', 'financeiro@xyz.com', '4832165498', 'Dedicado', '499,00', '2026-08-05', 'Link dedicado'],
    ];
    const ws = XLSX.utils.aoa_to_sheet([header, ...exemplos]);
    ws['!cols'] = [{ wch: 22 }, { wch: 18 }, { wch: 24 }, { wch: 16 }, { wch: 16 }, { wch: 10 }, { wch: 14 }, { wch: 24 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'cobrancas');
    const buf: Buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    return {
      filename: 'modelo-cobrancas-recorra.xlsx',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      base64: buf.toString('base64'),
    };
  }

  /**
   * Remove/cancela uma fatura conforme o escopo:
   *  - 'recorra': apaga so o registro local (mantem a cobranca no gateway).
   *  - 'ambos':   cancela no gateway e apaga o registro local.
   *  - 'gateway': cancela no gateway e mantem o registro local (status CANCELADA).
   */
  async removeInvoice(tenantId: string, id: string, escopo: 'recorra' | 'ambos' | 'gateway' = 'recorra', actorId?: string) {
    const inv = await this.prisma.invoice.findFirst({ where: { id, tenantId } });
    if (!inv) throw new NotFoundException('Fatura nao encontrada');

    let gatewayMsg: string | undefined;
    const podeCancelarGateway = escopo !== 'recorra';
    if (podeCancelarGateway) {
      if (!inv.externalId || !inv.providerAccountId) {
        if (escopo === 'gateway') throw new BadRequestException('Esta fatura ainda nao foi gerada no gateway.');
        gatewayMsg = 'Fatura nao estava gerada no gateway; removida apenas no NX Cobranças.';
      } else {
        try {
          const provider = await this.factory.forAccount(inv.providerAccountId);
          await provider.cancelCharge(inv.externalId);
          gatewayMsg = 'Cobranca cancelada no gateway.';
        } catch (e: any) {
          const detail = e?.response?.data ? JSON.stringify(e.response.data) : e?.message || String(e);
          console.error('[removeInvoice] cancelamento no gateway falhou:', detail);
          throw new BadRequestException('Nao foi possivel cancelar a cobranca no gateway.');
        }
      }
    }

    if (escopo === 'gateway') {
      const upd = await this.prisma.invoice.update({
        where: { id },
        data: { status: 'CANCELADA', pixCopiaCola: null, boletoLinha: null, boletoUrl: null, linkPagamento: null },
      });
      await this.audit.record({
        tenantId, userId: actorId, acao: 'invoice.cancel', entidade: 'Invoice', entidadeId: id,
        antes: { status: inv.status }, depois: { status: 'CANCELADA', escopo },
      });
      return { ok: true, escopo, mantidoNoRecorra: true, invoice: upd, mensagem: gatewayMsg };
    }

    await this.prisma.invoice.delete({ where: { id } });
    await this.audit.record({
      tenantId, userId: actorId, acao: 'invoice.delete', entidade: 'Invoice', entidadeId: id,
      antes: { status: inv.status, valor: Number(inv.valor), escopo },
    });
    return { ok: true, escopo, mantidoNoRecorra: false, mensagem: gatewayMsg };
  }

  /**
   * Exclusão em massa. Por segurança, **só apaga o registro local (escopo
   * 'recorra')** — nunca cancela no gateway. Cancelar no gateway é irreversível
   * e afeta o cliente real, então é uma ação deliberada, feita uma a uma pelo
   * removeInvoice. Isso torna impossível cancelar dezenas de cobranças no
   * gateway por um clique de engano na limpeza em massa.
   *
   * Percorre uma a uma (em vez de deleteMany) para gerar auditoria por fatura.
   * Uma falha isolada não derruba o lote: entra em `erros` e as demais seguem.
   */
  /**
   * Marca em lote como CANCELADA (não exclui — preserva o histórico). Usado quando a
   * conciliação detecta que a cobrança sumiu do gateway (foi cancelada lá). Só afeta
   * as faturas em aberto (PENDENTE/VENCIDA) do tenant; limpa Pix/boleto.
   */
  async cancelarLote(tenantId: string, ids: string[]) {
    const alvo = [...new Set(ids)].filter(Boolean);
    if (!alvo.length) return { canceladas: 0 };
    const r = await this.prisma.invoice.updateMany({
      where: { id: { in: alvo }, tenantId, status: { in: ['PENDENTE', 'VENCIDA'] } },
      data: { status: 'CANCELADA', pixCopiaCola: null, boletoLinha: null, boletoUrl: null, linkPagamento: null },
    });
    // Segura mensagens ainda na fila dessas faturas — não faz sentido cobrar cancelada.
    if (r.count) {
      await this.prisma.messageDispatch.updateMany({
        where: { tenantId, invoiceId: { in: alvo }, status: 'FILA' },
        data: { status: 'IGNORADO', erro: 'Cobrança cancelada (sumiu do gateway)' },
      });
    }
    return { canceladas: r.count };
  }

  async removeMany(tenantId: string, ids: string[], actorId?: string) {
    const alvo = [...new Set(ids)].filter(Boolean);
    const out = { total: alvo.length, excluidas: 0, erros: [] as { id: string; erro: string }[] };
    for (const id of alvo) {
      try {
        await this.removeInvoice(tenantId, id, 'recorra', actorId);
        out.excluidas += 1;
      } catch (e) {
        out.erros.push({ id, erro: e instanceof Error ? e.message : String(e) });
      }
    }
    return out;
  }

  /**
   * Reavalia o status pela data: marca como VENCIDA as faturas PENDENTE do tenant
   * cujo vencimento já passou. Mesma regra do cron diário, mas sob demanda — para
   * o usuário não esperar a rotina automática. Borda em UTC (igual ao vencimento,
   * gravado à meia-noite UTC); vence hoje ainda conta como pendente.
   */
  async reavaliarStatus(tenantId: string) {
    const n = new Date();
    const hojeUtc = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()));
    let atualizadas = 0;

    // 1) PENDENTE que já passou do vencimento efetivo (com carência de fim de semana) → VENCIDA.
    const candidatas = await this.prisma.invoice.findMany({
      where: { tenantId, status: 'PENDENTE', vencimento: { lt: hojeUtc } },
      select: { id: true, vencimento: true },
    });
    const vencer = candidatas.filter((c) => venceuAntesDeHoje(c.vencimento, n)).map((c) => c.id);
    if (vencer.length) atualizadas += (await this.prisma.invoice.updateMany({ where: { id: { in: vencer } }, data: { status: 'VENCIDA' } })).count;

    // 2) Corrige as marcadas como VENCIDA cedo demais (venc. em fim de semana, ainda na
    // carência): volta para PENDENTE — assim bate com o gateway ("aguardando").
    const vencidas = await this.prisma.invoice.findMany({
      where: { tenantId, status: 'VENCIDA' },
      select: { id: true, vencimento: true },
    });
    const reverter = vencidas.filter((c) => !venceuAntesDeHoje(c.vencimento, n)).map((c) => c.id);
    if (reverter.length) atualizadas += (await this.prisma.invoice.updateMany({ where: { id: { in: reverter } }, data: { status: 'PENDENTE' } })).count;

    return { atualizadas };
  }
}
