import { Body, Controller, Get, Param, Post, Query, UseGuards, Delete, Put } from '@nestjs/common';
import { ChargeMethod } from '@prisma/client';
import { JwtAuthGuard } from '@/common/auth/jwt-auth.guard';
import { RolesGuard } from '@/common/auth/roles.guard';
import { Roles } from '@/common/auth/roles.decorator';
import { TenantId, CurrentUser } from '@/common/auth/current-user.decorator';
import { AuthUser } from '@/common/auth/jwt.types';
import { ChargesService, InvoiceFiltros } from './charges.service';
import { ReconciliationService } from './reconciliation.service';
import { SplitRuleInput } from './payment-provider.interface';

@Controller('cobrancas')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ChargesController {
  constructor(
    private readonly charges: ChargesService,
    private readonly reconciliation: ReconciliationService,
  ) {}

  /**
   * "Atualizar pagamentos": faz as duas coisas de uma vez.
   *  1) Recalcula localmente Pendente↔Vencida pela data (carência de fim de semana).
   *  2) Concilia com o gateway (baixa pagas + espelha aguardando/vencido).
   * A conciliação roda por ÚLTIMO porque o gateway é autoritativo — assim o
   * recálculo local nunca sobrescreve a classificação do gateway.
   */
  @Post('conciliar')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  async conciliar(@TenantId() tenantId: string) {
    const reaval = await this.charges.reavaliarStatus(tenantId);
    const rec = await this.reconciliation.reconcileTenant(tenantId);
    return { ...rec, reavaliadas: reaval.atualizadas };
  }

  @Post('reavaliar-status')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  reavaliarStatus(@TenantId() tenantId: string) {
    return this.charges.reavaliarStatus(tenantId);
  }

  /**
   * Sincroniza todas as fontes (gateway + ERP): traz clientes + cobranças novas.
   * Roda em segundo plano; a tela acompanha em GET sincronizar/status.
   */
  @Post('sincronizar')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  sincronizar(@TenantId() tenantId: string) {
    return this.charges.iniciarSincronizacao(tenantId);
  }

  @Get('sincronizar/status')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  statusSincronizacao(@TenantId() tenantId: string) {
    return this.charges.statusSincronizacao(tenantId);
  }

  @Get()
  list(@TenantId() tenantId: string, @Query() filtros: InvoiceFiltros) {
    return this.charges.listInvoices(tenantId, filtros);
  }

  @Get('resumo')
  resumo(@TenantId() tenantId: string, @Query() filtros: InvoiceFiltros) {
    return this.charges.resumoInvoices(tenantId, filtros);
  }

  @Get('exportar')
  exportar(@TenantId() tenantId: string, @Query() filtros: InvoiceFiltros) {
    return this.charges.exportInvoices(tenantId, filtros);
  }

  /** Opções do campo "origem do atendimento" (Ligação, Omni...). */
  @Get('origens')
  origens(@TenantId() tenantId: string) {
    return this.charges.listarOrigens(tenantId);
  }

  @Post('origens')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO', 'OPERADOR')
  criarOrigem(@TenantId() tenantId: string, @Body('nome') nome: string) {
    return this.charges.criarOrigem(tenantId, nome);
  }

  @Delete('origens/:id')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  removerOrigem(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.charges.removerOrigem(tenantId, id);
  }

  /** Origem do atendimento da cobrança + quem negociou (o crédito vai para essa pessoa). */
  @Put(':invoiceId/origem')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO', 'OPERADOR')
  definirOrigem(
    @TenantId() tenantId: string,
    @CurrentUser() actor: AuthUser,
    @Param('invoiceId') invoiceId: string,
    @Body('origem') origem?: string | null,
    @Body('negociadoPorId') negociadoPorId?: string | null,
  ) {
    return this.charges.definirOrigem(tenantId, invoiceId, { origem, negociadoPorId }, actor);
  }

  @Put(':invoiceId')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  editar(
    @TenantId() tenantId: string,
    @CurrentUser() actor: AuthUser,
    @Param('invoiceId') invoiceId: string,
    @Body('valor') valor?: number,
    @Body('vencimento') vencimento?: string,
    @Body('descricao') descricao?: string,
    @Body('status') status?: string,
  ) {
    return this.charges.updateInvoice(tenantId, invoiceId, { valor, vencimento, descricao, status }, actor.id);
  }

  @Delete(':invoiceId')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  excluir(
    @TenantId() tenantId: string,
    @CurrentUser() actor: AuthUser,
    @Param('invoiceId') invoiceId: string,
    @Query('escopo') escopo?: 'recorra' | 'ambos' | 'gateway',
  ) {
    return this.charges.removeInvoice(tenantId, invoiceId, escopo ?? 'recorra', actor.id);
  }

  // Exclusão em massa só apaga no Recorrai — nunca no gateway (segurança:
  // cancelamento no gateway é feito uma a uma, via DELETE :invoiceId?escopo=ambos).
  @Post('excluir-lote')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  excluirLote(
    @TenantId() tenantId: string,
    @CurrentUser() actor: AuthUser,
    @Body('invoiceIds') invoiceIds?: string[],
  ) {
    return this.charges.removeMany(tenantId, invoiceIds ?? [], actor.id);
  }

  /** Cancela em lote as cobranças que sumiram do gateway (detectadas na conciliação). */
  @Post('cancelar-lote')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  cancelarLote(@TenantId() tenantId: string, @Body('invoiceIds') invoiceIds?: string[]) {
    return this.charges.cancelarLote(tenantId, invoiceIds ?? []);
  }

  @Post(':invoiceId/gerar')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  gerar(
    @TenantId() tenantId: string,
    @CurrentUser() actor: AuthUser,
    @Param('invoiceId') invoiceId: string,
    @Body('accountId') accountId: string,
    @Body('metodo') metodo: ChargeMethod = 'PIX',
    @Body('splits') splits?: SplitRuleInput[],
  ) {
    return this.charges.gerarCobranca(tenantId, invoiceId, accountId, metodo, splits, 'avulsa', actor.id);
  }

  /** Busca sob demanda o Pix/boleto/link da fatura (gateway ou 2ª via do ERP). */
  @Post(':invoiceId/buscar-pagamento')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO', 'OPERADOR')
  buscarPagamento(@TenantId() tenantId: string, @Param('invoiceId') invoiceId: string) {
    return this.charges.buscarPagamento(tenantId, invoiceId);
  }

  @Post(':invoiceId/contestar')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO', 'OPERADOR')
  contestar(@TenantId() tenantId: string, @Param('invoiceId') invoiceId: string, @Body('contestada') contestada: boolean) {
    return this.charges.setContestada(tenantId, invoiceId, contestada ?? true);
  }

  @Get('modelo-excel')
  modeloExcel() {
    return this.charges.modeloExcel();
  }

  @Post('fatura')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  criarFatura(
    @TenantId() tenantId: string,
    @Body('customerId') customerId: string,
    @Body('valor') valor: number,
    @Body('vencimento') vencimento: string,
    @Body('descricao') descricao?: string,
    @Body('accountId') accountId?: string,
    @Body('metodo') metodo?: ChargeMethod,
  ) {
    return this.charges.criarFatura(tenantId, { customerId, valor, vencimento, descricao, accountId, metodo });
  }

  @Post('importar-gateway')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  importarGateway(
    @TenantId() tenantId: string,
    @Body('accountId') accountId: string,
    @Body('somentePagas') somentePagas?: boolean,
    @Body('customerId') customerId?: string,
    @Body('lookbackDays') lookbackDays?: number | null,
  ) {
    return this.charges.importarDoGateway(tenantId, accountId, { somentePagas: !!somentePagas, customerId, lookbackDays });
  }

  @Post('importar-gateway/previa')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  previaImportacaoGateway(
    @TenantId() tenantId: string,
    @Body('accountId') accountId: string,
    @Body('lookbackDays') lookbackDays?: number | null,
  ) {
    return this.charges.previaImportacaoGateway(tenantId, accountId, lookbackDays);
  }

  @Post('limpar-pagas-importadas')
  @Roles('OWNER', 'ADMIN')
  limparPagasImportadas(@TenantId() tenantId: string) {
    return this.charges.limparPagasImportadas(tenantId);
  }

  @Post('lote')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  lote(
    @TenantId() tenantId: string,
    @Body('accountId') accountId: string,
    @Body('metodo') metodo: ChargeMethod = 'PIX',
    @Body('invoiceIds') invoiceIds?: string[],
    @Body('splits') splits?: SplitRuleInput[],
  ) {
    return this.charges.gerarLote(tenantId, accountId, metodo, invoiceIds, splits);
  }
}
