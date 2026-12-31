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
 * Os dois podem acontecer na MESMA fatura: remarcada de 25 para 30 e, depois de
 * vencer no dia 30, atualizada com multa. O `originalDueDate` continua 25, mas o
 * atraso conta do dia 30. Por isso, depois que a fatura vence aqui, vale a data que
 * já estava gravada (a última combinada), e não a primeira de todas.
 *
 * Regra: data nova no futuro sempre vale. Data nova que já chegou só é rolagem se a
 * fatura já estava vencida do nosso lado: aí a data gravada fica como está. Numa
 * fatura que ainda não conhecemos não há data gravada, então vale a original.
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

  // Data nova ainda no futuro: é remarcação. A rolagem de multa nunca joga para
  // frente. Isto também corrige faturas que ficaram gravadas com a data antiga.
  if (vencimento.getTime() > hoje.getTime()) return vencimento;

  // Data nova é hoje ou já passou. Fatura que não conhecíamos: tratada como rolagem.
  if (!vencimentoLocal) return vencimentoOriginal;
  // Ainda não tinha vencido aqui: é remarcação para uma data que acabou de chegar.
  if (vencimentoLocal.getTime() >= hoje.getTime()) return vencimento;
  // Já estava vencida aqui: mantém a data gravada, que é a última combinada. Fora do
  // intervalo original..nova ela não veio do gateway, então corrige pelo limite mais próximo.
  if (vencimentoLocal.getTime() < vencimentoOriginal.getTime()) return vencimentoOriginal;
  if (vencimentoLocal.getTime() > vencimento.getTime()) return vencimento;
  return vencimentoLocal;
}
