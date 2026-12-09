import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Campaign, ChannelType, Customer, Prisma, RiskBand, SourceSystem } from '@prisma/client';
import { PrismaService } from '@/common/prisma/prisma.service';
import { DispatchService } from '@/modules/dunning/dispatch.service';
import { PaymentProviderFactory } from '@/modules/payments/payment-provider.factory';
import { ConnectorFactory } from '@/modules/connectors/connector.factory';
import { DispatchQueue } from '@/queue/dispatch-queue';
import { CidadeEnvioService } from '@/modules/channels/cidade-envio.service';
import { cidadeDesligada, contaDaCidade } from '@/modules/channels/cidade-envio';
import { parseDateFilter } from '@/common/util/parse';
import { channelChain } from '@/modules/dunning/fallback';
import { resolverBotoesParaEnvio, erroMapeamentoBotoes, BotaoMapeado } from '@/modules/channels/meta-graph';
import { assinarPagamento } from '@/modules/payments/pay-token';

/** WhatsApp só envia por template aprovado; texto livre sobra para SMS e e-mail. */
const WHATSAPP: ChannelType[] = ['WHATSAPP_CLOUD', 'NX_SYSTEMS', 'WHATSAPP_EVOLUTION', 'WHATSAPP_UAZAPI'];
export const exigeTemplate = (canal?: ChannelType | null) => !!canal && WHATSAPP.includes(canal);

/** Evita estourar o limite de parâmetros do Postgres em públicos grandes. */
function emLotes<T>(items: T[], tamanho = 2000): T[][] {
  const lotes: T[][] = [];
  for (let i = 0; i < items.length; i += tamanho) lotes.push(items.slice(i, i + tamanho));
  return lotes;
}

/**
 * Marcador em `excluirIds` que zera a base do público: quando presente, nenhum
 * cliente entra pelos filtros e só os `incluirIds` (adicionados manualmente)
 * recebem. Não é um id válido (cuid), então nunca colide com um cliente real.
 */
export const PUBLICO_VAZIO = '*';

/** Conjunto de filtros de público — compartilhado por prévia, campanha e segmento. */
export interface PublicoFiltros {
  filtroTodos?: boolean;
  filtroEtiqueta?: string | null;
  filtroValorMin?: number | null;
  filtroValorMax?: number | null;
  filtroFaixa?: RiskBand | null;
  filtroStatus?: string | null;
  filtroDiasAtraso?: number | null;
  filtroPlano?: string | null;
  filtroCidade?: string | null;
  incluirIds?: string[];
  excluirIds?: string[];
}

/**
 * Próxima execução de uma campanha recorrente (puro/testável).
 *  - UMA_VEZ: não recorre (null).
 *  - SEMPRE_ATIVA: reavalia todo dia (para pegar novos integrantes).
 *  - MENSAL: no dia escolhido (1..28), pulando para o próximo mês se já passou.
 */
export function proximaExecucao(agendamento: string, diaDoMes: number | null, now: Date): Date | null {
  if (agendamento === 'UMA_VEZ') return null;
  // "Sempre ativa": início do dia seguinte (00:00), para o cron diário (9h) do dia
  // seguinte sempre pegar — evita perder um dia quando ativada depois do horário do cron.
  if (agendamento === 'SEMPRE_ATIVA') return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0);
  const dia = diaDoMes && diaDoMes >= 1 && diaDoMes <= 28 ? diaDoMes : 1;
  let alvo = new Date(now.getFullYear(), now.getMonth(), dia, 9, 0, 0);
  if (alvo <= now) alvo = new Date(now.getFullYear(), now.getMonth() + 1, dia, 9, 0, 0);
  return alvo;
}

/** Canais que precisam de telefone no cadastro (WhatsApp e SMS). */
const EXIGE_TELEFONE: ChannelType[] = [...WHATSAPP, 'SMS'];
const CANAL_LABEL: Record<string, string> = {
  WHATSAPP_CLOUD: 'WhatsApp', WHATSAPP_EVOLUTION: 'WhatsApp', WHATSAPP_UAZAPI: 'WhatsApp',
  NX_SYSTEMS: 'WhatsApp', EMAIL: 'E-mail', SMS: 'SMS', HTTP_GENERIC: 'HTTP',
};

/**
 * Motivo de exclusão de um contato do envio, considerando o CONJUNTO de canais
 * (puro/testável). Regra: apto se houver ≥1 canal em que é alcançável E sem
 * opt-out. Espelha o executor (opt-out por passo na régua). null = participa.
 */
export function motivoExclusaoPublico(opts: {
  canais: ChannelType[]; optOut: Set<ChannelType>; telefone: string | null; email: string | null;
  temFaturaAberta: boolean; isLembrete: boolean;
}): string | null {
  const { canais, optOut, telefone, email, temFaturaAberta, isLembrete } = opts;
  if (isLembrete && !temFaturaAberta) return 'Sem fatura em aberto';
  const alcancavel = (canal: ChannelType) => (EXIGE_TELEFONE.includes(canal) ? !!telefone : canal === 'EMAIL' ? !!email : true);
  const alcancaveis = canais.filter(alcancavel);
  if (alcancaveis.length === 0) return canais.length > 1 ? 'Sem canal para alcançar (telefone/e-mail)' : (canais[0] === 'EMAIL' ? 'Sem e-mail cadastrado' : 'Sem telefone cadastrado');
  if (alcancaveis.every((canal) => optOut.has(canal))) return `Opt-out em ${[...new Set(alcancaveis.map((x) => CANAL_LABEL[x] ?? x))].join('/')}`;
  return null;
}

/**
 * Intervalo padrão entre mensagens de uma campanha. Disparar em rajada é o que
 * mais derruba número no WhatsApp; 20s espaça o suficiente sem arrastar demais.
 */
export const PADRAO_DELAY_SEGUNDOS = 20;

/** Valores aceitos no filtro de público por situação da cobrança. */
export const SITUACOES_PUBLICO = ['VENCIDA', 'VENCIDA_MES', 'PENDENTE', 'ABERTO', 'EM_DIA'] as const;

/** Primeiro instante do mês de `ref` (UTC), base do recorte "vencidas deste mês". */
function inicioDoMes(ref: Date): Date {
  return new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 1));
}

/**
 * Fragmento de `where` que filtra o cliente pela situação das cobranças dele.
 * Só considera faturas em gestão ATIVA (legado não conta para segmentação).
 *  - VENCIDA/PENDENTE: tem ao menos uma fatura naquela situação.
 *  - ABERTO: tem fatura pendente OU vencida.
 *  - EM_DIA: não tem nenhuma fatura em aberto.
 * Valor inválido/ausente → sem filtro.
 */
export function wherePorSituacao(valor?: string | null, ref: Date = new Date()): Prisma.CustomerWhereInput {
  const emAberto: Prisma.InvoiceWhereInput = { status: { in: ['PENDENTE', 'VENCIDA'] }, gestaoCobranca: 'ATIVA' };
  switch (valor) {
    case 'VENCIDA': return { invoices: { some: { status: 'VENCIDA', gestaoCobranca: 'ATIVA' } } };
    // Vencidas com vencimento dentro do mês corrente — recalculado a cada
    // execução, então numa campanha mensal o mês acompanha sozinho.
    case 'VENCIDA_MES': return { invoices: { some: { status: 'VENCIDA', gestaoCobranca: 'ATIVA', vencimento: { gte: inicioDoMes(ref) } } } };
    case 'PENDENTE': return { invoices: { some: { status: 'PENDENTE', gestaoCobranca: 'ATIVA' } } };
    case 'ABERTO': return { invoices: { some: emAberto } };
    case 'EM_DIA': return { invoices: { none: emAberto } };
    default: return {};
  }
}

/**
 * Quais faturas em aberto do cliente a campanha deve cobrar (puro/testável).
 *
 * O filtro de público escolhe QUEM entra (ex.: "quem tem fatura vencida"); sem
 * este recorte, o Lembrete mandaria uma mensagem para CADA fatura em aberto —
 * inclusive as que ainda nem venceram. Aqui o mesmo critério do público é
 * aplicado às faturas, para o cliente receber só o que ele pediu.
 *  - VENCIDA/PENDENTE: só as faturas naquela situação.
 *  - atraso mínimo (dias): só as vencidas há pelo menos N dias.
 *  - "Todos os contatos", ABERTO ou sem filtro: todas as em aberto.
 */
