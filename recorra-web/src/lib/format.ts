/** Formatação de exibição compartilhada (canais, documentos, telefones, passos da régua). */

const CANAIS: Record<string, string> = {
  NX_SYSTEMS: 'NX Systems',
  WHATSAPP_CLOUD: 'WhatsApp Cloud',
  WHATSAPP_EVOLUTION: 'WhatsApp',
  WHATSAPP_UAZAPI: 'WhatsApp',
  WHATSAPP: 'WhatsApp',
  EMAIL: 'E-mail',
  SMS: 'SMS',
  WEBHOOK: 'Webhook',
  HTTP_GENERIC: 'HTTP',
  LIGACAO: 'Ligação',
};

/** Nome amigável do canal ("NX_SYSTEMS" → "NX Systems"). */
export function canalNome(canal?: string | null): string {
  if (!canal) return '—';
  const c = canal.toUpperCase();
  if (CANAIS[c]) return CANAIS[c];
  return canal.replace(/_/g, ' ').toLowerCase().replace(/(^|\s)\S/g, (m) => m.toUpperCase());
}

/** CPF (11) ou CNPJ (14) com máscara; outros tamanhos voltam como vieram. */
export function mascaraDoc(doc?: string | null): string {
  if (!doc) return '—';
  const d = doc.replace(/\D/g, '');
  if (d.length === 11) return d.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
  if (d.length === 14) return d.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
  return doc;
}

/** Telefone brasileiro: (11) 91234-5678 / (11) 1234-5678, com ou sem +55. */
export function mascaraTelefone(tel?: string | null): string {
  if (!tel) return '—';
  let d = tel.replace(/\D/g, '');
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2);
  if (d.length === 11) return d.replace(/(\d{2})(\d{5})(\d{4})/, '($1) $2-$3');
  if (d.length === 10) return d.replace(/(\d{2})(\d{4})(\d{4})/, '($1) $2-$3');
  return tel;
}

/** Passo da régua em dias relativos ao vencimento ("3" → "3 dias após o vencimento"). */
export function rotuloPasso(chave: string): string {
  const n = Number(chave);
  if (!Number.isFinite(n)) return chave;
  if (n === 0) return 'No vencimento';
  const abs = Math.abs(n);
  const dias = `${abs} ${abs === 1 ? 'dia' : 'dias'}`;
  return n < 0 ? `${dias} antes do vencimento` : `${dias} após o vencimento`;
}

/** Retorno por R$ 1: sem custo não há razão a calcular. */
export function rotuloRetorno(custo: number, retorno: number): string {
  return custo > 0 ? `${retorno}x` : '—';
}

/**
 * Data de calendário (vencimento, parcela de acordo): o backend grava como
 * meia-noite UTC. Formatar no fuso do navegador (UTC-3) mostrava o dia anterior.
 */
export function dataVenc(s: string | Date | null | undefined): string {
  if (!s) return '';
  const d = new Date(s);
  return isNaN(d.getTime()) ? '' : d.toLocaleDateString('pt-BR', { timeZone: 'UTC' });
}
