/**
 * "Por que não enviou?" — explica, para UMA fatura, o que a rodada diária da régua
 * decide sobre ela. Espelha as mesmas checagens de `DunningService.runForTenant`
 * (na mesma ordem), sem efeito colateral. Puro: o serviço junta os fatos e chama.
 */

export type SituacaoDiagnostico = 'BLOQUEADA' | 'AGUARDANDO' | 'ENVIADA_HOJE' | 'SEM_ETAPA' | 'ATENCAO';

export interface FatosDiagnostico {
  /** Hora local (0-23) no fuso do tenant, agora. */
  horaLocal: number;
  /** Hora da rodada diária da régua (worker). */
  horaRodada: number;
  /** Dias desde o vencimento (negativo = antes), calculado como na rodada. */
  dia: number;
  /** Data (dd/mm) que corresponde a um deslocamento de dias a partir do vencimento. */
  dataDoDia: (offset: number) => string;
  fatura: {
    status: string;
    gestaoCobranca: string;
    contestada: boolean;
    /** A fatura entrou no sistema hoje depois da rodada? */
    entrouDepoisDaRodadaHoje: boolean;
    /** Data (dd/mm) em que a fatura entrou no sistema. */
    entrouEm: string;
    /** Dias desde o vencimento no dia em que a fatura entrou (negativo = antes). */
    diaQueEntrou: number;
  };
  cliente: {
    ativo: boolean;
    /** dd/mm da promessa de pagamento ainda em vigor, ou null. */
    promessaAte: string | null;
    cobrancaPausada: boolean;
    contratoEncerrado: boolean;
    temContato: boolean;
  };
  cobrancaAutomaticaAtiva: boolean;
  /** Nome da cidade com disparos desligados, ou null. */
  cidadeDesligada: string | null;
  usarFaixaRisco: boolean;
  faixa: string | null;
  regua: { nome: string; maxMsgsDia: number | null; etapas: { offsetDias: number; canal: string }[] } | null;
  /** Canais em que o cliente revogou o consentimento. */
  optOut: string[];
  /** Mensagens (não ignoradas) que o cliente já recebeu hoje, de qualquer fatura. */
  enviadasHojeCliente: number;
  /** A régua já criou disparo hoje para esta fatura? */
  disparoHoje: boolean;
  /** A régua já criou algum disparo automático para esta fatura, em qualquer dia? */
  algumDisparoRegua: boolean;
}

export interface Diagnostico {
  situacao: SituacaoDiagnostico;
  titulo: string;
  detalhes: string[];
  regua: string | null;
  /** Descrição do dia de hoje para esta fatura (ex.: "1 dia depois do vencimento"). */
  hoje: string;
  /** Etapas da régua, em ordem (ex.: "dia do vencimento — 08/12"). */
  etapas: string[];
}

export function descreverDia(d: number): string {
  if (d === 0) return 'dia do vencimento';
  const n = Math.abs(d);
  return `${n} dia${n === 1 ? '' : 's'} ${d < 0 ? 'antes' : 'depois'} do vencimento`;
}

const LABEL_GESTAO: Record<string, string> = {
  LEGADO: 'A fatura está como Legado: fica no histórico, fora da cobrança automática.',
  PAUSADA: 'A cobrança desta fatura está pausada.',
};