export function faturasDaCampanha<T extends { status: string; vencimento: Date }>(
  abertas: T[],
  opts: { filtroTodos?: boolean; filtroStatus?: string | null; filtroDiasAtraso?: number | null },
  ref: Date = new Date(),
): T[] {
  if (opts.filtroTodos) return abertas;
  if (opts.filtroDiasAtraso != null && opts.filtroDiasAtraso > 0) {
    const limite = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate() - opts.filtroDiasAtraso));
    return abertas.filter((i) => i.status === 'VENCIDA' && i.vencimento <= limite);
  }
  if (opts.filtroStatus === 'VENCIDA') return abertas.filter((i) => i.status === 'VENCIDA');
  if (opts.filtroStatus === 'VENCIDA_MES') {
    const desde = inicioDoMes(ref);
    return abertas.filter((i) => i.status === 'VENCIDA' && i.vencimento >= desde);
  }
  if (opts.filtroStatus === 'PENDENTE') return abertas.filter((i) => i.status === 'PENDENTE');
  return abertas;
}

export interface CampaignInput {
  nome: string;
  tipoEnvio: 'REGUA' | 'MENSAGEM' | 'LEMBRETE';
  ruleId?: string | null;
  mensagem?: string | null;
  emailAssunto?: string | null;
  canal?: ChannelType | null;
  channelAccountId?: string | null;
  templateNome?: string | null;
  templateParams?: string[];
  templateBotoes?: { index: number; subType: 'url' | 'copy_code'; token: string; urlBase?: string }[];
  escopoFatura?: 'TODAS' | 'PROXIMA';
  filtroTodos?: boolean;
  filtroEtiqueta?: string | null;
  filtroValorMin?: number | null;
  filtroValorMax?: number | null;
  filtroFaixa?: RiskBand | null;
  filtroStatus?: string | null;
  filtroDiasAtraso?: number | null;
  filtroPlano?: string | null;
  filtroCidade?: string | null;
  delaySegundos?: number;
  incluirIds?: string[];
  excluirIds?: string[];
  publicoDinamico?: boolean;
  agendamento?: 'UMA_VEZ' | 'MENSAL' | 'SEMPRE_ATIVA';
  diaDoMes?: number | null;
  agendadaPara?: string | Date | null; // ISO/data de início do envio único agendado
}

@Injectable()
export class CampaignsService {
  private readonly logger = new Logger(CampaignsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatch: DispatchService,
    private readonly factory: PaymentProviderFactory,
    private readonly connectors: ConnectorFactory,
    private readonly dispatchQueue: DispatchQueue,
    private readonly cidades: CidadeEnvioService,
  ) {}

