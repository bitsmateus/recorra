import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import IORedis from 'ioredis';

/** Estado da sincronização de fontes (gateway + ERP) de um tenant. */
export interface SyncJobEstado {
  emCurso: boolean;
  iniciadoEm: string;
  terminadoEm?: string;
  resultado?: Record<string, unknown>;
  erro?: string;
}

/**
 * Guarda o andamento da sincronização no Redis para que qualquer réplica da API
 * responda o status (a sync roda em uma e o polling pode cair em outra).
 * Se o Redis estiver fora, cai para memória local: a sync funciona igual, só o
 * acompanhamento fica restrito à réplica que a iniciou.
 */
@Injectable()
export class SyncJobStore implements OnModuleDestroy {
  /** Sync "em curso" há mais que isto é tratada como travada (queda do servidor). */
  static readonly TRAVADO_MS = 30 * 60_000;
  private static readonly TTL_S = 24 * 3600;
  private readonly logger = new Logger(SyncJobStore.name);
  private readonly memoria = new Map<string, SyncJobEstado>();
  private redis: IORedis | null = null;

  private cliente(): IORedis {
    if (!this.redis) {
      // REDIS_URL já é validada no boot (config/env); lida aqui para não acoplar
      // o import do módulo à configuração (testes rodam sem .env).
      this.redis = new IORedis(process.env.REDIS_URL ?? '', { maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: false });
      this.redis.on('error', () => undefined);
    }
    return this.redis;
  }

  private chave(tenantId: string) {
    return `recorra:sync-fontes:${tenantId}`;
  }

  async ler(tenantId: string): Promise<SyncJobEstado | null> {
    try {
      const raw = await this.cliente().get(this.chave(tenantId));
      if (raw) return JSON.parse(raw) as SyncJobEstado;
      return this.memoria.get(tenantId) ?? null;
    } catch {
      return this.memoria.get(tenantId) ?? null;
    }
  }

  async gravar(tenantId: string, estado: SyncJobEstado): Promise<void> {
    this.memoria.set(tenantId, estado);
    try {
      await this.cliente().set(this.chave(tenantId), JSON.stringify(estado), 'EX', SyncJobStore.TTL_S);
    } catch (e) {
      this.logger.warn(`Redis indisponível para status da sincronização: ${String(e)}`);
    }
  }

  /** Há sincronização rodando de verdade (ignora estado preso por queda). */
  static rodando(estado: SyncJobEstado | null, agora = Date.now()): boolean {
    if (!estado?.emCurso) return false;
    return agora - new Date(estado.iniciadoEm).getTime() < SyncJobStore.TRAVADO_MS;
  }

  async onModuleDestroy() {
    await this.redis?.quit().catch(() => undefined);
  }
}
