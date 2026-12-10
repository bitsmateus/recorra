import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { env } from '@/config/env';
import { PrismaService } from '@/common/prisma/prisma.service';
import { lerPagamentoRecebido } from '@/modules/payments/pagamento-recebido';
import { lerAlertasEsteira } from '@/modules/dunning/carteira-config';
import { CryptoService } from '@/common/crypto/crypto.service';
import { ConnectorFactory } from '@/modules/connectors/connector.factory';
import { PaymentProviderFactory } from '@/modules/payments/payment-provider.factory';
import { DIAS_HISTORICO_PADRAO } from '@/modules/connectors/sync-janela';
import { CreateIntegrationDto, UpdateIntegrationDto, CreatePaymentAccountDto, UpdatePaymentAccountDto, CreateChannelAccountDto, PagamentoRecebidoDto, AlertasEsteiraDto } from './dto/settings.dto';
import { normalizarApelido } from '@/modules/payments/nome-gateway';

/**
 * Configuração do tenant: integrações de origem (ERP), contas de gateway e
 * canais de mensagem. Todas as credenciais são cifradas antes de persistir.
 * Nas respostas de listagem, as credenciais NUNCA são retornadas.
 */
@Injectable()
export class SettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly connectors: ConnectorFactory,
    private readonly payments: PaymentProviderFactory,
  ) {}

  // ---------- Integrações (ERP) ----------

  async listIntegrations(tenantId: string) {
    const rows = await this.prisma.sourceIntegration.findMany({ where: { tenantId } });
    return rows.map(({ credentials, ...rest }) => rest);
  }

  async createIntegration(tenantId: string, dto: CreateIntegrationDto) {
    const created = await this.prisma.sourceIntegration.create({
      data: {
        tenantId,
        sistema: dto.sistema,
        urlBase: dto.urlBase,
        credentials: this.crypto.encryptJson({ ...dto.credentials, urlBase: dto.urlBase }),
        status: 'configurada',
        // Integração nova já nasce com janela: sem ela, o primeiro sync traz o
        // passivo histórico inteiro do ERP. `null` explícito = sem limite.
        diasHistorico: dto.diasHistorico === undefined ? DIAS_HISTORICO_PADRAO : dto.diasHistorico,
      },
    });
    const { credentials, ...rest } = created;
    void credentials;
    return rest;
  }

  /**
   * Edita uma integração. `urlBase` é opcional; `credentials` só é recifrado se
   * vier com chaves — assim o usuário pode alterar só a URL sem redigitar o token.
   * Como as credenciais nunca são retornadas, editar sem enviar credentials preserva
   * as atuais. Qualquer mudança volta o status para "configurada" (precisa retestar).
   */
  async updateIntegration(tenantId: string, id: string, dto: UpdateIntegrationDto) {
    const existing = await this.prisma.sourceIntegration.findFirstOrThrow({ where: { id, tenantId } });
    const data: { urlBase?: string; credentials?: string; status?: string; diasHistorico?: number | null } = {};

    if (dto.urlBase !== undefined) data.urlBase = dto.urlBase;
    // Só mexe na janela se o campo veio — ausente mantém o valor atual.
    if (dto.diasHistorico !== undefined) data.diasHistorico = dto.diasHistorico;
    const urlBase = dto.urlBase ?? existing.urlBase ?? undefined;

    const hasNewCreds = dto.credentials && Object.keys(dto.credentials).length > 0;
    if (hasNewCreds) {
      data.credentials = this.crypto.encryptJson({ ...dto.credentials, urlBase });
      data.status = 'configurada';
    } else if (dto.urlBase !== undefined && existing.credentials) {
      // Só mudou a URL: reescreve a urlBase dentro das credenciais existentes.
      const current = this.crypto.decryptJson(existing.credentials);
      data.credentials = this.crypto.encryptJson({ ...current, urlBase });
      data.status = 'configurada';
    }

    const updated = await this.prisma.sourceIntegration.update({ where: { id }, data });
    const { credentials, ...rest } = updated;
    void credentials;
    return rest;
  }

  async removeIntegration(tenantId: string, id: string) {
    await this.prisma.sourceIntegration.deleteMany({ where: { id, tenantId } });
    return { ok: true };
  }

  /** Testa a conexão com o ERP configurado. */
  async testIntegration(tenantId: string, id: string) {
    const integ = await this.prisma.sourceIntegration.findFirstOrThrow({ where: { id, tenantId } });
    try {
      const connector = await this.connectors.forIntegration(integ.id, tenantId);
      const ok = await connector.testConnection();
      await this.prisma.sourceIntegration.update({ where: { id }, data: { status: ok ? 'ok' : 'falha' } });
      return { ok };
    } catch (e) {
      // O conector pode lançar com o motivo (token, rede, endpoint). Marca falha
      // e devolve a mensagem limpa — sem o prefixo "Error:" na cara do usuário.
      await this.prisma.sourceIntegration.update({ where: { id }, data: { status: 'falha' } }).catch(() => undefined);
      return { ok: false, erro: e instanceof Error ? e.message : String(e) };
    }
  }

  // ---------- Mensagem de pagamento recebido ----------

  /** Preferência da confirmação de pagamento (Tenant.config.pagamentoRecebido). */
  async getPagamentoRecebido(tenantId: string) {
    const t = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { config: true } });
    return lerPagamentoRecebido(t?.config);
  }

  /** Grava a preferência preservando o resto do Tenant.config. */
  async savePagamentoRecebido(tenantId: string, dto: PagamentoRecebidoDto) {
    const t = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { config: true } });
    const atual = (t?.config ?? {}) as Prisma.JsonObject;
    const pagamentoRecebido = { ...lerPagamentoRecebido(atual), ...dto } as unknown as Prisma.JsonObject;
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { config: { ...atual, pagamentoRecebido } as Prisma.InputJsonValue },
    });
    return this.getPagamentoRecebido(tenantId);
  }

  // ---------- Gateways ----------

  async listPaymentAccounts(tenantId: string) {
    const rows = await this.prisma.paymentProviderAccount.findMany({ where: { tenantId } });
    return rows.map(({ credentials, ...rest }) => rest);
  }

  async createPaymentAccount(tenantId: string, dto: CreatePaymentAccountDto) {
    const created = await this.prisma.paymentProviderAccount.create({
      data: {
        tenantId,
        provider: dto.provider,
        apelido: normalizarApelido(dto.provider, dto.apelido),
        ambiente: dto.ambiente,
        credentials: this.crypto.encryptJson(dto.credentials),
      },
    });
    const { credentials, ...rest } = created;
    void credentials;
    return rest;
  }

  /**
   * Edita um gateway. `credentials` só é recifrado se vier com chaves — permite
   * trocar só o ambiente/apelido sem redigitar a chave. Como as credenciais nunca
   * são retornadas, editar sem enviá-las preserva as atuais.
   */
  async updatePaymentAccount(tenantId: string, id: string, dto: UpdatePaymentAccountDto) {
    const atual = await this.prisma.paymentProviderAccount.findFirstOrThrow({ where: { id, tenantId } });
    const data: { apelido?: string | null; ambiente?: string; credentials?: string } = {};
    if (dto.apelido !== undefined) data.apelido = normalizarApelido(atual.provider, dto.apelido);
    if (dto.ambiente !== undefined) data.ambiente = dto.ambiente;
    if (dto.credentials && Object.keys(dto.credentials).length > 0) {
      data.credentials = this.crypto.encryptJson(dto.credentials);
    }
    const updated = await this.prisma.paymentProviderAccount.update({ where: { id }, data });
    const { credentials, ...rest } = updated;
    void credentials;
    return rest;
  }

  async removePaymentAccount(tenantId: string, id: string) {
    await this.prisma.paymentProviderAccount.deleteMany({ where: { id, tenantId } });
    return { ok: true };
  }

  /** Testa a conexão com o gateway configurado (chamada leve autenticada). */
  async testPaymentAccount(tenantId: string, id: string) {
    try {
      const provider = await this.payments.forAccount(id, tenantId);
      if (!provider.testConnection) return { ok: false, erro: 'Teste não disponível para este gateway' };
      const ok = await provider.testConnection();
      return { ok };
    } catch (e) {
      return { ok: false, erro: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Registra a URL de webhook do gateway automaticamente (quando ele exige
   * registro via API, ex.: Efí Pix). A URL alvo é sempre o NOSSO endpoint desta
   * conta — aceita a URL calculada pelo painel (host público real), mas valida
   * que ela aponta para `/webhooks/{provider}/{id}`; sem ela, monta por APP_URL.
   */
  async registrarWebhookGateway(tenantId: string, id: string, url?: string) {
    const account = await this.prisma.paymentProviderAccount.findFirst({ where: { id, tenantId } });
    if (!account) throw new BadRequestException('Conta de gateway não encontrada');

    const sufixo = `/webhooks/${account.provider}/${id}`;
    const alvo = url?.trim() || `${env.APP_URL.replace(/\/$/, '')}${sufixo}`;
    if (!/^https?:\/\//.test(alvo) || !alvo.endsWith(sufixo)) {
      throw new BadRequestException('URL de webhook inválida para esta conta');
    }

    const provider = await this.payments.forAccount(id, tenantId);
    if (!provider.registerWebhook) {
      throw new BadRequestException('Este gateway não suporta registro automático de webhook — cole a URL no painel do provedor.');
    }
    try {
      await provider.registerWebhook(alvo);
      return { ok: true, url: alvo };
    } catch (e) {
      const msg = (e as { response?: { data?: unknown } })?.response?.data;
      throw new BadRequestException(`Falha ao registrar o webhook na Efí: ${msg ? JSON.stringify(msg) : (e instanceof Error ? e.message : String(e))}`);
    }
  }

  // ---------- Canais ----------

  async listChannelAccounts(tenantId: string) {
    const rows = await this.prisma.channelAccount.findMany({ where: { tenantId } });
    return rows.map(({ credentials, ...rest }) => rest);
  }

  async createChannelAccount(tenantId: string, dto: CreateChannelAccountDto) {
    const created = await this.prisma.channelAccount.create({
      data: {
        tenantId,
        canal: dto.canal,
        apelido: dto.apelido,
        ativo: dto.ativo ?? true,
        credentials: this.crypto.encryptJson(dto.credentials),
      },
    });
    const { credentials, ...rest } = created;
    void credentials;
    return rest;
  }

  // ---------- Alertas da esteira (rescisão/Serasa) ----------

  /** Alertas de dias da esteira (Tenant.config.alertasEsteira). */
  async getAlertasEsteira(tenantId: string) {
    const t = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { config: true } });
    return lerAlertasEsteira(t?.config);
  }

  /** Grava os alertas preservando o resto do Tenant.config. */
  async saveAlertasEsteira(tenantId: string, dto: AlertasEsteiraDto) {
    const t = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { config: true } });
    const atual = (t?.config ?? {}) as Prisma.JsonObject;
    const alertasEsteira = { ...lerAlertasEsteira(atual), ...dto } as unknown as Prisma.JsonObject;
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { config: { ...atual, alertasEsteira } as Prisma.InputJsonValue },
    });
    return this.getAlertasEsteira(tenantId);
  }

  // ---------- Réguas ----------

  async listRules(tenantId: string) {
    return this.prisma.dunningRule.findMany({
      where: { tenantId },
      include: { steps: { orderBy: { ordem: 'asc' } } },
    });
  }
}
