import { Body, Controller, Delete, Get, Param, Post, Put, UseGuards } from '@nestjs/common';
import { ChannelType } from '@prisma/client';
import { JwtAuthGuard } from '@/common/auth/jwt-auth.guard';
import { RolesGuard } from '@/common/auth/roles.guard';
import { Roles } from '@/common/auth/roles.decorator';
import { TenantId } from '@/common/auth/current-user.decorator';
import { ConnectionsService } from './connections.service';
import { CidadeEnvioService } from './cidade-envio.service';
import { DisparosPorCidadeDto } from './cidade-envio.dto';

@Controller('canais')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ConnectionsController {
  constructor(
    private readonly connections: ConnectionsService,
    private readonly cidades: CidadeEnvioService,
  ) {}

  @Get()
  list(@TenantId() tenantId: string) {
    return this.connections.list(tenantId);
  }

  @Post()
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  criar(@TenantId() tenantId: string, @Body() dto: { canal: ChannelType; apelido: string; credentials?: Record<string, unknown> }) {
    return this.connections.criar(tenantId, dto);
  }

  /** Disparos por cidade: qual número de WhatsApp atende cada cidade, e cidades com disparos desligados. */
  @Get('disparos-por-cidade')
  disparosPorCidade(@TenantId() tenantId: string) {
    return this.cidades.obter(tenantId);
  }

  @Put('disparos-por-cidade')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  salvarDisparosPorCidade(@TenantId() tenantId: string, @Body() dto: DisparosPorCidadeDto) {
    return this.cidades.salvar(tenantId, dto);
  }

  @Post('testar')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  testar(@Body() dto: { canal: ChannelType; credentials?: Record<string, unknown> }) {
    return this.connections.testar(dto);
  }

  /** Valida as credenciais do WhatsApp Cloud na Meta (não salva nada, não envia mensagem). */
  @Post('testar-whatsapp')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  testarWhatsApp(@Body() dto: { credentials?: Record<string, unknown> }) {
    return this.connections.testarWhatsAppCloud(dto);
  }

  /** Envia um e-mail de teste com as credenciais informadas (não salva nada). */
  @Post('testar-email')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  testarEmail(@Body() dto: { credentials?: Record<string, unknown>; para?: string }) {
    return this.connections.testarEmail(dto);
  }

  /** Importa/atualiza os canais do NX (oficiais e não oficiais) como conexões na Recorrai. */
  @Post('sincronizar-nx')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  sincronizarNx(@TenantId() tenantId: string) {
    return this.connections.sincronizarNx(tenantId);
  }

  /** Define (ou limpa) o token da WABA de um canal NX, usado para gerenciar templates na Meta. */
  @Put(':id/token-waba')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  tokenWaba(@TenantId() tenantId: string, @Param('id') id: string, @Body() dto: { token?: string; wabaId?: string }) {
    return this.connections.definirTokenWaba(tenantId, id, dto);
  }

  /** Número/identificação exibida da conta (ex.: linha 1000) — aparece nos disparos e relatórios. */
  @Put(':id/numero')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  numero(@TenantId() tenantId: string, @Param('id') id: string, @Body('numero') numero?: string) {
    return this.connections.definirNumero(tenantId, id, numero);
  }

  /**
   * Webhook do chat NX desta conta (itens 6/7: fila da responsável + contato manual
   * da atendente). Gera o token na primeira vez; `novo: true` troca o token (a URL
   * antiga para de funcionar). Devolve só o caminho — o painel monta com o host da API.
   */
  @Post(':id/webhook-nx')
  @Roles('OWNER', 'ADMIN')
  webhookNx(@TenantId() tenantId: string, @Param('id') id: string, @Body('novo') novo?: boolean) {
    return this.connections.webhookNx(tenantId, id, novo === true);
  }

  /** Últimas transferências de fila e contatos do chat recebidos por esta conta (diagnóstico). */
  @Get(':id/webhook-nx/eventos')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  eventosNx(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.connections.eventosNx(tenantId, id);
  }

  @Get(':id/qrcode')
  qrcode(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.connections.qrcode(tenantId, id);
  }

  @Get(':id/status')
  status(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.connections.status(tenantId, id);
  }

  @Delete(':id')
  @Roles('OWNER', 'ADMIN', 'FINANCEIRO')
  remove(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.connections.remove(tenantId, id);
  }
}
