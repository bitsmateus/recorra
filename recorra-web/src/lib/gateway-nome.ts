/**
 * Nome das contas de gateway: o prefixo do gateway é fixo ("Asaas - ") e o usuário
 * só escolhe o nome da conta. Mesma regra do backend (modules/payments/nome-gateway).
 */
export const GATEWAY_LABEL: Record<string, string> = {
  ASAAS: 'Asaas',
  MERCADO_PAGO: 'Mercado Pago',
  EFI: 'Efí',
  STRIPE: 'Stripe',
  BANCO_INTER: 'Banco Inter',
  SICOOB: 'Sicoob',
  SICREDI: 'Sicredi',
  BANCO_BRASIL: 'Banco do Brasil',
};

export const APELIDO_MAX = 60;

const escapar = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function gatewayLabel(provider: string): string {
  return GATEWAY_LABEL[provider] ?? provider;
}

export function normalizarApelido(provider: string, apelido: string | null | undefined): string {
  if (apelido == null) return '';
  let s = String(apelido).replace(/\s+/g, ' ').trim();
  for (const n of [GATEWAY_LABEL[provider], provider].filter(Boolean) as string[]) {
    s = s.replace(new RegExp(`^${escapar(n)}\\s*[-–—:·|]\\s*`, 'i'), '').trim();
    if (s.toLowerCase() === n.toLowerCase()) s = '';
  }
  return s.slice(0, APELIDO_MAX).trim();
}

/** "Asaas - Matriz" (ou só "Asaas" quando a conta não tem nome). */
export function nomeGateway(g: { provider?: string | null; apelido?: unknown }): string {
  const provider = String(g.provider ?? '');
  const nome = normalizarApelido(provider, typeof g.apelido === 'string' ? g.apelido : '');
  return nome ? `${gatewayLabel(provider)} - ${nome}` : gatewayLabel(provider);
}
