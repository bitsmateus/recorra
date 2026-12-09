import { ChannelType } from '@prisma/client';

/**
 * Disparos por cidade: cada cidade sai por um número de WhatsApp próprio, e uma
 * cidade pode ficar com os disparos desligados.
 * Fica em `Tenant.config.disparosPorCidade` (mesmo padrão de Tenant.config.pagamentoRecebido).
 *
 * Regras:
 *  - Chave geral `ativo` desligada = nada muda (comportamento de antes).
 *  - Cidade com número: o número da cidade PASSA POR CIMA do número da etapa da
 *    régua e da campanha (só nos canais WhatsApp; e-mail/SMS seguem como estão).
 *  - Cidade com `disparosAtivos=false`: régua, campanha e confirmação de pagamento
 *    não saem para clientes dela. Envio manual do operador continua permitido.
 *  - Cliente sem cidade ou de cidade não configurada: número da etapa/campanha (padrão).
 */
export interface CidadeEnvio {
  /** Nome como o operador vê (ex.: "São José"). A comparação usa `normalizarCidade`. */
  cidade: string;
  /** Conta de WhatsApp que envia para esta cidade. null = número padrão. */
  channelAccountId: string | null;
  /** false = disparos automáticos desligados para esta cidade. */
  disparosAtivos: boolean;
}

export interface DisparosPorCidadePref {
  ativo: boolean;
  cidades: CidadeEnvio[];
}

export const DISPAROS_POR_CIDADE_PADRAO: DisparosPorCidadePref = { ativo: false, cidades: [] };

/** Canais da família WhatsApp: os únicos que o roteamento por cidade troca. */
export const CANAIS_WHATSAPP: ChannelType[] = ['WHATSAPP_CLOUD', 'WHATSAPP_EVOLUTION', 'WHATSAPP_UAZAPI', 'NX_SYSTEMS'];
export const ehWhatsapp = (c: ChannelType | string | null | undefined) => !!c && CANAIS_WHATSAPP.includes(c as ChannelType);

/** "São José " / "SAO  JOSE" / "são josé" → "sao jose". */
export function normalizarCidade(s: string | null | undefined): string {
  return (s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Lê a preferência de um `Tenant.config` cru, aplicando os padrões e descartando lixo. */
export function lerDisparosPorCidade(config: unknown): DisparosPorCidadePref {
  const cfg = (config ?? {}) as { disparosPorCidade?: Partial<DisparosPorCidadePref> };
  const raw = cfg.disparosPorCidade ?? {};
  const cidades = Array.isArray(raw.cidades) ? raw.cidades : [];
  return {
    ativo: raw.ativo === true,
    cidades: cidades
      .filter((c) => c && typeof c.cidade === 'string' && normalizarCidade(c.cidade))
      .map((c) => ({
        cidade: c.cidade.trim(),
        channelAccountId: typeof c.channelAccountId === 'string' && c.channelAccountId ? c.channelAccountId : null,
        disparosAtivos: c.disparosAtivos !== false,
      })),
  };
}

/** Contexto de roteamento de um tenant: preferência + contas WhatsApp ativas. */
export interface RoteamentoCidade {
  pref: DisparosPorCidadePref;
  /** Contas WhatsApp ATIVAS do tenant, por id. */
  contas: Map<string, { id: string; canal: ChannelType }>;
}

/** Regra da cidade do cliente — só quando a chave geral está ligada. */
export function regraDaCidade(ctx: RoteamentoCidade | null | undefined, cidade: string | null | undefined): CidadeEnvio | null {
  if (!ctx?.pref.ativo) return null;
  const chave = normalizarCidade(cidade);
  if (!chave) return null;
  return ctx.pref.cidades.find((c) => normalizarCidade(c.cidade) === chave) ?? null;
}

/** Nome da cidade se os disparos automáticos dela estão desligados; senão null. */
export function cidadeDesligada(ctx: RoteamentoCidade | null | undefined, cidade: string | null | undefined): string | null {
  const r = regraDaCidade(ctx, cidade);
  return r && !r.disparosAtivos ? r.cidade : null;
}

/**
 * Conta que deve enviar para o cliente desta cidade, ou null (= segue o número
 * da etapa/campanha). Só troca dentro da família WhatsApp e só para conta ativa:
 * número removido/desligado cai no padrão em vez de travar o envio.
 */
export function contaDaCidade(
  ctx: RoteamentoCidade | null | undefined, cidade: string | null | undefined, canal: ChannelType | string | null | undefined,
): { id: string; canal: ChannelType } | null {
  if (!ehWhatsapp(canal)) return null;
  const r = regraDaCidade(ctx, cidade);
  if (!r?.channelAccountId) return null;
  return ctx!.contas.get(r.channelAccountId) ?? null;
}