  /** Conta entregues/fila/falha de uma run a partir do status ATUAL dos disparos. */
  private async resumoEntrega(runId: string) {
    const recipients = await this.prisma.campaignRecipient.findMany({ where: { runId }, select: { status: true, dispatchId: true } });
    const ids = recipients.map((r) => r.dispatchId).filter(Boolean) as string[];
    const dispatches = ids.length ? await this.prisma.messageDispatch.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } }) : [];
    const dmap = new Map(dispatches.map((d) => [d.id, d.status]));
    let enviados = 0, fila = 0, falha = 0;
    for (const r of recipients) {
      const st = (r.dispatchId ? dmap.get(r.dispatchId) : undefined) ?? r.status;
      if (st === 'ENVIADO' || st === 'ENTREGUE' || st === 'LIDO') enviados++;
      else if (st === 'FALHA' || st === 'IGNORADO') falha++;
      else fila++;
    }
    return { total: recipients.length, enviados, fila, falha };
  }

  async list(tenantId: string, filtros: { q?: string; status?: string; tipoEnvio?: string; ruleId?: string; agendamento?: string; de?: string; ate?: string; etiqueta?: string; canal?: string; arquivadas?: boolean } = {}) {
    // A campanha automática não aparece na lista comum — ela tem controle próprio.
    // Por padrão só as ativas; a aba "Arquivados" pede arquivadas=true.
    const where: any = { tenantId, automatico: false, arquivada: !!filtros.arquivadas };
    if (filtros.q) where.nome = { contains: filtros.q.trim(), mode: 'insensitive' };
    if (filtros.status) where.status = filtros.status;
    if (filtros.tipoEnvio) where.tipoEnvio = filtros.tipoEnvio;
    if (filtros.ruleId) where.ruleId = filtros.ruleId;
    if (filtros.agendamento) where.agendamento = filtros.agendamento;
    if (filtros.etiqueta) where.filtroEtiqueta = filtros.etiqueta.toLowerCase();
    if (filtros.canal) where.canal = filtros.canal;
    const de = parseDateFilter(filtros.de);
    const ate = parseDateFilter(filtros.ate ? filtros.ate + 'T23:59:59' : undefined);
    if (de || ate) {
      where.createdAt = { ...(de ? { gte: de } : {}), ...(ate ? { lte: ate } : {}) };
    }
    const campanhas = await this.prisma.campaign.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        rule: { select: { id: true, nome: true } },
        runs: { orderBy: { executadoEm: 'desc' }, take: 1 },
      },
    });
    return Promise.all(campanhas.map(async (c) => ({
      ...c,
      entrega: c.runs[0] ? await this.resumoEntrega(c.runs[0].id) : null,
    })));
  }

  // ---------- Cobrança automática (o motor diário, como campanha) ----------

  /**
   * Garante que exista a campanha "Cobrança automática" do tenant (uma só).
   * Provisão idempotente — cria ligada por padrão, então o comportamento é
   * idêntico ao de hoje. O disparo real continua no runForTenant (motor de régua);
   * esta campanha só serve para representá-lo e permitir ligar/pausar.
   */
  async garantirCampanhaAutomatica(tenantId: string) {
    const existente = await this.prisma.campaign.findFirst({ where: { tenantId, automatico: true } });
    if (existente) return existente;
    try {
      return await this.prisma.campaign.create({
        data: {
          tenantId, automatico: true, nome: 'Cobrança automática',
          tipoEnvio: 'REGUA', agendamento: 'SEMPRE_ATIVA', status: 'ATIVA', ativa: true,
          publicoDinamico: true, filtroTodos: true,
        },
      });
    } catch {
      // Corrida entre dois processos: o índice único garante 1 por tenant — relê.
      return this.prisma.campaign.findFirstOrThrow({ where: { tenantId, automatico: true } });
    }
  }

  getAutomatica(tenantId: string) {
    return this.garantirCampanhaAutomatica(tenantId);
  }

  async setStatusAutomatica(tenantId: string, status: 'ATIVA' | 'PAUSADA') {
    const auto = await this.garantirCampanhaAutomatica(tenantId);
    return this.prisma.campaign.update({ where: { id: auto.id }, data: { status, ativa: status === 'ATIVA' } });
  }

  async get(tenantId: string, id: string) {
    const c = await this.prisma.campaign.findFirst({
      where: { id, tenantId },
      include: { rule: { select: { id: true, nome: true } }, runs: { orderBy: { executadoEm: 'desc' } } },
    });
    if (!c) throw new NotFoundException('Campanha não encontrada');
    return c;
  }

  private dados(input: CampaignInput) {
    // Template no WhatsApp (Mensagem única e Lembrete); texto livre em SMS/e-mail.
    const comTemplate = (input.tipoEnvio === 'MENSAGEM' || input.tipoEnvio === 'LEMBRETE') && exigeTemplate(input.canal);
    // Botão de URL apontando para a URL do ERP: a Meta recusaria no envio. Barra aqui,
    // enquanto ainda dá para corrigir, em vez de só falhar no relatório do disparo.
    if (comTemplate && input.templateNome) {
      const erro = erroMapeamentoBotoes(input.templateBotoes);
      if (erro) throw new BadRequestException(erro);
    }
    return {
      nome: input.nome?.trim(),
      tipoEnvio: input.tipoEnvio,
      ruleId: input.tipoEnvio === 'REGUA' ? input.ruleId || null : null,
      mensagem: !comTemplate && (input.tipoEnvio === 'MENSAGEM' || input.tipoEnvio === 'LEMBRETE') ? input.mensagem || null : null,
      // Assunto só existe no e-mail; WhatsApp/SMS não têm.
      emailAssunto: input.canal === 'EMAIL' ? input.emailAssunto?.trim() || null : null,
      canal: input.canal || null,
      channelAccountId: input.channelAccountId || null,
      templateNome: comTemplate ? input.templateNome || null : null,
      templateParams: comTemplate && input.templateNome ? (input.templateParams ?? []) : [],
      templateBotoes: comTemplate && input.templateNome && input.templateBotoes?.length ? (input.templateBotoes as unknown as object) : undefined,
      escopoFatura: input.escopoFatura || 'TODAS',
      delaySegundos: input.delaySegundos != null ? Math.max(0, Math.min(600, Math.floor(input.delaySegundos))) : PADRAO_DELAY_SEGUNDOS,
      filtroTodos: !!input.filtroTodos,
      filtroEtiqueta: input.filtroEtiqueta || null,
      filtroValorMin: input.filtroValorMin ?? null,
      filtroValorMax: input.filtroValorMax ?? null,
      filtroFaixa: input.filtroFaixa || null,
      filtroStatus: SITUACOES_PUBLICO.includes(input.filtroStatus as never) ? input.filtroStatus : null,
      filtroDiasAtraso: input.filtroDiasAtraso != null && input.filtroDiasAtraso > 0 ? Math.floor(input.filtroDiasAtraso) : null,
      filtroPlano: input.filtroPlano?.trim() || null,
      filtroCidade: input.filtroCidade?.trim() || null,
      incluirIds: input.incluirIds ?? [],
      excluirIds: input.excluirIds ?? [],
      publicoDinamico: input.publicoDinamico ?? true,
      agendamento: input.agendamento || 'UMA_VEZ',
      diaDoMes: input.diaDoMes ?? null,
    };
  }

  /** Data de início agendada (só faz sentido em UMA_VEZ). Inválida/ausente → null. */
  private parseAgendada(agendamento: string, v?: string | Date | null): Date | null {
    if (agendamento !== 'UMA_VEZ' || !v) return null;
    const d = v instanceof Date ? v : new Date(v);
    return isNaN(d.getTime()) ? null : d;
  }

  /** Garante que a régua pertence ao tenant (evita vincular régua de outra empresa). */
  private async validarRegua(tenantId: string, tipoEnvio: string, ruleId?: string | null) {
    if (tipoEnvio !== 'REGUA') return;
    if (!ruleId) throw new BadRequestException('Selecione uma régua');
    const r = await this.prisma.dunningRule.findFirst({ where: { id: ruleId, tenantId }, select: { id: true } });
    if (!r) throw new BadRequestException('Régua inválida.');
  }

  /** Bloqueia edição/exclusão/pausa da campanha automática pelas rotas comuns. */
  private assertEditavel(camp: { automatico: boolean }) {
    if (camp.automatico) throw new BadRequestException('A cobrança automática não é editada por aqui — use ligar/pausar.');
  }

  async create(tenantId: string, input: CampaignInput) {
    if (!input.nome?.trim()) throw new BadRequestException('Nome é obrigatório');
    await this.validarRegua(tenantId, input.tipoEnvio, input.ruleId);
    this.validarConteudo(input);
    const dados = this.dados(input);
    const agendada = this.parseAgendada(dados.agendamento, input.agendadaPara);
    // Início agendado (UMA_VEZ): a campanha espera até a hora marcada e o cron dispara.
    const proxima = agendada ?? this.calcularProxima(dados.agendamento, dados.diaDoMes);
    return this.prisma.campaign.create({
      data: { tenantId, ...dados, agendadaPara: agendada, proximaExecucao: proxima, status: agendada ? 'AGENDADA' : 'RASCUNHO' },
    });
  }

  /** No WhatsApp exige template aprovado; nos demais canais, o texto da mensagem. */
  private validarConteudo(input: CampaignInput) {
    if (input.tipoEnvio !== 'MENSAGEM' && input.tipoEnvio !== 'LEMBRETE') return;
    if (exigeTemplate(input.canal)) {
      if (!input.templateNome?.trim()) throw new BadRequestException('No WhatsApp o envio exige um template aprovado — texto livre não é entregue. Escolha um template.');
      return;
    }
    if (!input.mensagem?.trim()) throw new BadRequestException('Escreva a mensagem');
    if (input.canal === 'EMAIL' && !input.emailAssunto?.trim()) throw new BadRequestException('Escreva o assunto do e-mail');
  }

  async update(tenantId: string, id: string, input: CampaignInput) {
    const atual = await this.get(tenantId, id);
    this.assertEditavel(atual);
    await this.validarRegua(tenantId, input.tipoEnvio, input.ruleId);
    this.validarConteudo(input);
    const dados = this.dados(input);
    const agendada = this.parseAgendada(dados.agendamento, input.agendadaPara);
    const proxima = agendada ?? this.calcularProxima(dados.agendamento, dados.diaDoMes);
    // Ligar/desligar o agendamento reflete no status; campanhas já disparadas ou
    // recorrentes mantêm o status atual.
    let status = atual.status;
    if (agendada) status = 'AGENDADA';
    else if (atual.status === 'AGENDADA') status = 'RASCUNHO';
    return this.prisma.campaign.update({ where: { id }, data: { ...dados, agendadaPara: agendada, proximaExecucao: proxima, status } });
  }

  async duplicar(tenantId: string, id: string) {
    const c = await this.get(tenantId, id);
    this.assertEditavel(c); // a campanha automática não é duplicável pelas rotas comuns
    return this.prisma.campaign.create({
      data: {
        tenantId,
        nome: `${c.nome} - Cópia`,
        tipoEnvio: c.tipoEnvio,
        ruleId: c.ruleId,
        mensagem: c.mensagem,
        emailAssunto: c.emailAssunto,
        canal: c.canal,
        channelAccountId: c.channelAccountId,
        templateNome: c.templateNome,
        templateParams: c.templateParams,
        templateBotoes: c.templateBotoes ?? undefined,
        escopoFatura: c.escopoFatura,
        delaySegundos: c.delaySegundos,
        filtroTodos: c.filtroTodos,
        filtroEtiqueta: c.filtroEtiqueta,
        filtroValorMin: c.filtroValorMin,
        filtroValorMax: c.filtroValorMax,
        filtroFaixa: c.filtroFaixa,
        filtroStatus: c.filtroStatus,
        filtroDiasAtraso: c.filtroDiasAtraso,
        filtroPlano: c.filtroPlano,
        filtroCidade: c.filtroCidade,
        incluirIds: c.incluirIds,
        excluirIds: c.excluirIds,
        publicoDinamico: c.publicoDinamico,
        agendamento: c.agendamento,
        diaDoMes: c.diaDoMes,
        // A cópia não herda o agendamento de início — o usuário reagenda se quiser.
        agendadaPara: null,
        status: 'RASCUNHO',
        proximaExecucao: this.calcularProxima(c.agendamento, c.diaDoMes),
      },
    });
  }

  async remove(tenantId: string, id: string) {
    const camp = await this.get(tenantId, id);
    this.assertEditavel(camp);
    // Campanha que já foi disparada (tem histórico) não pode ser excluída — só arquivada,
    // para o histórico de envios não sumir. Rascunho/nunca-enviada pode excluir.
    const jaEnviou = await this.prisma.campaignRun.count({ where: { campaignId: id } });
    if (jaEnviou > 0) {
      throw new BadRequestException('Esta campanha já foi enviada — não pode ser excluída, só arquivada (fica em "Arquivados").');
    }
    await this.prisma.campaign.delete({ where: { id } });
    return { ok: true };
  }

  async arquivar(tenantId: string, id: string, arquivada: boolean) {
    await this.get(tenantId, id); // valida posse
    return this.prisma.campaign.update({ where: { id }, data: { arquivada } });
  }

  async setStatus(tenantId: string, id: string, status: 'ATIVA' | 'PAUSADA') {
    const camp = await this.get(tenantId, id);
    this.assertEditavel(camp);
    if (status === 'PAUSADA') {
      return this.prisma.campaign.update({ where: { id }, data: { status: 'PAUSADA', ativa: false } });
    }
    // Retomar: campanha de envio único ainda agendada volta para AGENDADA (re-arma o
    // disparo na hora marcada); recorrente volta para ATIVA.
    const reagenda = camp.agendamento === 'UMA_VEZ' && !!camp.proximaExecucao && new Date(camp.proximaExecucao) > new Date();
    return this.prisma.campaign.update({ where: { id }, data: { status: reagenda ? 'AGENDADA' : 'ATIVA', ativa: !reagenda } });
  }

  private calcularProxima(agendamento: string, diaDoMes: number | null): Date | null {
    return proximaExecucao(agendamento, diaDoMes, new Date());
  }

  /** Resolve o público-alvo da campanha a partir dos filtros. */
  async resolverPublico(tenantId: string, camp: {
    filtroTodos: boolean; filtroEtiqueta: string | null; filtroValorMin: Prisma.Decimal | number | null;
    filtroValorMax: Prisma.Decimal | number | null; filtroFaixa: RiskBand | null; filtroStatus?: string | null;
    filtroDiasAtraso?: number | null; filtroPlano?: string | null; filtroCidade?: string | null;
    delaySegundos?: number;
  incluirIds?: string[]; excluirIds?: string[];
  }) {
    // "Desmarcar todos": o marcador PUBLICO_VAZIO em excluirIds zera a base — só os
    // contatos adicionados manualmente (incluirIds) recebem. Evita uma coluna nova no
    // schema e persiste no próprio String[] já existente.
    const excl = new Set(camp.excluirIds ?? []);
    const baseVazia = excl.has(PUBLICO_VAZIO);

    const where: Prisma.CustomerWhereInput = { tenantId, ativo: true };
    if (!camp.filtroTodos) {
      if (camp.filtroEtiqueta) where.tags = { has: camp.filtroEtiqueta.toLowerCase() };
      if (camp.filtroValorMin != null || camp.filtroValorMax != null) {
        where.valorPlano = {
          ...(camp.filtroValorMin != null ? { gte: Number(camp.filtroValorMin) } : {}),
          ...(camp.filtroValorMax != null ? { lte: Number(camp.filtroValorMax) } : {}),
        };
      }
      if (camp.filtroPlano) where.plano = { equals: camp.filtroPlano, mode: 'insensitive' };
      if (camp.filtroCidade) where.cidade = { equals: camp.filtroCidade, mode: 'insensitive' };
      // Dias de atraso implica fatura vencida há >= N dias e supera o filtro de
      // situação na condição de fatura (é o recorte mais específico de "em atraso").
      if (camp.filtroDiasAtraso != null && camp.filtroDiasAtraso > 0) {
        const n = new Date();
        const limite = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() - camp.filtroDiasAtraso));
        where.invoices = { some: { status: 'VENCIDA', gestaoCobranca: 'ATIVA', vencimento: { lte: limite } } };
      } else {
        const situacao = wherePorSituacao(camp.filtroStatus);
        if (situacao.invoices) where.invoices = situacao.invoices;
      }
      // Risco filtrado no banco pela faixa desnormalizada (sem pós-corte que quebrava a paginação).
      if (camp.filtroFaixa) where.faixaAtual = camp.filtroFaixa;
    }
    // Lê todo o público em páginas por cursor. Não pode haver `take` global aqui:
    // um corte silencioso faria campanhas grandes deixarem clientes aptos de fora.
    const customers: Customer[] = [];
    if (!baseVazia) {
      const PAGE_SIZE = 2000;
      let cursor: string | undefined;
      while (true) {
        const page = await this.prisma.customer.findMany({
          where,
          orderBy: { id: 'asc' },
          take: PAGE_SIZE,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        customers.push(...page);
        if (page.length < PAGE_SIZE) break;
        cursor = page[page.length - 1].id;
      }
    }
    // Remove os excluídos manualmente e adiciona os incluídos manualmente.
    let publico = customers.filter((c) => !excl.has(c.id));
    const jaTem = new Set(publico.map((c) => c.id));
    const faltantes = (camp.incluirIds ?? []).filter((id) => !jaTem.has(id) && !excl.has(id));
    if (faltantes.length) {
      // Include manual respeita `ativo` — não injeta cliente inativo por um id solto.
      const extras = await this.prisma.customer.findMany({ where: { tenantId, id: { in: faltantes }, ativo: true } });
      publico = [...publico, ...extras];
    }
    return publico;
  }

  /** Prévia de público a partir de filtros avulsos (sem salvar campanha). */
  async previaPublico(tenantId: string, f: PublicoFiltros) {
    const pub = await this.resolverPublico(tenantId, {
      filtroTodos: !!f.filtroTodos, filtroEtiqueta: f.filtroEtiqueta || null,
      filtroValorMin: f.filtroValorMin ?? null, filtroValorMax: f.filtroValorMax ?? null, filtroFaixa: f.filtroFaixa || null,
      filtroStatus: f.filtroStatus || null, filtroDiasAtraso: f.filtroDiasAtraso ?? null, filtroPlano: f.filtroPlano || null, filtroCidade: f.filtroCidade || null,
      incluirIds: f.incluirIds ?? [], excluirIds: f.excluirIds ?? [],
    });
    return { total: pub.length, contatos: pub.slice(0, 2000).map((c) => ({ id: c.id, nome: c.nome, doc: c.doc })) };
  }

  async previewPublico(tenantId: string, id: string) {
    const camp = await this.get(tenantId, id);
    const pub = await this.resolverPublico(tenantId, camp);
    return { total: pub.length, amostra: pub.slice(0, 10).map((c) => ({ nome: c.nome, doc: c.doc })) };
  }

  // ---------- Segmentos salvos (audiências reutilizáveis) ----------

  private limparFiltros(f: PublicoFiltros): Prisma.InputJsonValue {
    return {
      filtroTodos: !!f.filtroTodos,
      filtroEtiqueta: f.filtroEtiqueta || null,
      filtroFaixa: f.filtroFaixa || null,
      filtroStatus: f.filtroStatus || null,
      filtroValorMin: f.filtroValorMin ?? null,
      filtroValorMax: f.filtroValorMax ?? null,
      filtroDiasAtraso: f.filtroDiasAtraso ?? null,
      filtroPlano: f.filtroPlano || null,
      filtroCidade: f.filtroCidade || null,
    };
  }

  listarSegmentos(tenantId: string) {
    return this.prisma.audienceSegment.findMany({ where: { tenantId }, orderBy: { nome: 'asc' } });
  }

  async criarSegmento(tenantId: string, nome: string, filtros: PublicoFiltros) {
    const n = nome?.trim();
    if (!n) throw new BadRequestException('Nome do segmento é obrigatório');
    return this.prisma.audienceSegment.upsert({
      where: { tenantId_nome: { tenantId, nome: n } },
      create: { tenantId, nome: n, filtros: this.limparFiltros(filtros ?? {}) },
      update: { filtros: this.limparFiltros(filtros ?? {}) },
    });
  }

  async excluirSegmento(tenantId: string, id: string) {
    await this.prisma.audienceSegment.deleteMany({ where: { id, tenantId } });
    return { ok: true };
  }

  /** "Ver participantes" de uma campanha JÁ salva — usado na revisão antes de disparar. */
  async participantesCampanha(tenantId: string, id: string) {
    const camp = await this.prisma.campaign.findFirst({
      where: { id, tenantId },
      include: { rule: { include: { steps: { where: { ativo: true }, select: { canal: true, canaisFallback: true } } } } },
    });
    if (!camp) throw new NotFoundException('Campanha não encontrada');
    // Na Régua os canais reais são os dos passos + seus fallbacks; nos demais, o canal único.
    const canais = camp.tipoEnvio === 'REGUA' && camp.rule
      ? [...new Set(camp.rule.steps.flatMap((s) => [s.canal, ...(s.canaisFallback ?? [])]))]
      : camp.canal ? [camp.canal] : undefined;
    return this.participantesPreview(tenantId, {
      filtroTodos: camp.filtroTodos, filtroEtiqueta: camp.filtroEtiqueta,
      filtroValorMin: camp.filtroValorMin != null ? Number(camp.filtroValorMin) : null,
      filtroValorMax: camp.filtroValorMax != null ? Number(camp.filtroValorMax) : null,
      filtroFaixa: camp.filtroFaixa, filtroStatus: camp.filtroStatus,
      filtroDiasAtraso: camp.filtroDiasAtraso, filtroPlano: camp.filtroPlano, filtroCidade: camp.filtroCidade,
      incluirIds: camp.incluirIds, excluirIds: camp.excluirIds,
      tipoEnvio: camp.tipoEnvio, canal: camp.canal, canais,
    });
  }

  /**
   * "Ver participantes" detalhado: para os filtros dados, separa quem VAI receber
   * de quem seria PULADO e por quê (opt-out, sem canal, sem fatura em aberto) —
   * espelhando a mesma lógica de skip do `executar`, para a prévia ser honesta.
   * Anexa a cada participante situação/valor em aberto, risco e o motivo da entrada.
   * Tudo em consultas em lote (independe do tamanho do público).
   */
  async participantesPreview(tenantId: string, f: PublicoFiltros & { tipoEnvio?: string; canal?: ChannelType | null; canais?: ChannelType[] }) {
    const customers = await this.resolverPublico(tenantId, {
      filtroTodos: !!f.filtroTodos, filtroEtiqueta: f.filtroEtiqueta || null,
      filtroValorMin: f.filtroValorMin ?? null, filtroValorMax: f.filtroValorMax ?? null,
      filtroFaixa: f.filtroFaixa || null, filtroStatus: f.filtroStatus || null,
      filtroDiasAtraso: f.filtroDiasAtraso ?? null, filtroPlano: f.filtroPlano || null, filtroCidade: f.filtroCidade || null,
      incluirIds: f.incluirIds ?? [], excluirIds: f.excluirIds ?? [],
    });
    const ids = customers.map((c) => c.id);
    // Conjunto de canais que a campanha usará: na Régua, os canais dos passos;
    // nos demais, o canal único. Um contato é apto se houver AO MENOS UM canal
    // em que ele é alcançável e não deu opt-out — espelhando o executor por passo.
    const canais = (f.canais?.length ? f.canais : [(f.canal ?? 'WHATSAPP_CLOUD')]) as ChannelType[];

    const invs: { customerId: string; valor: Prisma.Decimal; status: string; vencimento: Date }[] = [];
    const scores: { customerId: string; faixa: RiskBand }[] = [];
    const optouts: { customerId: string; canal: ChannelType }[] = [];
    for (const lote of emLotes(ids)) {
      const [i, s, o] = await Promise.all([
        this.prisma.invoice.findMany({ where: { tenantId, customerId: { in: lote }, status: { in: ['PENDENTE', 'VENCIDA'] }, gestaoCobranca: 'ATIVA' }, select: { customerId: true, valor: true, status: true, vencimento: true } }),
        this.prisma.riskScore.findMany({ where: { tenantId, customerId: { in: lote } }, orderBy: { calculadoEm: 'desc' }, select: { customerId: true, faixa: true } }),
        this.prisma.consent.findMany({ where: { customerId: { in: lote }, canal: { in: canais }, status: 'REVOGADO' }, select: { customerId: true, canal: true } }),
      ]);
      invs.push(...i); scores.push(...s); optouts.push(...o);
    }

    // Mesma regra do executor: só conta as faturas que a campanha vai realmente
    // cobrar, para o "em aberto" da prévia não inflar com faturas fora do filtro.
    const abertoBy = new Map<string, { valor: number; vencida: number }>();
    for (const i of faturasDaCampanha(invs, f)) {
      const a = abertoBy.get(i.customerId) ?? { valor: 0, vencida: 0 };
      a.valor += Number(i.valor);
      if (i.status === 'VENCIDA') a.vencida += 1;
      abertoBy.set(i.customerId, a);
    }
    const faixaBy = new Map<string, RiskBand>();
    for (const s of scores) if (!faixaBy.has(s.customerId)) faixaBy.set(s.customerId, s.faixa);
    const optBy = new Map<string, Set<ChannelType>>();
    for (const o of optouts) { const s = optBy.get(o.customerId) ?? new Set<ChannelType>(); s.add(o.canal); optBy.set(o.customerId, s); }
    const manualSet = new Set(f.incluirIds ?? []);

    const participantes: { id: string; nome: string; doc: string; situacao: string | null; valorAberto: number; faixa: RiskBand | null; motivo: string }[] = [];
    const excluidos: { id: string; nome: string; doc: string; motivo: string }[] = [];
    for (const c of customers) {
      const ab = abertoBy.get(c.id);
      const motivoExcl = motivoExclusaoPublico({
        canais, optOut: optBy.get(c.id) ?? new Set<ChannelType>(),
        telefone: c.telefone, email: c.email, temFaturaAberta: !!ab, isLembrete: f.tipoEnvio === 'LEMBRETE',
      });

      if (motivoExcl) {
        excluidos.push({ id: c.id, nome: c.nome, doc: c.doc, motivo: motivoExcl });
      } else {
        participantes.push({
          id: c.id, nome: c.nome, doc: c.doc,
          situacao: ab ? (ab.vencida > 0 ? 'VENCIDA' : 'PENDENTE') : null,
          valorAberto: ab?.valor ?? 0,
          faixa: faixaBy.get(c.id) ?? null,
          motivo: manualSet.has(c.id) ? 'Adicionado manualmente' : 'Atende aos filtros',
        });
      }
    }
    const CAP = 300;
    return {
      resumo: { participantes: participantes.length, excluidos: excluidos.length, valorAberto: participantes.reduce((s, p) => s + p.valorAberto, 0), participantesTruncados: participantes.length > CAP, excluidosTruncados: excluidos.length > CAP, limiteExibicao: CAP },
      participantes: participantes.slice(0, CAP),
      excluidos: excluidos.slice(0, CAP),
    };
  }

  /** Busca o Pix copia-e-cola no gateway se a fatura ainda não tiver (ex.: importada). */
  /** Tokens dos botões dinâmicos (ex.: "{{pix}}", "{{boleto}}") — entram no gatilho de busca de pagamento. */
  private tokensBotoes(mapa: unknown): string {
    return Array.isArray(mapa) ? (mapa as { token?: string }[]).map((b) => b?.token ?? '').join(' ') : '';
  }

  /**
   * Garante que a fatura tenha os dados de pagamento que o texto/botões exigem
   * ({{pix}}, {{boleto}}, {{link}}), buscando sob demanda na fonte certa:
   *  - Gateway (Asaas/MP/...): busca o Pix copia-e-cola.
   *  - ERP (SGP, IXC...): busca a 2ª via do título (Pix + boleto), como "Imprimir Pix".
   * Persiste o que achou e devolve a fatura já preenchida. Nunca lança: se falhar,
   * segue sem o dado e o disparo falha depois com motivo claro.
   */
  private async garantirDadosPagamento<T extends {
    id: string; pixCopiaCola?: string | null; boletoLinha?: string | null; boletoUrl?: string | null;
    externalId?: string | null; providerAccountId?: string | null;
    sourceSystem?: SourceSystem | null; sourceExternalId?: string | null;
  }>(inv: T | null, tenantId: string, texto: string): Promise<T | null> {
    if (!inv) return inv;
    const precisaPix = /\{\{\s*pix\s*\}\}/i.test(texto);
    const precisaBoleto = /\{\{\s*(boleto|link|linkpagamento|pagamento)\s*\}\}/i.test(texto);

    // Gateway: só o Pix é buscável sob demanda (boleto/link já vêm na criação da cobrança).
    if (inv.providerAccountId && inv.externalId) {
      if (!precisaPix || inv.pixCopiaCola) return inv;
      try {
        const provider = await this.factory.forAccount(inv.providerAccountId);
        const pix = provider.getPixCopiaCola ? await provider.getPixCopiaCola(inv.externalId) : null;
        if (pix) {
          await this.prisma.invoice.update({ where: { id: inv.id }, data: { pixCopiaCola: pix } });
          return { ...inv, pixCopiaCola: pix };
        }
      } catch { /* mantém sem pix */ }
      return inv;
    }

    // ERP: 2ª via do título traz Pix + boleto juntos.
    const faltaPix = precisaPix && !inv.pixCopiaCola;
    const faltaBoleto = precisaBoleto && !inv.boletoUrl && !inv.boletoLinha;
    if (inv.sourceSystem && inv.sourceExternalId && (faltaPix || faltaBoleto)) {
      try {
        const connector = await this.connectors.forSystem(tenantId, inv.sourceSystem);
        const pag = connector?.fetchInvoicePayment ? await connector.fetchInvoicePayment(inv.sourceExternalId) : null;
        if (pag && (pag.pixCopiaCola || pag.boletoLinha || pag.boletoUrl || pag.linkPagamento)) {
          const data = {
            ...(pag.pixCopiaCola ? { pixCopiaCola: pag.pixCopiaCola } : {}),
            ...(pag.boletoLinha ? { boletoLinha: pag.boletoLinha } : {}),
            ...(pag.boletoUrl ? { boletoUrl: pag.boletoUrl } : {}),
            ...(pag.linkPagamento ? { linkPagamento: pag.linkPagamento } : {}),
          };
          await this.prisma.invoice.update({ where: { id: inv.id }, data });
          return { ...inv, ...data };
        }
      } catch (e) {
        this.logger.warn(`2a via ${inv.sourceSystem} falhou (titulo ${inv.sourceExternalId}): ${String(e)}`);
      }
    }
    return inv;
  }

  private render(txt: string | null | undefined, c: { nome: string; doc?: string | null }, inv?: { id?: string; valor: any; vencimento: Date; pixCopiaCola?: string | null; boletoUrl?: string | null; boletoLinha?: string | null; linkPagamento?: string | null } | null): string {
    const valor = inv ? Number(inv.valor).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : '';
    // Vencimento é data-calendário à meia-noite UTC: formata em UTC para não
    // exibir um dia a menos (UTC-3 voltaria para 21h do dia anterior).
    const venc = inv ? new Date(inv.vencimento).toLocaleDateString('pt-BR', { timeZone: 'UTC' }) : '';
    return (txt || '')
      .replace(/\{\{\s*nome\s*\}\}/gi, c.nome)
      .replace(/\{\{\s*documento\s*\}\}/gi, c.doc || '')
      .replace(/\{\{\s*valor\s*\}\}/gi, valor)
      .replace(/\{\{\s*vencimento\s*\}\}/gi, venc)
      .replace(/\{\{\s*pix\s*\}\}/gi, inv?.pixCopiaCola || '')
      .replace(/\{\{\s*boleto\s*\}\}/gi, inv?.boletoUrl || inv?.boletoLinha || '')
      // Token da página de pagamento da Recorrai (sufixo do botão de URL fixo).
      .replace(/\{\{\s*pagina\s*\}\}/gi, inv?.id ? assinarPagamento(inv.id) : '')
      // No SGP/boleto o link do boleto é o próprio link de pagamento — usa como fallback.
      .replace(/\{\{\s*(link|linkpagamento|pagamento)\s*\}\}/gi, inv?.linkPagamento || inv?.boletoUrl || '');
  }

  /** Resolve o mapeamento de botões dinâmicos (link/pix) para este cliente/fatura. */
  private resolverBotoes(mapa: unknown, cliente: { nome: string; doc?: string | null }, inv: unknown): object | undefined {
    const resolvidos = resolverBotoesParaEnvio(mapa as BotaoMapeado[] | null, (tok) => this.render(tok, cliente, inv as never));
    return resolvidos.length ? (resolvidos as unknown as object) : undefined;
  }

  private temVariavelFatura(txt?: string | null): boolean {
    return /\{\{\s*(valor|vencimento|pix|boleto|link|linkpagamento|pagamento|pagina)\s*\}\}/i.test(txt || '');
  }

  /**
   * Público de uma execução. Quando o público é FIXO (`publicoDinamico=false`),
   * congela a lista reusando os destinatários da 1ª run — assim execuções futuras
   * atingem exatamente os mesmos contatos. Só considera clientes ativos.
   */
  private async resolverPublicoExecucao(tenantId: string, camp: Campaign) {
    if (camp.publicoDinamico === false) {
      const primeira = await this.prisma.campaignRun.findFirst({ where: { campaignId: camp.id }, orderBy: { executadoEm: 'asc' }, select: { id: true } });
      if (primeira) {
        const recs = await this.prisma.campaignRecipient.findMany({ where: { runId: primeira.id }, select: { customerId: true } });
        const ids = [...new Set(recs.map((r) => r.customerId))];
        return ids.length ? this.prisma.customer.findMany({ where: { tenantId, id: { in: ids }, ativo: true } }) : [];
      }
    }
    return this.resolverPublico(tenantId, camp);
  }

  /** Canais que a campanha usará (na Régua: os dos passos + seus fallbacks). */
  private canaisDaCampanha(camp: Campaign & { rule?: { steps: { canal: ChannelType; canaisFallback: ChannelType[] }[] } | null }): ChannelType[] {
    if (camp.tipoEnvio === 'REGUA' && camp.rule) {
      const set = new Set<ChannelType>();
      for (const s of camp.rule.steps) { set.add(s.canal); (s.canaisFallback ?? []).forEach((c) => set.add(c)); }
      return [...set];
    }
    return camp.canal ? [camp.canal] : ['WHATSAPP_CLOUD'];
  }

  /**
   * Filtra o público deixando só os APTOS a receber, usando a MESMA regra da
   * prévia (motivoExclusaoPublico): alcançável em ≥1 canal + sem opt-out em todos;
   * LEMBRETE exige fatura em aberto. Assim prévia e executor não divergem.
   */
  private async filtrarAptos<T extends { id: string; telefone: string | null; email: string | null }>(
    tenantId: string, customers: T[], tipoEnvio: string, canais: ChannelType[],
  ): Promise<T[]> {
    if (!customers.length) return [];
    const cs = canais.length ? canais : (['WHATSAPP_CLOUD'] as ChannelType[]);
    const isLembrete = tipoEnvio === 'LEMBRETE';
    const invs: { customerId: string }[] = [];
    const optouts: { customerId: string; canal: ChannelType }[] = [];
    for (const lote of emLotes(customers.map((c) => c.id))) {
      const [i, o] = await Promise.all([
        isLembrete
          ? this.prisma.invoice.findMany({ where: { tenantId, customerId: { in: lote }, status: { in: ['PENDENTE', 'VENCIDA'] }, gestaoCobranca: 'ATIVA' }, select: { customerId: true } })
          : Promise.resolve([] as { customerId: string }[]),
        this.prisma.consent.findMany({ where: { customerId: { in: lote }, canal: { in: cs }, status: 'REVOGADO' }, select: { customerId: true, canal: true } }),
      ]);
      invs.push(...i); optouts.push(...o);
    }
    const temFatura = new Set(invs.map((i) => i.customerId));
    const optBy = new Map<string, Set<ChannelType>>();
    for (const o of optouts) { const s = optBy.get(o.customerId) ?? new Set<ChannelType>(); s.add(o.canal); optBy.set(o.customerId, s); }
    return customers.filter((c) => !motivoExclusaoPublico({ canais: cs, optOut: optBy.get(c.id) ?? new Set<ChannelType>(), telefone: c.telefone, email: c.email, temFaturaAberta: temFatura.has(c.id), isLembrete }));
  }

  /** Executa a campanha: cria a run, os destinatários e os disparos. */
  async executar(tenantId: string, id: string, auto = false) {
    const camp = await this.prisma.campaign.findFirst({ where: { id, tenantId }, include: { rule: { include: { steps: { where: { ativo: true }, orderBy: { ordem: 'asc' } } } } } });
    if (!camp) throw new NotFoundException('Campanha não encontrada');
    if (camp.automatico) throw new BadRequestException('A cobrança automática roda sozinha todo dia — use ligar/pausar em vez de disparar.');
    // Campanha "uma vez" dispara uma única vez. Para reenviar, o cliente duplica e dispara a cópia.
    if (camp.agendamento === 'UMA_VEZ') {
      const jaRodou = await this.prisma.campaignRun.findFirst({ where: { campaignId: camp.id, tenantId }, select: { id: true } });
      if (jaRodou) throw new BadRequestException('Esta campanha é de envio único e já foi disparada. Duplique-a para enviar de novo.');
    }
    let publico = await this.resolverPublicoExecucao(tenantId, camp);
    // Só os APTOS a receber (mesma regra da prévia) — evita enfileirar disparos que
    // o worker só ignoraria (sem canal/opt-out) e desalinhar prévia × envio real.
    publico = await this.filtrarAptos(tenantId, publico, camp.tipoEnvio, this.canaisDaCampanha(camp));
    // Disparos por cidade: tira quem é de cidade com disparos desligados; o número sai pela cidade (abaixo).
    const rotaCidade = await this.cidades.contexto(tenantId, { semCache: true });
    publico = publico.filter((c) => !cidadeDesligada(rotaCidade, c.cidade));
    // "Sempre ativa": envia só para quem ainda NÃO foi de fato atendido nesta campanha.
    // Dedupe pelo DISPARO efetivo (não pelo recipient): quem só teve FALHA/IGNORADO
    // volta a ser tentado quando o cadastro for corrigido.
    if (camp.agendamento === 'SEMPRE_ATIVA') {
      const atendidos = await this.prisma.messageDispatch.findMany({
        where: { tenantId, campaignId: camp.id, status: { notIn: ['FALHA', 'IGNORADO'] } },
        select: { customerId: true },
      });
      const set = new Set(atendidos.map((r) => r.customerId));
      publico = publico.filter((c) => !set.has(c.id));
    }
    // Público APTO vazio: no cron (auto) apenas reagenda e sai; no disparo manual, recusa.
    if (publico.length === 0) {
      if (auto) {
        await this.prisma.campaign.update({ where: { id: camp.id }, data: { proximaExecucao: this.calcularProxima(camp.agendamento, camp.diaDoMes) } });
        return { runId: null, total: 0, enviados: 0, falhas: 0, semPublico: true };
      }
      throw new BadRequestException('Nenhum contato apto no público — ajuste os filtros antes de disparar.');
    }

    const run = await this.prisma.campaignRun.create({ data: { campaignId: camp.id, tenantId, totalContatos: publico.length } });
    let enviados = 0;
    let falhas = 0;
    const imediatos: string[] = [];

    let ignorados = 0;
    const canalCampanha = camp.canal ?? 'WHATSAPP_CLOUD';
    for (const cliente of publico) {
      try {
        // Número da cidade do cliente passa por cima do número da campanha (só WhatsApp).
        const contaCidade = contaDaCidade(rotaCidade, cliente.cidade, canalCampanha);
        // Opt-out (LGPD): para LEMBRETE/MENSAGEM checa o canal único da campanha.
        // Na RÉGUA cada passo tem seu canal, então o opt-out é checado por passo (abaixo).
        if (camp.tipoEnvio !== 'REGUA' && await this.optOut(cliente.id, canalCampanha)) { ignorados++; continue; }
        if (camp.tipoEnvio === 'LEMBRETE') {
          // Puxa as faturas em aberto do cliente e injeta o Pix/boleto/link de cada uma.
          const abertas = await this.prisma.invoice.findMany({
            where: { tenantId, customerId: cliente.id, status: { in: ['PENDENTE', 'VENCIDA'] }, gestaoCobranca: 'ATIVA' },
            orderBy: { vencimento: 'asc' },
          });
          // Respeita o filtro de situação do público: numa campanha "com fatura
          // vencida" o cliente não pode receber também a fatura que ainda vai vencer.
          const elegiveis = faturasDaCampanha(abertas, camp);
          const alvo = camp.escopoFatura === 'PROXIMA'
            ? elegiveis.sort((a, b) => Math.abs(a.vencimento.getTime() - Date.now()) - Math.abs(b.vencimento.getTime() - Date.now())).slice(0, 1)
            : elegiveis;
          if (alvo.length === 0) { ignorados++; continue; }
          // No WhatsApp o conteúdo vem do template; nos demais, do texto livre.
          const usaTpl = !!camp.templateNome;
          const textoLembrete = [
            usaTpl ? (camp.templateParams ?? []).join(' ') : (camp.mensagem ?? ''),
            usaTpl ? this.tokensBotoes(camp.templateBotoes) : '',
          ].join(' ');
          for (let inv of alvo) {
            inv = (await this.garantirDadosPagamento(inv, tenantId, textoLembrete)) ?? inv;
            const paramsLembrete = usaTpl ? (camp.templateParams ?? []).map((tok) => this.render(tok, cliente, inv)) : [];
            const d = await this.prisma.messageDispatch.create({
              data: {
                tenantId, customerId: cliente.id, invoiceId: inv.id, campaignId: camp.id, origem: 'CAMPANHA',
                canal: contaCidade?.canal ?? canalCampanha,
                channelAccountId: contaCidade?.id ?? camp.channelAccountId ?? undefined,
                templateName: usaTpl ? camp.templateNome : undefined,
                templateParams: paramsLembrete,
                templateBotoes: usaTpl ? this.resolverBotoes(camp.templateBotoes, cliente, inv) : undefined,
                assunto: this.render(camp.emailAssunto, cliente, inv) || null,
                conteudo: usaTpl
                  ? `[template: ${camp.templateNome}] ${paramsLembrete.join(' | ')}`
                  : this.render(camp.mensagem, cliente, inv),
                status: 'FILA', agendadoPara: new Date(),
              },
            });
            imediatos.push(d.id);
            await this.prisma.campaignRecipient.create({
              data: { runId: run.id, tenantId, customerId: cliente.id, nome: cliente.nome, doc: cliente.doc, canal: camp.canal ?? null, dispatchId: d.id, status: 'FILA' },
            });
          }
          enviados++;
          continue;
        }

        let primeiroDispatchId: string | undefined;
        if (camp.tipoEnvio === 'MENSAGEM') {
          // Num template, as variáveis (valor/vencimento/link) estão em templateParams,
          // não em `mensagem`. Consideramos ambos ao decidir se puxa a fatura do cliente.
          // O assunto entra na conta: se só ele usar {{valor}}, ainda precisamos da fatura.
          const textoVars = [
            camp.templateNome ? (camp.templateParams ?? []).join(' ') : (camp.mensagem ?? ''),
            camp.emailAssunto ?? '',
            camp.templateNome ? this.tokensBotoes(camp.templateBotoes) : '',
          ].join(' ');
          // Escolhe a fatura que casa com o FILTRO da campanha (ex.: só VENCIDA), a mais
          // antiga primeiro. Antes pegava a de maior vencimento (a mais futura), então
          // numa campanha de "vencidas" saía a fatura do mês seguinte — bug.
          let inv = null as Awaited<ReturnType<typeof this.prisma.invoice.findFirst>>;
          if (this.temVariavelFatura(textoVars)) {
            const abertas = await this.prisma.invoice.findMany({
              where: { tenantId, customerId: cliente.id, status: { in: ['PENDENTE', 'VENCIDA'] }, gestaoCobranca: 'ATIVA' },
              orderBy: { vencimento: 'asc' },
            });
            inv = faturasDaCampanha(abertas, camp)[0] ?? null;
          }
          if (inv) inv = await this.garantirDadosPagamento(inv, tenantId, textoVars);
          // Canal oficial (WABA): envia template com as variáveis mapeadas por cliente.
          const usaTemplate = !!camp.templateNome;
          const templateParams = usaTemplate
            ? (camp.templateParams ?? []).map((tok) => this.render(tok, cliente, inv))
            : [];
          const d = await this.prisma.messageDispatch.create({
            data: {
              tenantId, customerId: cliente.id, invoiceId: inv?.id, campaignId: camp.id, origem: 'CAMPANHA',
              canal: contaCidade?.canal ?? canalCampanha,
              channelAccountId: contaCidade?.id ?? camp.channelAccountId ?? undefined,
              templateName: usaTemplate ? camp.templateNome : undefined,
              templateParams,
              templateBotoes: usaTemplate ? this.resolverBotoes(camp.templateBotoes, cliente, inv) : undefined,
              assunto: this.render(camp.emailAssunto, cliente, inv) || null,
              conteudo: usaTemplate
                ? `[template: ${camp.templateNome}] ${templateParams.join(' | ')}`
                : this.render(camp.mensagem, cliente, inv),
              status: 'FILA', agendadoPara: new Date(),
            },
          });
          primeiroDispatchId = d.id;
          imediatos.push(d.id);
        } else if (camp.rule) {
          const now = Date.now();
          // A régua pode ter passos com template aprovado (WhatsApp) ou texto livre (SMS/e-mail).
          // Só busca a fatura quando algum passo precisa de dado de cobrança.
          const textoPassos = camp.rule.steps.map((s) => `${s.template} ${s.emailAssunto ?? ''} ${(s.templateParams ?? []).join(' ')} ${this.tokensBotoes(s.templateBotoes)}`).join(' ');
          // Mesma regra da MENSAGEM: a fatura tem que casar com o filtro da campanha
          // (mais antiga primeiro), não a de maior vencimento.
          let invRegua = null as Awaited<ReturnType<typeof this.prisma.invoice.findFirst>>;
          if (this.temVariavelFatura(textoPassos)) {
            const abertas = await this.prisma.invoice.findMany({
              where: { tenantId, customerId: cliente.id, status: { in: ['PENDENTE', 'VENCIDA'] }, gestaoCobranca: 'ATIVA' },
              orderBy: { vencimento: 'asc' },
            });
            invRegua = faturasDaCampanha(abertas, camp)[0] ?? null;
          }
          if (invRegua) invRegua = await this.garantirDadosPagamento(invRegua, tenantId, textoPassos);

          for (const step of camp.rule.steps) {
            const usaTpl = !!step.templateName;
            const contaPasso = contaDaCidade(rotaCidade, cliente.cidade, step.canal);
            const canalPasso = contaPasso?.canal ?? step.canal;
            const paramsStep = usaTpl ? (step.templateParams ?? []).map((tok) => this.render(tok, cliente, invRegua)) : [];
            const d = await this.prisma.messageDispatch.create({
              data: {
                tenantId, customerId: cliente.id, invoiceId: invRegua?.id, campaignId: camp.id, origem: 'CAMPANHA',
                canal: canalPasso, channelAccountId: contaPasso?.id ?? step.channelAccountId ?? undefined,
                // A cadeia precisa conter principal + fallbacks. O worker verifica
                // o opt-out no envio e escolhe o primeiro canal permitido.
                cadeiaCanais: channelChain(canalPasso, step.canaisFallback) as ChannelType[],
                template: step.template,
                templateName: usaTpl ? step.templateName : undefined,
                templateParams: paramsStep,
                templateBotoes: usaTpl ? this.resolverBotoes(step.templateBotoes, cliente, invRegua) : undefined,
                assunto: this.render(step.emailAssunto, cliente, invRegua) || null,
                conteudo: usaTpl
                  ? `[template: ${step.templateName}] ${paramsStep.join(' | ')}`
                  : this.render(step.template, cliente, invRegua),
                status: 'FILA', agendadoPara: new Date(now + step.offsetDias * 86400000),
              },
            });
            if (!primeiroDispatchId) primeiroDispatchId = d.id;
            if (step.offsetDias <= 0) imediatos.push(d.id);
          }
        }
        // Régua em que todos os passos caíram no opt-out: ninguém foi enfileirado.
        if (camp.tipoEnvio === 'REGUA' && !primeiroDispatchId) { ignorados++; continue; }
        await this.prisma.campaignRecipient.create({
          data: { runId: run.id, tenantId, customerId: cliente.id, nome: cliente.nome, doc: cliente.doc, canal: camp.canal ?? null, dispatchId: primeiroDispatchId, status: 'FILA' },
        });
        enviados++;
      } catch (e) {
        falhas++;
        await this.prisma.campaignRecipient.create({
          data: { runId: run.id, tenantId, customerId: cliente.id, nome: cliente.nome, doc: cliente.doc, status: 'FALHA', erro: String(e).slice(0, 300) },
        }).catch(() => undefined);
      }
    }
    void ignorados;

    // Dispara em segundo plano, respeitando o intervalo entre mensagens (anti-banimento).
    // Não bloqueia a resposta; o relatório atualiza conforme os envios acontecem.
    void this.enviarComDelay(imediatos, camp.delaySegundos ?? PADRAO_DELAY_SEGUNDOS);

    const novoStatus = camp.agendamento === 'UMA_VEZ' ? 'CONCLUIDA' : 'ATIVA';
    const proxima = camp.agendamento === 'UMA_VEZ' ? null : this.calcularProxima(camp.agendamento, camp.diaDoMes);
    await this.prisma.campaign.update({ where: { id: camp.id }, data: { status: novoStatus, proximaExecucao: proxima } });
    await this.prisma.campaignRun.update({ where: { id: run.id }, data: { enviados, falhas } });

    return { runId: run.id, total: publico.length, enviados, falhas };
  }

  /** Opt-out (LGPD): true se o cliente revogou o consentimento para o canal. */
  private async optOut(customerId: string, canal: ChannelType): Promise<boolean> {
    const revogado = await this.prisma.consent.findFirst({ where: { customerId, canal, status: 'REVOGADO' } });
    return !!revogado;
  }

  /** Relatório: destinatários da última run (ou de uma run específica), com status atual do disparo. */
  async relatorio(tenantId: string, id: string, runId?: string) {
    const camp = await this.get(tenantId, id);
    const run = runId
      ? await this.prisma.campaignRun.findFirst({ where: { id: runId, campaignId: id, tenantId } })
      : await this.prisma.campaignRun.findFirst({ where: { campaignId: id, tenantId }, orderBy: { executadoEm: 'desc' } });
    if (!run) return { campanha: camp.nome, run: null, destinatarios: [] };

    const recipients = await this.prisma.campaignRecipient.findMany({ where: { runId: run.id }, orderBy: { nome: 'asc' } });
    const dispatchIds = recipients.map((r) => r.dispatchId).filter(Boolean) as string[];
    const dispatches = dispatchIds.length ? await this.prisma.messageDispatch.findMany({ where: { id: { in: dispatchIds } } }) : [];
    const dmap = new Map(dispatches.map((d) => [d.id, d]));
    // O destino não fica no disparo: buscamos o contato atual do cliente (telefone ou e-mail, conforme o canal).
    const customerIds = [...new Set(recipients.map((r) => r.customerId))];
    const customers = customerIds.length
      ? await this.prisma.customer.findMany({ where: { tenantId, id: { in: customerIds } }, select: { id: true, telefone: true, email: true } })
      : [];
    const cmap = new Map(customers.map((c) => [c.id, c]));
    const destinatarios = recipients.map((r) => {
      const d = r.dispatchId ? dmap.get(r.dispatchId) : undefined;
      const cli = cmap.get(r.customerId);
      const canal = d?.canal ?? r.canal;
      const destino = canal === 'EMAIL' ? cli?.email : cli?.telefone;
      return {
        nome: r.nome, doc: r.doc, canal, destino: destino ?? null,
        status: d?.status ?? r.status,
        enviadoEm: d?.enviadoEm ?? r.enviadoEm,
        erro: d?.erro ?? r.erro,
      };
    });
    const resumo = await this.resumoEntrega(run.id);
    return { campanha: camp.nome, run, resumo, destinatarios };
  }

  /**
   * Escalona os disparos no tempo, um a cada `delaySeg`.
   *
   * O espaçamento é gravado em `agendadoPara` — e NÃO como delay de job do
   * BullMQ. O envio deixou de passar pela fila: quem manda é o cron
   * (`processQueue`), que lê os FILA por `agendadoPara <= agora`. Com o atraso só
   * no job, o cron varria e mandava o lote inteiro de uma vez, e o intervalo
   * anti-banimento configurado na campanha não valia nada.
   */
  private async enviarComDelay(ids: string[], delaySeg: number) {
    const passo = Math.max(0, delaySeg) * 1000;
    const base = Date.now();
    for (let i = 0; i < ids.length; i++) {
      try {
        await this.prisma.messageDispatch.update({
          where: { id: ids[i] },
          data: { agendadoPara: new Date(base + i * passo) },
        });
      } catch { /* erro já registrado no disparo */ }
    }
  }

  /**
   * Dispara campanhas de envio único cuja hora agendada já chegou (chamado pelo
   * agendador com granularidade de minutos). Cada uma roda uma única vez — o
   * `executar` marca CONCLUIDA e zera a próxima execução. Sem público apto na
   * hora marcada, volta a RASCUNHO para o usuário reagendar.
   */
  async executarUnicasAgendadas() {
    const agora = new Date();
    const vencidas = await this.prisma.campaign.findMany({
      where: { automatico: false, agendamento: 'UMA_VEZ', status: 'AGENDADA', proximaExecucao: { lte: agora } },
    });
    const resultados = [];
    for (const c of vencidas) {
      const r: any = await this.executar(c.tenantId, c.id, true).catch((e) => ({ erro: String(e) }));
      if (r?.semPublico || r?.erro) {
        await this.prisma.campaign
          .update({ where: { id: c.id }, data: { status: 'RASCUNHO', agendadaPara: null, proximaExecucao: null } })
          .catch(() => undefined);
      }
      resultados.push({ campanha: c.nome, ...r });
    }
    return { executadas: resultados.length, resultados };
  }

  /** Executa campanhas recorrentes vencidas (chamado pelo agendador). */
  async executarAgendadas() {
    const agora = new Date();
    const vencidas = await this.prisma.campaign.findMany({
      where: { ativa: true, agendamento: { in: ['MENSAL', 'SEMPRE_ATIVA'] }, proximaExecucao: { lte: agora }, status: { not: 'PAUSADA' } },
    });
    const resultados = [];
    for (const c of vencidas) {
      const r = await this.executar(c.tenantId, c.id, true).catch((e) => ({ erro: String(e) }));
      resultados.push({ campanha: c.nome, ...r });
    }
    return { executadas: resultados.length, resultados };
  }
}
