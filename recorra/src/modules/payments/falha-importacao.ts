/**
 * Traduz a falha da importação do gateway numa mensagem que o usuário consegue
 * agir. O corpo da resposta do gateway e a stack ficam só no log do servidor.
 */
export function mensagemFalhaImportacao(e: unknown): string {
  const err = e as { code?: string; response?: { status?: number }; name?: string; constructor?: { name?: string } } | null;
  const status = err?.response?.status;
  if (status === 401 || status === 403) {
    return 'o gateway recusou a chave de API (inválida, revogada ou sem permissão). Confira a chave em Configurações > Gateways ou desative essa conta se ela não é mais usada.';
  }
  if (status === 429) return 'o gateway limitou as requisições (muitas chamadas seguidas). Tente de novo em alguns minutos.';
  if (status && status >= 500) return 'o gateway está instável (erro do lado dele). Tente de novo em alguns minutos.';
  if (status === 404) return 'o endereço do gateway não foi encontrado. Confira se a conta é de produção ou sandbox em Configurações > Gateways.';
  if (err?.code && ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN'].includes(err.code)) {
    return 'o gateway não respondeu a tempo. Tente de novo em alguns minutos.';
  }
  const nome = err?.constructor?.name ?? err?.name ?? '';
  if (nome.startsWith('PrismaClient')) return 'erro ao gravar os dados importados. O detalhe ficou no log do servidor.';
  return 'falha ao importar do gateway. Verifique as credenciais e tente novamente.';
}
