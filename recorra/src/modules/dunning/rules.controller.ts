import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '@/common/auth/jwt-auth.guard';
import { RolesGuard } from '@/common/auth/roles.guard';
import { Roles } from '@/common/auth/roles.decorator';
import { CurrentUser, TenantId } from '@/common/auth/current-user.decorator';
import { AuthUser } from '@/common/auth/jwt.types';
import { RulesService } from './rules.service';
import { DunningService } from './dunning.service';
import { SaveRuleDto, SetDefaultRuleDto, SetRiskModeDto } from './dto/rule.dto';
import { SaveCarteiraDto } from './dto/carteira.dto';

@Controller('reguas')
@UseGuards(JwtAuthGuard, RolesGuard)
export class RulesController {
  constructor(private readonly rules: RulesService, private readonly dunning: DunningService) {}

  @Get()
  list(@TenantId() tenantId: string) {
    return this.rules.list(tenantId);
  }

  @Get('modelos')
  modelos() {
    return this.rules.listNichoTemplates();
  }

  /** Kanban de andamento: em que etapa da régua cada fatura em aberto está. */
  @Get('andamento')
  andamento(
    @TenantId() tenantId: string,
    @CurrentUser() user: AuthUser,
    @Query('ruleId') ruleId?: string,
    @Query('pausadas') pausadas?: string,
    @Query('modo') modo?: string,
  ) {
    return this.rules.andamento(tenantId, ruleId, pausadas === '1', user, modo === 'colunas' ? 'colunas' : 'regua');
  }

  // ----- Colunas próprias da esteira (independentes da régua) -----
  @Get('esteira-colunas')
  listColunas(@TenantId() tenantId: string) {
    return this.rules.listColunas(tenantId);
  }

  @Post('esteira-colunas')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  criarColuna(@TenantId() tenantId: string, @Body() dto: { nome?: string; diaMinimo?: number | null }) {
    return this.rules.criarColuna(tenantId, dto);
  }

  @Post('esteira-colunas/ordem')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  ordenarColunas(@TenantId() tenantId: string, @Body('ids') ids?: string[]) {
    return this.rules.ordenarColunas(tenantId, ids ?? []);
  }

  @Put('esteira-colunas/:id')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  editarColuna(@TenantId() tenantId: string, @Param('id') id: string, @Body() dto: { nome?: string; diaMinimo?: number | null }) {
    return this.rules.editarColuna(tenantId, id, dto);
  }

  @Delete('esteira-colunas/:id')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  excluirColuna(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.rules.excluirColuna(tenantId, id);
  }

  /** Move cards para uma coluna própria (null = volta à regra de dias). Operador também move. */
  @Post('andamento/mover')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO', 'OPERADOR')
  mover(@TenantId() tenantId: string, @Body('invoiceIds') invoiceIds?: string[], @Body('colunaId') colunaId?: string | null) {
    return this.rules.moverCards(tenantId, invoiceIds ?? [], colunaId || null);
  }

  /** Pausa/retoma a cobrança de faturas selecionadas na Esteira. */
  @Post('andamento/pausar')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO', 'OPERADOR')
  pausar(@TenantId() tenantId: string, @Body('invoiceIds') invoiceIds?: string[], @Body('pausar') pausar?: boolean) {
    return this.rules.pausarCobranca(tenantId, invoiceIds ?? [], pausar !== false);
  }

  /** "Por que não enviou?": o que a rodada diária da régua decide para esta fatura. Só leitura. */
  @Get('andamento/:invoiceId/diagnostico')
  diagnostico(@TenantId() tenantId: string, @Param('invoiceId') invoiceId: string) {
    return this.dunning.diagnosticarFatura(tenantId, invoiceId);
  }

  /** Dispara agora a etapa atual da régua para as faturas selecionadas. */
  @Post('andamento/disparar')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO', 'OPERADOR')
  disparar(@TenantId() tenantId: string, @CurrentUser() user: AuthUser, @Body('invoiceIds') invoiceIds?: string[]) {
    return this.rules.dispararLote(tenantId, invoiceIds ?? [], user.id);
  }

  /** Mensagem escrita pelo operador (texto livre) para as faturas selecionadas. Todo operador pode. */
  @Post('andamento/mensagem')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO', 'OPERADOR')
  mensagem(
    @TenantId() tenantId: string,
    @CurrentUser() user: AuthUser,
    @Body('invoiceIds') invoiceIds?: string[],
    @Body('texto') texto?: string,
    @Body('channelAccountId') channelAccountId?: string,
    @Body('assunto') assunto?: string,
  ) {
    if (!channelAccountId) throw new BadRequestException('Escolha a conta/número que envia');
    return this.dunning.enviarMensagemLivre(tenantId, invoiceIds ?? [], texto ?? '', channelAccountId, user.id, assunto);
  }

