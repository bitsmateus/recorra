import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ChannelType, DispatchOrigem, DunningRule, DunningStep, SourceSystem } from '@prisma/client';
import { PrismaService } from '@/common/prisma/prisma.service';
import { ChannelFactory } from '@/modules/channels/channel.factory';
import { CidadeEnvioService } from '@/modules/channels/cidade-envio.service';
import { cidadeDesligada, contaDaCidade, RoteamentoCidade } from '@/modules/channels/cidade-envio';
import { ConnectorFactory } from '@/modules/connectors/connector.factory';
import { RiskScoringService } from '@/modules/risk/risk-scoring.service';
import { renderTemplate, renderPositional, money, dateBR } from './template.util';
import { dentroDaJanelaOuProximo, isWithinWindow, nextAllowedSlot, withinDailyLimit, zonedSlotToUtc } from './windows';
import { channelChain } from './fallback';
import { pickVariant } from './abtest';
import { resolverBotoesParaEnvio, BotaoMapeado } from '@/modules/channels/meta-graph';
import { PaymentProviderFactory } from '@/modules/payments/payment-provider.factory';
import { assinarPagamento } from '@/modules/payments/pay-token';
import { renderWebhookBody, varsDoWebhook } from './webhook-step';
import { diagnosticar } from './diagnostico';

type RuleWithSteps = DunningRule & { steps: DunningStep[] };

/** Seleção determinística compartilhável/testável. A lista deve estar em ordem de criação. */
export function selecionarRegua<T extends { id: string; faixaRisco: string | null; ativo: boolean }>(
  regras: T[], usarFaixaRisco: boolean, faixa: string | null, reguaPadraoId?: string | null,
): T | null {
  const ativas = regras.filter((r) => r.ativo);
  if (!usarFaixaRisco) {
    return ativas.find((r) => r.id === reguaPadraoId)
      ?? ativas.find((r) => r.faixaRisco === null)
      ?? ativas[0]
      ?? null;
  }
  return ativas.find((r) => r.faixaRisco === faixa)
    ?? ativas.find((r) => r.faixaRisco === null)
    ?? null;
}

/** Algum dos textos referencia a variável {{pix}}? (puro/testável) */
export function referenciaPix(...textos: (string | null | undefined)[]): boolean {
  return /\{\{\s*pix\s*\}\}/i.test(textos.filter(Boolean).join(' '));
}

@Injectable()
export class DunningService {
  private readonly logger = new Logger(DunningService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly channels: ChannelFactory,
    private readonly risk: RiskScoringService,
    private readonly payments: PaymentProviderFactory,
    private readonly connectors: ConnectorFactory,
    private readonly cidades: CidadeEnvioService,
  ) {}

  /** O passo referencia dado de pagamento ({{pix}}/{{boleto}}/{{link}}) em algum lugar? */
  private usaPagamento(step: DunningStep): { pix: boolean; boleto: boolean } {
    const botoes = Array.isArray(step.templateBotoes) ? JSON.stringify(step.templateBotoes) : '';
    const texto = [step.template, step.emailAssunto, ...(step.templateParams ?? []), botoes].filter(Boolean).join(' ');
    return {
      pix: /\{\{\s*pix\s*\}\}/i.test(texto),
      boleto: /\{\{\s*(boleto|link|linkpagamento|pagamento)\s*\}\}/i.test(texto),
    };
  }

