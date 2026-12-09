import { describe, expect, it } from 'vitest';
import { descreverDia, diagnosticar, FatosDiagnostico } from '../src/modules/dunning/diagnostico';

function fatos(over: Partial<FatosDiagnostico> = {}): FatosDiagnostico {
  return {
    horaLocal: 14,
    horaRodada: 9,
    dia: 1,
    dataDoDia: (o) => `D${o >= 0 ? '+' : ''}${o}`,
    fatura: { status: 'VENCIDA', gestaoCobranca: 'ATIVA', contestada: false, entrouDepoisDaRodadaHoje: false, entrouEm: '01/12', diaQueEntrou: -7 },
    cliente: { ativo: true, promessaAte: null, cobrancaPausada: false, contratoEncerrado: false, temContato: true },
    cobrancaAutomaticaAtiva: true,
    cidadeDesligada: null,
    usarFaixaRisco: false,
    faixa: null,
    regua: { nome: 'Padrão', maxMsgsDia: null, etapas: [{ offsetDias: -2, canal: 'NX_SYSTEMS' }, { offsetDias: 0, canal: 'NX_SYSTEMS' }, { offsetDias: 3, canal: 'NX_SYSTEMS' }] },
    optOut: [],
    enviadasHojeCliente: 0,
    disparoHoje: false,
    algumDisparoRegua: true,
    ...over,
  };
}

describe('descreverDia', () => {
  it('fala o dia como o operador entende', () => {
    expect(descreverDia(0)).toBe('dia do vencimento');
    expect(descreverDia(1)).toBe('1 dia depois do vencimento');
    expect(descreverDia(-3)).toBe('3 dias antes do vencimento');
  });
});

describe('diagnóstico "por que não enviou?"', () => {
  it('cidade com disparos desligados', () => {
    const d = diagnosticar(fatos({ cidadeDesligada: 'Uberaba' }));
    expect(d.situacao).toBe('BLOQUEADA');
    expect(d.titulo).toContain('Uberaba');
  });

  it('sem etapa hoje: diz quando é o próximo envio', () => {
    const d = diagnosticar(fatos());
    expect(d.situacao).toBe('AGUARDANDO');
    expect(d.titulo).toContain('1 dia depois do vencimento');
    expect(d.detalhes[0]).toContain('3 dias depois do vencimento');
    expect(d.detalhes[0]).toContain('D+3');
    expect(d.detalhes[0]).toContain('daqui a 2 dias');
  });

  it('etapas anteriores perdidas sem nenhum envio: aponta a provável mudança de vencimento', () => {
    const d = diagnosticar(fatos({ algumDisparoRegua: false }));
    expect(d.detalhes.join(' ')).toMatch(/vencimento mudou/);
  });

  it('etapas anteriores já tinham passado quando a fatura entrou', () => {
    const d = diagnosticar(fatos({ algumDisparoRegua: false, fatura: { ...fatos().fatura, diaQueEntrou: 1, entrouEm: '09/12' } }));
    expect(d.detalhes.join(' ')).toContain('quando a fatura entrou no sistema, em 09/12');
  });

  it('sem mais etapas', () => {
    expect(diagnosticar(fatos({ dia: 10 })).situacao).toBe('SEM_ETAPA');
  });

  it('etapa hoje antes da rodada: vai sair às 9h', () => {
    const d = diagnosticar(fatos({ dia: 0, horaLocal: 7 }));
    expect(d.situacao).toBe('AGUARDANDO');
    expect(d.titulo).toContain('9h');
  });

  it('etapa hoje já enviada', () => {
    expect(diagnosticar(fatos({ dia: 0, disparoHoje: true })).situacao).toBe('ENVIADA_HOJE');
  });

  it('etapa hoje mas a fatura entrou depois da rodada', () => {
    const d = diagnosticar(fatos({ dia: 0, fatura: { ...fatos().fatura, entrouDepoisDaRodadaHoje: true } }));
    expect(d.situacao).toBe('ATENCAO');
    expect(d.titulo).toContain('depois da rodada');
  });

  it('limite diário e opt-out na etapa de hoje', () => {
    const limite = diagnosticar(fatos({ dia: 0, enviadasHojeCliente: 2, regua: { ...fatos().regua!, maxMsgsDia: 2 } }));
    expect(limite.titulo).toContain('limite diário');
    expect(diagnosticar(fatos({ dia: 0, optOut: ['NX_SYSTEMS'] })).titulo).toContain('opt-out');
  });

  it('bloqueios na mesma ordem da rodada', () => {
    expect(diagnosticar(fatos({ fatura: { ...fatos().fatura, status: 'PAGA' } })).titulo).toContain('paga');
    expect(diagnosticar(fatos({ fatura: { ...fatos().fatura, gestaoCobranca: 'LEGADO' } })).titulo).toContain('Legado');
    expect(diagnosticar(fatos({ cobrancaAutomaticaAtiva: false })).titulo).toContain('pausada para toda a empresa');
    expect(diagnosticar(fatos({ cliente: { ...fatos().cliente, promessaAte: '15/12' } })).titulo).toContain('15/12');
    expect(diagnosticar(fatos({ cliente: { ...fatos().cliente, cobrancaPausada: true } })).titulo).toContain('desligada para este cliente');
    expect(diagnosticar(fatos({ regua: null, usarFaixaRisco: true, faixa: 'RISCO' })).titulo).toContain('RISCO');
    expect(diagnosticar(fatos({ cliente: { ...fatos().cliente, temContato: false } })).titulo).toContain('telefone nem e-mail');
  });
});
