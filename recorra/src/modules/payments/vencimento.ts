/**
 * Decide qual vencimento vale para a régua quando o Asaas devolve `dueDate` e
 * `originalDueDate` diferentes. O Asaas preenche `originalDueDate` em QUALQUER
 * alteração de vencimento, e há dois motivos bem diferentes para isso:
 *
 * 1. Rolagem de cobrança vencida: o ERP (ex.: LocaSmartPro) soma multa/juros e
 *    empurra o `dueDate` para hoje. Aqui vale a data ORIGINAL; senão a fatura
 *    "vence de novo" todo dia e a régua de atraso nunca dispara.
 * 2. Remarcação antes de vencer: o cliente troca o dia do aluguel (ex.: de quarta
 *    para sexta) e o ERP move as parcelas futuras. Aqui vale o `dueDate` NOVO;
 *    usar a original mostra a data errada e, pior, a fatura "vence" no dia antigo.
 *
 * Regra: a original só manda quando ela já passou E a fatura já estava vencida do
 * nosso lado (ou, numa fatura que ainda não conhecemos, quando o `dueDate` novo
 * também já chegou — típico da rolagem). Em qualquer outro caso vale o `dueDate`.
 *
 * Datas comparadas em meia-noite UTC (igual ao que é gravado na fatura).
 */
export function resolverVencimento(args: {
  /** `dueDate` atual do gateway. */
  vencimento: Date;
  /** `originalDueDate` do gateway, quando houver. */
  vencimentoOriginal?: Date | null;
  /** Vencimento já gravado na fatura local (sync anterior), se ela existir. */
  vencimentoLocal?: Date | null;
  /** Meia-noite UTC de hoje. */
  hoje: Date;
}): Date {
  const { vencimento, vencimentoOriginal, vencimentoLocal, hoje } = args;
  if (!vencimentoOriginal || isNaN(vencimentoOriginal.getTime())) return vencimento;
  // Data foi antecipada (ou não mudou): não é rolagem de multa.
  if (vencimentoOriginal.getTime() >= vencimento.getTime()) return vencimento;
  // A data original ainda não chegou: foi remarcação de parcela futura.
  if (vencimentoOriginal.getTime() >= hoje.getTime()) return vencimento;

  if (vencimentoLocal) {
    // Já conhecíamos a fatura: só é rolagem se ela já estava vencida aqui.
    return vencimentoLocal.getTime() < hoje.getTime() ? vencimentoOriginal : vencimento;
  }
  // Fatura nova: rolagem empurra o dueDate para hoje; remarcação, para o futuro.
  return vencimento.getTime() <= hoje.getTime() ? vencimentoOriginal : vencimento;
}