export function diagnosticar(f: FatosDiagnostico): Diagnostico {
  const etapasRegua = [...new Set((f.regua?.etapas ?? []).filter((e) => e.canal !== 'WEBHOOK').map((e) => e.offsetDias))].sort((a, b) => a - b);
  const base = {
    regua: f.regua?.nome ?? null,
    hoje: descreverDia(f.dia),
    etapas: etapasRegua.map((o) => `${descreverDia(o)} — ${f.dataDoDia(o)}`),
  };
  const bloqueio = (titulo: string, ...detalhes: string[]): Diagnostico => ({ situacao: 'BLOQUEADA', titulo, detalhes, ...base });

  // 1) Elegibilidade da fatura e do cliente (filtro da consulta da rodada).
  if (f.fatura.status !== 'PENDENTE' && f.fatura.status !== 'VENCIDA') {
    return bloqueio(`A fatura está ${f.fatura.status.toLowerCase()}: a régua só cobra fatura em aberto.`);
  }
  if (f.fatura.gestaoCobranca !== 'ATIVA') {
    return bloqueio(LABEL_GESTAO[f.fatura.gestaoCobranca] ?? `Gestão da cobrança: ${f.fatura.gestaoCobranca}.`, 'Na tela Cobranças dá para trazer a fatura de volta para a gestão ativa.');
  }
  if (f.fatura.contestada) return bloqueio('A fatura está contestada: a régua não cobra até a contestação ser resolvida.');
  if (!f.cliente.ativo) return bloqueio('O cliente está inativo.');

  // 2) Liga/desliga geral do tenant (campanha "Cobrança automática").
  if (!f.cobrancaAutomaticaAtiva) return bloqueio('A cobrança automática está pausada para toda a empresa.', 'Religue em Campanhas › Cobrança automática.');

  // 3) Pausas do cliente.
  if (f.cliente.promessaAte) return bloqueio(`O cliente tem promessa de pagamento até ${f.cliente.promessaAte}: a régua não cobra até lá.`);
  if (f.cliente.cobrancaPausada) return bloqueio('A cobrança está desligada para este cliente.', 'Religue na linha do tempo do cliente.');
  if (f.cliente.contratoEncerrado) return bloqueio('O cliente tem a etiqueta "contrato encerrado": a régua não envia, a equipe cobra à mão.');

  // 4) Disparos por cidade.
  if (f.cidadeDesligada) return bloqueio(`A cidade ${f.cidadeDesligada} está com os disparos desligados.`, 'Religue em Canais › Disparos por cidade.');

  // 5) Qual régua vale para o cliente.
  if (!f.regua) {
    if (f.usarFaixaRisco) {
      return bloqueio(
        f.faixa ? `Nenhuma régua ativa atende a faixa de risco ${f.faixa} deste cliente.` : 'Nenhuma régua ativa atende este cliente (faixa de risco ainda não calculada).',
        'Crie ou ative uma régua para essa faixa, ou uma régua "para todas as faixas".',
      );
    }
    return bloqueio('Não há nenhuma régua ativa.', 'Ative uma régua em Réguas.');
  }
  if (!f.cliente.temContato) return bloqueio('O cliente não tem telefone nem e-mail: não há para onde enviar.', 'Complete o cadastro (Clientes › Cadastro incompleto).');

  // 6) Agenda: a régua só envia no dia EXATO de uma etapa.
  const etapasHoje = (f.regua.etapas ?? []).filter((e) => e.offsetDias === f.dia && e.canal !== 'WEBHOOK');
  if (etapasHoje.length) {
    if (f.disparoHoje) return { situacao: 'ENVIADA_HOJE', titulo: 'A régua já enviou hoje para esta fatura.', detalhes: ['Confira o resultado em Disparos.'], ...base };
    if (f.horaLocal < f.horaRodada) {
      return { situacao: 'AGUARDANDO', titulo: `Hoje (${descreverDia(f.dia)}) tem etapa: vai sair na rodada das ${f.horaRodada}h.`, detalhes: [], ...base };
    }
    const canais = etapasHoje.map((e) => e.canal);
    if (canais.every((c) => f.optOut.includes(c))) {
      return bloqueio('O cliente pediu para não receber mensagens no canal da etapa de hoje (opt-out).');
    }
    if (f.regua.maxMsgsDia && f.regua.maxMsgsDia > 0 && f.enviadasHojeCliente >= f.regua.maxMsgsDia) {
      return bloqueio(
        `O cliente já recebeu ${f.enviadasHojeCliente} mensagem(ns) hoje, o limite diário da régua (${f.regua.maxMsgsDia}).`,
        'Com várias faturas em aberto, as outras usaram o limite do dia.',
      );
    }
    if (f.fatura.entrouDepoisDaRodadaHoje) {
      return {
        situacao: 'ATENCAO', titulo: `A fatura entrou no sistema depois da rodada das ${f.horaRodada}h de hoje: a etapa de hoje não sai.`,
        detalhes: [proximaEtapa(f, etapasRegua) ?? 'A régua não tem outra etapa depois de hoje.'], ...base,
      };
    }
    return {
      situacao: 'ATENCAO', titulo: 'Hoje tem etapa e a rodada já passou, mas nada foi criado para esta fatura.',
      detalhes: [
        'Pode ser que a data de vencimento tenha mudado depois da rodada (ex.: o ERP recalculou multa e juros) ou que o cliente/fatura estivesse bloqueado na hora.',
        'Se precisar, use "Disparar agora" na Esteira.',
      ],
      ...base,
    };
  }

  // 7) Hoje não tem etapa.
  const detalhes: string[] = [];
  const perdidas = etapasRegua.filter((o) => o < f.dia);
  if (perdidas.length && !f.algumDisparoRegua) {
    const antesDeEntrar = perdidas.filter((o) => o < f.fatura.diaQueEntrou);
    if (antesDeEntrar.length === perdidas.length) {
      detalhes.push(`As etapas anteriores (${perdidas.map(descreverDia).join(', ')}) já tinham passado quando a fatura entrou no sistema, em ${f.fatura.entrouEm}.`);
    } else {
      detalhes.push(`As etapas anteriores (${perdidas.map(descreverDia).join(', ')}) passaram sem envio. Provável: a data de vencimento mudou (ex.: recálculo de multa e juros no ERP) ou o cliente/fatura estava bloqueado naqueles dias.`);
    }
  }
  const prox = proximaEtapa(f, etapasRegua);
  if (prox) {
    return { situacao: 'AGUARDANDO', titulo: `Hoje é ${descreverDia(f.dia)} e a régua "${f.regua.nome}" não tem etapa nesse dia.`, detalhes: [prox, ...detalhes], ...base };
  }
  return {
    situacao: 'SEM_ETAPA',
    titulo: etapasRegua.length
      ? `A régua "${f.regua.nome}" não tem mais etapas depois de hoje (${descreverDia(f.dia)}): esta fatura não recebe mais mensagens automáticas.`
      : `A régua "${f.regua.nome}" não tem etapas de envio.`,
    detalhes: [...detalhes, 'Para continuar cobrando, adicione etapas na régua ou cobre manualmente pela Esteira.'],
    ...base,
  };
}

function proximaEtapa(f: FatosDiagnostico, etapas: number[]): string | null {
  const prox = etapas.find((o) => o > f.dia);
  if (prox === undefined) return null;
  const faltam = prox - f.dia;
  return `Próximo envio: ${descreverDia(prox)}, em ${f.dataDoDia(prox)} (daqui a ${faltam} dia${faltam === 1 ? '' : 's'}), na rodada das ${f.horaRodada}h.`;
}