  /**
   * Garante Pix/boleto na fatura, buscando na fonte certa quando falta:
   *  - Gateway: Pix copia-e-cola.
   *  - ERP (SGP, IXC...): 2ª via do título (Pix + boleto), como "Imprimir Pix" no ERP.
   * Nunca lança: se falhar, o worker sinaliza o campo vazio no envio.
   */
  private async garantirDadosPagamento<T extends {
    id: string; pixCopiaCola?: string | null; boletoLinha?: string | null; boletoUrl?: string | null;
    externalId?: string | null; providerAccountId?: string | null;
    sourceSystem?: SourceSystem | null; sourceExternalId?: string | null;
  }>(inv: T, tenantId: string, precisaPix: boolean, precisaBoleto: boolean): Promise<T> {
    // Gateway: só o Pix é buscável sob demanda.
    if (inv.providerAccountId && inv.externalId) {
      if (!precisaPix || inv.pixCopiaCola) return inv;
      try {
        const provider = await this.payments.forAccount(inv.providerAccountId);
        const pix = provider.getPixCopiaCola ? await provider.getPixCopiaCola(inv.externalId) : null;
        if (pix) {
          await this.prisma.invoice.update({ where: { id: inv.id }, data: { pixCopiaCola: pix } });
          return { ...inv, pixCopiaCola: pix };
        }
      } catch { /* mantém sem pix */ }
      return inv;
    }
    // ERP: 2ª via traz Pix + boleto juntos.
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

  async runForTenant(tenantId: string, ref: Date = new Date()) {
    const stepsInc = { steps: { where: { ativo: true }, orderBy: { ordem: 'asc' as const } } };
    const [tenant, invoices, regras] = await Promise.all([
      this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } }),
      this.prisma.invoice.findMany({
        where: { tenantId, status: { in: ['PENDENTE', 'VENCIDA'] }, gestaoCobranca: 'ATIVA', contestada: false, customer: { ativo: true } },
        include: { customer: true },
      }),
      this.prisma.dunningRule.findMany({ where: { tenantId, ativo: true }, include: stepsInc, orderBy: { createdAt: 'asc' } }),
    ]);
    const usarFaixaRisco = tenant.usarFaixaRisco !== false;
    const faixaPorCliente = new Map<string, string>();
    // Disparos por cidade: número da cidade e cidades com disparos desligados (lido sem cache).
    const rotaCidade = await this.cidades.contexto(tenantId, { semCache: true });

    let enfileirados = 0;
    // Promessa de pagamento em vigor (até a data prometida, inclusive): a régua não cobra.
    const hojeUtc = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());
    // Cursor de agendamento POR RÉGUA: cada disparo anda `delaySegundos` no
    // relógio. Sem isto o lote inteiro nascia com o mesmo `agendadoPara` e o
    // processador mandava tudo em rajada (até 500/minuto).
    const cursor = new Map<string, Date>();
    for (const invoice of invoices) {
      if (invoice.customer.promessaAte && invoice.customer.promessaAte.getTime() >= hojeUtc) continue;
      // Cobrança pausada à mão para este cliente (botão na linha do tempo).
      if (invoice.customer.cobrancaPausada) continue;
      // Contrato encerrado (etiqueta no cliente): quem já saiu é cobrado pela equipe, a régua não envia nada.
      if (invoice.customer.tags?.some((t) => t.toLowerCase().replace(/[\s_]+/g, '-') === 'contrato-encerrado')) continue;
      const diffDias = Math.round((this.midnight(ref).getTime() - this.midnight(invoice.vencimento).getTime()) / 86400000);

      let faixa = faixaPorCliente.get(invoice.customerId) ?? invoice.customer.faixaAtual;
      if (usarFaixaRisco && !faixa) faixa = (await this.risk.scoreCustomer(tenantId, invoice.customerId)).faixa;
      if (faixa) faixaPorCliente.set(invoice.customerId, faixa);
      const rule = selecionarRegua(regras as RuleWithSteps[], usarFaixaRisco, faixa, tenant.reguaPadraoId);
      if (!rule) continue;

      const steps = rule.steps.filter((s) => s.offsetDias === diffDias);
      const cidadeOff = cidadeDesligada(rotaCidade, invoice.customer.cidade);
      for (const step of steps) {
        if (step.canal === 'WEBHOOK') {
          // Alerta a sistema externo: não é contato com o cliente, então não passa por opt-out,
          // limite diário nem janela de horário. A trava (invoiceId, stepId) garante um só aviso.
          if (await this.enqueueWebhook(tenantId, invoice, step, rule)) enfileirados++;
          continue;
        }
        // Cidade com disparos desligados: a régua não fala com o cliente (o webhook acima segue).
        if (cidadeOff) continue;
        if (await this.jaDisparadoHoje(tenantId, invoice.id, step.canal, ref)) continue;
        if (await this.optOut(invoice.customerId, step.canal)) continue;
        if (!(await this.dentroLimiteDiario(tenantId, invoice.customerId, rule.maxMsgsDia, ref))) continue;

        const quando = this.proximoEspacado(cursor, tenant.timezone, rule);
        await this.enqueueDispatch(tenantId, tenant.timezone, invoice, step, rule, { agendadoPara: quando, rotaCidade });
        enfileirados++;
      }
    }
    return { enfileirados, faturas: invoices.length };
  }

  /** Enfileira o aviso do passo Webhook. Retorna false se esta cobrança já teve este passo. */
  private async enqueueWebhook(
    tenantId: string,
    invoice: { id: string; customerId: string; valor: unknown; vencimento: Date; placa?: string | null; externalId?: string | null; sourceExternalId?: string | null; customer: { nome: string; doc: string; contrato: string | null } },
    step: DunningStep,
    rule: RuleWithSteps,
  ): Promise<boolean> {
    if (!step.webhookUrl) return false;
    // Chave estável do passo: salvar a régua recria os passos com ids novos, e a trava
    // não pode reabrir por causa disso. Régua + dia + endpoint identificam o aviso.
    const chave = `${rule.id}:${step.offsetDias}:${step.webhookUrl}`;
    const jaTem = await this.prisma.messageDispatch.findFirst({ where: { invoiceId: invoice.id, stepId: chave }, select: { id: true } });
    if (jaTem) return false;

    const vars = varsDoWebhook(invoice);
    let conteudo: string;
    try {
      conteudo = renderWebhookBody(step.template, vars);
    } catch {
      this.logger.warn(`Passo webhook ${step.id}: corpo não é um JSON válido, ignorado`);
      return false;
    }
    try {
      await this.prisma.messageDispatch.create({
        data: {
          tenantId,
          customerId: invoice.customerId,
          invoiceId: invoice.id,
          ruleId: rule.id,
          ruleNome: rule.nome,
          origem: 'REGUA',
          canal: 'WEBHOOK',
          cadeiaCanais: ['WEBHOOK'],
          template: step.template,
          conteudo,
          stepId: chave,
          webhookUrl: step.webhookUrl,
          status: 'FILA',
          agendadoPara: new Date(),
        },
      });
    } catch (e) {
      // Corrida entre duas rodadas: a trava única já garantiu que só um aviso nasce.
      if ((e as { code?: string })?.code === 'P2002') return false;
      throw e;
    }
    return true;
  }

  private async enqueueDispatch(
    tenantId: string,
    timezone: string,
    invoice: { id: string; customerId: string; valor: unknown; vencimento: Date; pixCopiaCola: string | null; boletoLinha?: string | null; boletoUrl?: string | null; linkPagamento: string | null; externalId?: string | null; providerAccountId?: string | null; sourceSystem?: SourceSystem | null; sourceExternalId?: string | null; customer: { nome: string; contrato: string | null; cidade?: string | null } },
    step: DunningStep,
    rule: RuleWithSteps,
    // rotaCidade: roteamento já carregado (rodada da régua). contaFixa: o operador escolheu a conta, a cidade não troca.
    opts?: { imediato?: boolean; agendadoPara?: Date; userId?: string | null; rotaCidade?: RoteamentoCidade; contaFixa?: boolean },
  ) {
    // Com operador = envio manual (esteira/cliente); sem = rodada automática da régua.
    const origem: DispatchOrigem = opts?.userId ? 'MANUAL' : 'REGUA';
    let variante: string | null = null;
    let template = step.template;
    if (step.abTest && step.templateB) {
      variante = pickVariant(`${invoice.customerId}:${step.id}`);
      if (variante === 'B') template = step.templateB;
    }

    // Se o passo usa {{pix}}/{{boleto}} e a fatura ainda não tem o dado, busca na
    // fonte (gateway ou ERP) agora — senão o campo iria vazio e o WhatsApp recusa.
    const precisa = this.usaPagamento(step);
    let inv = invoice;
    if (precisa.pix || precisa.boleto) inv = await this.garantirDadosPagamento(invoice, tenantId, precisa.pix, precisa.boleto);

    const vars = {
      nome: inv.customer.nome.split(' ')[0],
      valor: money(Number(inv.valor)),
      vencimento: dateBR(inv.vencimento),
      pix: inv.pixCopiaCola ?? '',
      boleto: inv.boletoUrl ?? inv.boletoLinha ?? '',
      // No SGP/boleto o link do boleto serve de link de pagamento — fallback.
      link: inv.linkPagamento ?? inv.boletoUrl ?? '',
      // Token da página de pagamento (sufixo do botão de URL fixo da Recorrai).
      pagina: assinarPagamento(inv.id),
      contrato: inv.customer.contrato ?? '',
    };

    // Canal oficial: envia como template aprovado (nome + parâmetros na ordem {{1}}, {{2}}...).
    // Cada templateParams do passo é uma variável Recorrai (ex.: "{{nome}}") resolvida aqui por cliente.
    // Um template aprovado sem variáveis também é válido — não exigir templateParams aqui.
    const usaTemplate = !!step.templateName;
    const templateParams = usaTemplate ? step.templateParams.map((tok) => renderTemplate(tok, vars)) : [];
    const conteudo = usaTemplate ? renderPositional(template, templateParams) : renderTemplate(template, vars);
    // Botões dinâmicos (link/pix): resolve o token de cada botão por cliente.
    const templateBotoes = usaTemplate
      ? resolverBotoesParaEnvio(step.templateBotoes as BotaoMapeado[] | null, (tok) => renderTemplate(tok, vars))
      : [];

    // Resolve a CONTA que de fato vai enviar e usa o canal + id dela. O canal
    // gravado no passo pode estar divergente da realidade (ex.: régua nasceu em
    // WHATSAPP_CLOUD e depois o tenant só conectou NX): sem resolver a conta real,
    // o envio quebra com "Nenhuma conta ativa para o canal X".
    //  1) conta amarrada ao passo (se ativa);
    //  2) qualquer conta ativa do canal gravado;
    //  3) qualquer conta WhatsApp ativa do tenant (família intercambiável) —
    //     cobre régua velha apontando pra um provedor de WhatsApp desativado.
    // Disparos por cidade: o número da cidade do cliente passa por cima do número da etapa.
    const rotaCidade = opts?.contaFixa ? null : opts?.rotaCidade ?? await this.cidades.contexto(tenantId);
    const conta = contaDaCidade(rotaCidade, invoice.customer.cidade, step.canal) ?? await this.resolverContaEnvio(tenantId, step);
    const canalEfetivo = (conta?.canal ?? step.canal) as ChannelType;
    const channelAccountId = conta?.id ?? step.channelAccountId ?? undefined;

    const cadeia = channelChain(canalEfetivo, step.canaisFallback) as ChannelType[];
    // Ação manual ("Disparar agora" na Esteira) envia imediatamente, ignorando a
    // janela de horário da régua — que só governa os disparos automáticos.
    const agendadoPara = opts?.imediato ? new Date() : opts?.agendadoPara ?? this.proximoSlot(timezone, rule);

    await this.prisma.messageDispatch.create({
      data: {
        tenantId,
        customerId: invoice.customerId,
        invoiceId: invoice.id,
        ruleId: rule.id,
        ruleNome: rule.nome,
        origem,
        userId: opts?.userId ?? null,
        canal: canalEfetivo,
        channelAccountId,
        cadeiaCanais: cadeia,
        template,
        conteudo,
        assunto: step.emailAssunto ? renderTemplate(step.emailAssunto, vars) : null,
        templateName: usaTemplate ? step.templateName : null,
        templateParams,
        templateBotoes: templateBotoes.length ? (templateBotoes as unknown as object) : undefined,
        variante,
        status: 'FILA',
        agendadoPara,
      },
    });
  }

  /** Canais da família WhatsApp — intercambiáveis para entrega (WABA/não-oficial). */
  private static readonly CANAIS_WHATSAPP: ChannelType[] = [
    'WHATSAPP_CLOUD', 'WHATSAPP_EVOLUTION', 'WHATSAPP_UAZAPI', 'NX_SYSTEMS',
  ];

  /**
   * Descobre a conta de canal que realmente vai enviar este passo, tolerando
   * régua com dado velho: conta amarrada > conta ativa do canal gravado >
   * qualquer conta WhatsApp ativa do tenant (quando o passo é de WhatsApp).
   * Retorna null só se o tenant não tiver conta ativa nenhuma que sirva.
   */
  private async resolverContaEnvio(
    tenantId: string, step: DunningStep,
  ): Promise<{ id: string; canal: ChannelType } | null> {
    if (step.channelAccountId) {
      const amarrada = await this.prisma.channelAccount.findFirst({
        where: { id: step.channelAccountId, tenantId, ativo: true },
        select: { id: true, canal: true },
      });
      if (amarrada) return amarrada;
    }
    const doCanal = await this.prisma.channelAccount.findFirst({
      where: { tenantId, canal: step.canal, ativo: true },
      select: { id: true, canal: true },
    });
    if (doCanal) return doCanal;
    if (DunningService.CANAIS_WHATSAPP.includes(step.canal)) {
      return this.prisma.channelAccount.findFirst({
        where: { tenantId, ativo: true, canal: { in: DunningService.CANAIS_WHATSAPP } },
        select: { id: true, canal: true },
      });
    }
    return null;
  }

  /**
   * Próximo horário livre da régua, respeitando o espaçamento entre mensagens e
   * a janela de horário. Avança o cursor para o disparo seguinte.
   */
  private proximoEspacado(cursor: Map<string, Date>, timezone: string, rule: RuleWithSteps): Date {
    const cfg = { inicioHora: rule.janelaInicio, fimHora: rule.janelaFim, diasUteisSomente: rule.diasUteisSomente };
    const base = cursor.get(rule.id) ?? new Date();
    // Se o cursor caiu fora da janela (fim do dia), pula para o próximo slot
    // válido — o resto do lote continua amanhã em vez de sair de madrugada.
    const quando = dentroDaJanelaOuProximo(base, timezone, cfg);
    const passo = Math.max(0, rule.delaySegundos ?? 0) * 1000;
    cursor.set(rule.id, new Date(quando.getTime() + passo));
    return quando;
  }

  private proximoSlot(timezone: string, rule: RuleWithSteps): Date {
    const agora = new Date();
    const { hora, diaSemana } = this.horaLocal(agora, timezone);
    const cfg = { inicioHora: rule.janelaInicio, fimHora: rule.janelaFim, diasUteisSomente: rule.diasUteisSomente };
    if (isWithinWindow(hora, diaSemana, cfg)) return agora;
    const slot = nextAllowedSlot(hora, diaSemana, cfg);
    // Materializa o slot (fuso do tenant) no instante UTC correto — NÃO usar
    // setHours, que aplicaria o fuso do servidor (UTC no deploy) e enviaria fora
    // da janela permitida do tenant.
    return zonedSlotToUtc(agora, timezone, slot.addDias, slot.hora);
  }

  private horaLocal(d: Date, timezone: string): { hora: number; diaSemana: number } {
    try {
      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', hour12: false, weekday: 'short' });
      const parts = fmt.formatToParts(d);
      const hora = Number(parts.find((p) => p.type === 'hour')?.value ?? d.getHours());
      const wd = parts.find((p) => p.type === 'weekday')?.value ?? '';
      const map: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
      return { hora: hora === 24 ? 0 : hora, diaSemana: map[wd] ?? d.getDay() };
    } catch {
      return { hora: d.getHours(), diaSemana: d.getDay() };
    }
  }

  private async dentroLimiteDiario(tenantId: string, customerId: string, maxMsgsDia: number | null, ref: Date) {
    if (!maxMsgsDia || maxMsgsDia <= 0) return true;
    const inicio = this.midnight(ref);
    const fim = new Date(inicio.getTime() + 86400000);
    const enviadosHoje = await this.prisma.messageDispatch.count({
      where: { tenantId, customerId, createdAt: { gte: inicio, lt: fim }, status: { not: 'IGNORADO' } },
    });
    return withinDailyLimit(enviadosHoje, maxMsgsDia);
  }

  private async jaDisparadoHoje(tenantId: string, invoiceId: string, canal: ChannelType, ref: Date) {
    const inicio = this.midnight(ref);
    const fim = new Date(inicio.getTime() + 86400000);
    const count = await this.prisma.messageDispatch.count({
      where: { tenantId, invoiceId, canal, createdAt: { gte: inicio, lt: fim } },
    });
    return count > 0;
  }

  private async optOut(customerId: string, canal: ChannelType) {
    const revogado = await this.prisma.consent.findFirst({ where: { customerId, canal, status: 'REVOGADO' } });
    return !!revogado;
  }

  /**
   * Disparo manual da etapa atual da régua para UMA fatura (botão na Esteira).
   * Escolhe o passo cujo offset melhor casa com os dias de atraso e enfileira — sem
   * os limites diários da rodada automática (é uma ação explícita do usuário).
   */
  /** Carrega fatura + régua + passo atual para um disparo manual (single ou lote). */
  private async prepararDisparo(tenantId: string, invoiceId: string) {
    const invoice = await this.prisma.invoice.findFirst({ where: { id: invoiceId, tenantId }, include: { customer: true } });
    if (!invoice) throw new NotFoundException('Fatura não encontrada');
    if (invoice.status === 'PAGA' || invoice.status === 'CANCELADA') throw new BadRequestException('Fatura não está em aberto.');
    // Pausada não dispara nem no manual. A esteira deixa selecionar a coluna
    // inteira, e sem esta trava um clique reenviaria o histórico que foi pausado
    // justamente para não ser cobrado. Retomar é explícito.
    if (invoice.gestaoCobranca === 'PAUSADA') throw new BadRequestException('Cobrança pausada para esta fatura — retome antes de disparar.');
    const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const regras = await this.prisma.dunningRule.findMany({
      where: { tenantId, ativo: true },
      include: { steps: { where: { ativo: true }, orderBy: { ordem: 'asc' } } },
      orderBy: { createdAt: 'asc' },
    });
    const escolhida = selecionarRegua(regras as RuleWithSteps[], tenant.usarFaixaRisco !== false, invoice.customer.faixaAtual, tenant.reguaPadraoId);
    // Passo Webhook é alerta interno, nunca "o toque ao cliente": fora do disparo manual.
    const rule = escolhida && { ...escolhida, steps: escolhida.steps.filter((s) => s.canal !== 'WEBHOOK') };
    if (!rule || !rule.steps.length) throw new BadRequestException('Nenhuma régua ativa com passos para este cliente.');
    const diff = Math.round((this.midnight(new Date()).getTime() - this.midnight(invoice.vencimento).getTime()) / 86400000);
    const step = [...rule.steps].filter((s) => s.offsetDias <= diff).pop() ?? rule.steps[0];
    return { tenant, invoice, rule, step };
  }

  async dispararManual(tenantId: string, invoiceId: string, userId: string) {
    const { tenant, invoice, rule, step } = await this.prepararDisparo(tenantId, invoiceId);
    await this.enqueueDispatch(tenantId, tenant.timezone, invoice, step, rule, { imediato: true, userId });
    return { ok: true, canal: step.canal };
  }

  /**
   * Reenvio em LOTE respeitando o intervalo entre mensagens (delaySegundos) e a
   * janela da régua — espaça os disparos como a rodada automática, em vez de
   * mandar todos de uma vez (o que derruba a qualidade do número no WhatsApp).
   * Um único item sai praticamente na hora; N itens saem espaçados. Cursor por
   * régua (faixas diferentes têm ritmos próprios). Não trava se uma fatura falhar.
   */
  async dispararEmLote(tenantId: string, invoiceIds: string[], userId: string) {
    const cursor = new Map<string, Date>();
    let enfileirados = 0;
    const erros: { id: string; erro: string }[] = [];
    for (const id of invoiceIds) {
      try {
        const { tenant, invoice, rule, step } = await this.prepararDisparo(tenantId, id);
        const quando = this.proximoEspacado(cursor, tenant.timezone, rule);
        await this.enqueueDispatch(tenantId, tenant.timezone, invoice, step, rule, { agendadoPara: quando, userId });
        enfileirados++;
      } catch (e) {
        erros.push({ id, erro: e instanceof Error ? e.message : String(e) });
      }
    }
    return { enfileirados, falhas: erros.length, erros };
  }

  /**
   * Disparo manual ESCOLHENDO o template (um passo de qualquer régua ativa,
   * usado como "modelo" com sua mensagem e variáveis já configuradas) e a CONTA
   * de canal que envia — em vez de deixar a régua decidir sozinha pela etapa
   * atual. Mesmo espaçamento do reenvio em lote (`proximoEspacado`); a conta
   * escolhida decide o canal efetivo (`resolverContaEnvio` prioriza a conta
   * amarrada ao passo, então sobrepor `channelAccountId` já basta).
   */
  async dispararEmLoteComTemplate(tenantId: string, invoiceIds: string[], stepId: string, channelAccountId: string, userId: string) {
    const [step, conta, tenant] = await Promise.all([
      this.prisma.dunningStep.findFirst({ where: { id: stepId, rule: { tenantId } }, include: { rule: true } }),
      this.prisma.channelAccount.findFirst({ where: { id: channelAccountId, tenantId, ativo: true } }),
      this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } }),
    ]);
    if (!step || step.canal === 'WEBHOOK') throw new BadRequestException('Template não encontrado');
    if (!conta) throw new BadRequestException('Conta de canal não encontrada ou inativa');
    const rule: RuleWithSteps = { ...step.rule, steps: [] };
    const stepComConta: DunningStep = { ...step, channelAccountId: conta.id };

    const cursor = new Map<string, Date>();
    let enfileirados = 0;
    const erros: { id: string; erro: string }[] = [];
    for (const id of invoiceIds) {
      try {
        const invoice = await this.prisma.invoice.findFirst({ where: { id, tenantId }, include: { customer: true } });
        if (!invoice) throw new NotFoundException('Fatura não encontrada');
        if (invoice.status === 'PAGA' || invoice.status === 'CANCELADA') throw new BadRequestException('Fatura não está em aberto.');
        if (invoice.gestaoCobranca === 'PAUSADA') throw new BadRequestException('Cobrança pausada para esta fatura — retome antes de disparar.');
        const quando = this.proximoEspacado(cursor, tenant.timezone, rule);
        await this.enqueueDispatch(tenantId, tenant.timezone, invoice, stepComConta, rule, { agendadoPara: quando, userId, contaFixa: true });
        enfileirados++;
      } catch (e) {
        erros.push({ id, erro: e instanceof Error ? e.message : String(e) });
      }
    }
    return { enfileirados, falhas: erros.length, erros };
  }

  /**
   * Mensagem ESCRITA pelo operador na esteira (texto livre, sem template), para
   * uma ou várias faturas. Aceita as mesmas variáveis da régua ({{nome}},
   * {{valor}}, {{vencimento}}, {{pix}}, {{link}}...). Sai na hora (lote espaçado
   * pelo intervalo da conta), grava MANUAL + quem enviou. WhatsApp OFICIAL só
   * entrega texto livre se o cliente falou nas últimas 24h — fora disso o
   * provedor recusa e o disparo fica como FALHA com o motivo.
   */
  async enviarMensagemLivre(tenantId: string, invoiceIds: string[], texto: string, channelAccountId: string, userId: string, assunto?: string) {
    const msg = (texto ?? '').trim();
    if (!msg) throw new BadRequestException('Escreva a mensagem.');
    if (msg.length > 4000) throw new BadRequestException('Mensagem muito longa (máx. 4000 caracteres).');
    const conta = await this.prisma.channelAccount.findFirst({ where: { id: channelAccountId, tenantId, ativo: true } });
    if (!conta) throw new BadRequestException('Conta de canal não encontrada ou inativa');
    if (conta.canal === 'WEBHOOK' || conta.canal === 'HTTP_GENERIC') throw new BadRequestException('Escolha uma conta de WhatsApp, e-mail ou SMS.');

    let enfileirados = 0;
    const erros: { id: string; erro: string }[] = [];
    let quando = Date.now();
    for (const id of [...new Set(invoiceIds)].filter(Boolean)) {
      try {
        const invoice = await this.prisma.invoice.findFirst({ where: { id, tenantId }, include: { customer: true } });
        if (!invoice) throw new NotFoundException('Fatura não encontrada');
        if (conta.canal === 'EMAIL' && !invoice.customer.email) throw new BadRequestException('Cliente sem e-mail');
        if (conta.canal !== 'EMAIL' && !invoice.customer.telefone) throw new BadRequestException('Cliente sem telefone');
        const vars = {
          nome: invoice.customer.nome.split(' ')[0],
          valor: money(Number(invoice.valor)),
          vencimento: dateBR(invoice.vencimento),
          pix: invoice.pixCopiaCola ?? '',
          boleto: invoice.boletoUrl ?? invoice.boletoLinha ?? '',
          link: invoice.linkPagamento ?? invoice.boletoUrl ?? '',
          pagina: assinarPagamento(invoice.id),
          contrato: invoice.customer.contrato ?? '',
        };
        await this.prisma.messageDispatch.create({
          data: {
            tenantId, customerId: invoice.customerId, invoiceId: invoice.id,
            origem: 'MANUAL', userId, canal: conta.canal, channelAccountId: conta.id, cadeiaCanais: [conta.canal],
            template: msg, conteudo: renderTemplate(msg, vars),
            assunto: conta.canal === 'EMAIL' ? renderTemplate(assunto?.trim() || 'Sua fatura de {{valor}}', vars) : null,
            status: 'FILA', agendadoPara: new Date(quando),
          },
        });
        quando += 2000; // lote: 2s entre mensagens, para não sair tudo em rajada
        enfileirados++;
      } catch (e) {
        erros.push({ id, erro: e instanceof Error ? e.message : String(e) });
      }
    }
    return { enfileirados, falhas: erros.length, erros: erros.slice(0, 5) };
  }

  /** Hora da rodada diária da régua (SchedulerService.runDailyDunning, 0 9 * * *). */
  static readonly HORA_RODADA = 9;

  /**
   * "Por que não enviou?" para uma fatura: junta os mesmos fatos que a rodada
   * diária usa (runForTenant) e explica o que ela decide. Só leitura.
   */
  async diagnosticarFatura(tenantId: string, invoiceId: string, ref: Date = new Date()) {
    const invoice = await this.prisma.invoice.findFirst({ where: { id: invoiceId, tenantId }, include: { customer: true } });
    if (!invoice) throw new NotFoundException('Fatura não encontrada');
    const cust = invoice.customer;
    const inicioHoje = this.midnight(ref);
    const fimHoje = new Date(inicioHoje.getTime() + 86400000);
    const [tenant, regras, auto, rotaCidade, consents, enviadasHojeCliente, disparosHoje, disparosRegua, ultimos] = await Promise.all([
      this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true, usarFaixaRisco: true, reguaPadraoId: true } }),
      this.prisma.dunningRule.findMany({ where: { tenantId, ativo: true }, include: { steps: { where: { ativo: true }, orderBy: { ordem: 'asc' } } }, orderBy: { createdAt: 'asc' } }),
      this.prisma.campaign.findFirst({ where: { tenantId, automatico: true }, select: { status: true } }),
      this.cidades.contexto(tenantId, { semCache: true }),
      this.prisma.consent.findMany({ where: { customerId: cust.id, status: 'REVOGADO' }, select: { canal: true } }),
      this.prisma.messageDispatch.count({ where: { tenantId, customerId: cust.id, createdAt: { gte: inicioHoje, lt: fimHoje }, status: { not: 'IGNORADO' } } }),
      this.prisma.messageDispatch.count({ where: { tenantId, invoiceId: invoice.id, createdAt: { gte: inicioHoje, lt: fimHoje } } }),
      this.prisma.messageDispatch.count({ where: { tenantId, invoiceId: invoice.id, origem: 'REGUA' } }),
      this.prisma.messageDispatch.findMany({
        where: { tenantId, invoiceId: invoice.id }, orderBy: { createdAt: 'desc' }, take: 3,
        select: { createdAt: true, status: true, canal: true, origem: true, erro: true },
      }),
    ]);

    const tz = tenant.timezone;
    const usarFaixaRisco = tenant.usarFaixaRisco !== false;
    const faixa = cust.faixaAtual ?? null;
    const rule = selecionarRegua(regras as RuleWithSteps[], usarFaixaRisco, faixa, tenant.reguaPadraoId);
    const dia = Math.round((inicioHoje.getTime() - this.midnight(invoice.vencimento).getTime()) / 86400000);
    const diaLocal = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d);
    const ddmm = (d: Date, timeZone = tz) => d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone });
    const hojeUtc = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());

    const diag = diagnosticar({
      horaLocal: this.horaLocal(ref, tz).hora,
      horaRodada: DunningService.HORA_RODADA,
      dia,
      // vencimento é gravado à meia-noite UTC: a data do dia sai em UTC.
      dataDoDia: (o) => ddmm(new Date(invoice.vencimento.getTime() + o * 86400000), 'UTC'),
      fatura: {
        status: invoice.status,
        gestaoCobranca: invoice.gestaoCobranca,
        contestada: invoice.contestada,
        entrouDepoisDaRodadaHoje: diaLocal(invoice.createdAt) === diaLocal(ref) && this.horaLocal(invoice.createdAt, tz).hora >= DunningService.HORA_RODADA,
        entrouEm: ddmm(invoice.createdAt),
        diaQueEntrou: Math.round((this.midnight(invoice.createdAt).getTime() - this.midnight(invoice.vencimento).getTime()) / 86400000),
      },
      cliente: {
        ativo: cust.ativo,
        promessaAte: cust.promessaAte && cust.promessaAte.getTime() >= hojeUtc ? ddmm(cust.promessaAte, 'UTC') : null,
        cobrancaPausada: !!cust.cobrancaPausada,
        contratoEncerrado: !!cust.tags?.some((t) => t.toLowerCase().replace(/[\s_]+/g, '-') === 'contrato-encerrado'),
        temContato: !!(cust.telefone || cust.email),
      },
      // Sem a campanha ainda, o worker a cria ATIVA na próxima rodada.
      cobrancaAutomaticaAtiva: !auto || auto.status === 'ATIVA',
      cidadeDesligada: cidadeDesligada(rotaCidade, cust.cidade),
      usarFaixaRisco,
      faixa,
      regua: rule ? { nome: rule.nome, maxMsgsDia: rule.maxMsgsDia, etapas: rule.steps.map((st) => ({ offsetDias: st.offsetDias, canal: st.canal })) } : null,
      optOut: consents.map((c) => c.canal),
      enviadasHojeCliente,
      disparoHoje: disparosHoje > 0,
      algumDisparoRegua: disparosRegua > 0,
    });

    return {
      ...diag,
      cliente: { nome: cust.nome, cidade: cust.cidade },
      fatura: { valor: Number(invoice.valor), vencimento: ddmm(invoice.vencimento, 'UTC'), status: invoice.status },
      ultimosEnvios: ultimos.map((u) => ({ quando: u.createdAt, status: u.status, canal: u.canal, origem: u.origem, erro: u.erro })),
    };
  }

  private midnight(d: Date): Date {
    const x = new Date(d);
    x.setHours(0, 0, 0, 0);
    return x;
  }
}
