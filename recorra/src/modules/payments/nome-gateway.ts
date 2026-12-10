/** Nome de exibição de cada gateway (fixo; o usuário só escolhe o nome da conta). */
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

/**
 * Limpa o nome da conta digitado pelo usuário. O prefixo do gateway é fixo e
 * montado na exibição ("Asaas - Matriz"), então se a pessoa digitar
 * "Asaas - Matriz" guardamos só "Matriz" (evita "Asaas - Asaas - Matriz").
 * Vazio vira null (a conta aparece só como "Asaas").
 */
export function normalizarApelido(provider: string, apelido: string | null | undefined): string | null {
  if (apelido == null) return null;
  let s = String(apelido).replace(/\s+/g, ' ').trim();
  const nomes = [GATEWAY_LABEL[provider], provider].filter(Boolean) as string[];
  for (const n of nomes) {
    s = s.replace(new RegExp(`^${escapar(n)}\\s*[-–—:·|]\\s*`, 'i'), '').trim();
    if (s.toLowerCase() === n.toLowerCase()) s = '';
  }
  s = s.slice(0, APELIDO_MAX).trim();
  return s || null;
}

/** "Asaas - Matriz" (ou só "Asaas" quando a conta não tem nome). */
export function nomeGateway(acc: { provider: string; apelido?: string | null }): string {
  const base = GATEWAY_LABEL[acc.provider] ?? acc.provider;
  const nome = normalizarApelido(acc.provider, acc.apelido);
  return nome ? `${base} - ${nome}` : base;
}