  /** Templates disponíveis pra escolher manualmente no disparo (todo passo de toda régua ativa). */
  @Get('templates-disparo')
  templatesDisparo(@TenantId() tenantId: string) {
    return this.rules.listTemplatesDisparo(tenantId);
  }

  /** Dispara escolhendo manualmente o template e a conta/canal, em vez da etapa atual da régua. */
  @Post('andamento/disparar-com-template')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO', 'OPERADOR')
  dispararComTemplate(
    @TenantId() tenantId: string,
    @CurrentUser() user: AuthUser,
    @Body('invoiceIds') invoiceIds?: string[],
    @Body('stepId') stepId?: string,
    @Body('channelAccountId') channelAccountId?: string,
  ) {
    if (!stepId || !channelAccountId) throw new BadRequestException('Escolha o template e a conta de canal');
    return this.rules.dispararComTemplate(tenantId, invoiceIds ?? [], stepId, channelAccountId, user.id);
  }

  // Carteiras (equipes de cobrança) — configuráveis por tenant. Antes de :id.
  @Get('carteiras')
  listCarteiras(@TenantId() tenantId: string) {
    return this.rules.listCarteiras(tenantId);
  }

  @Post('carteiras')
  @Roles('OWNER', 'ADMIN')
  createCarteira(@TenantId() tenantId: string, @Body() dto: SaveCarteiraDto) {
    return this.rules.createCarteira(tenantId, dto);
  }

  @Put('carteiras/:id')
  @Roles('OWNER', 'ADMIN')
  updateCarteira(@TenantId() tenantId: string, @Param('id') id: string, @Body() dto: SaveCarteiraDto) {
    return this.rules.updateCarteira(tenantId, id, dto);
  }

  @Delete('carteiras/:id')
  @Roles('OWNER', 'ADMIN')
  removeCarteira(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.rules.removeCarteira(tenantId, id);
  }

  @Get('ab/stats')
  abStats(@TenantId() tenantId: string) {
    return this.rules.abStats(tenantId);
  }

  /** Envia um teste do passo Webhook (dados reais de uma cobrança, ou um exemplo). */
  @Post('webhook/teste')
  @Roles('OWNER', 'ADMIN')
  testarWebhook(@TenantId() tenantId: string, @Body() dto: { webhookUrl?: string; template?: string; invoiceId?: string }) {
    return this.rules.testarWebhook(tenantId, dto);
  }

  /** Recursos liberados para o tenant (hoje: passo Webhook). Antes de :id. */
  @Get('recursos')
  async recursos(@TenantId() tenantId: string) {
    return { webhookStep: await this.rules.webhookLiberado(tenantId) };
  }

  // Config da cobrança automática (modo faixa on/off + diagnóstico). Antes de :id.
  @Get('config')
  config(@TenantId() tenantId: string) {
    return this.rules.config(tenantId);
  }

  @Post('config/faixa')
  @Roles('OWNER', 'ADMIN')
  setFaixa(@TenantId() tenantId: string, @Body() dto: SetRiskModeDto) {
    return this.rules.setUsarFaixaRisco(tenantId, dto.usarFaixaRisco);
  }

  @Post('config/regua-padrao')
  @Roles('OWNER', 'ADMIN')
  setReguaPadrao(@TenantId() tenantId: string, @Body() dto: SetDefaultRuleDto) {
    return this.rules.setReguaPadrao(tenantId, dto.ruleId);
  }

  @Post('modelos/:id/clonar')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  clonar(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.rules.cloneNicho(tenantId, id);
  }

  @Get(':id')
  get(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.rules.get(tenantId, id);
  }

  @Post()
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  create(@TenantId() tenantId: string, @Body() dto: SaveRuleDto) {
    return this.rules.create(tenantId, dto);
  }

  @Put(':id')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  update(@TenantId() tenantId: string, @Param('id') id: string, @Body() dto: SaveRuleDto) {
    return this.rules.update(tenantId, id, dto);
  }

  @Delete(':id')
  @Roles('OWNER', 'ADMIN')
  remove(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.rules.remove(tenantId, id);
  }
}
