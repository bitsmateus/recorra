import { describe, it, expect } from 'vitest';
import { resolverVencimento } from '../src/modules/payments/vencimento';

const d = (s: string) => new Date(s);

describe('resolverVencimento (dueDate x originalDueDate do Asaas)', () => {
  it('sem data original: usa o dueDate', () => {
    expect(resolverVencimento({ vencimento: d('2027-01-15'), hoje: d('2026-12-10') })).toEqual(d('2027-01-15'));
  });

  it('remarcação de parcela futura (quarta -> sexta): usa a data nova', () => {
    // Caso Locaqui: LocaSmart mostra 15/01/2027, Asaas guarda original 13/01/2027.
    expect(resolverVencimento({
      vencimento: d('2027-01-15'), vencimentoOriginal: d('2027-01-13'),
      vencimentoLocal: d('2027-01-13'), hoje: d('2026-12-10'),
    })).toEqual(d('2027-01-15'));
  });

  it('remarcação: entre a data antiga e a nova não vira vencida', () => {
    expect(resolverVencimento({
      vencimento: d('2027-01-15'), vencimentoOriginal: d('2027-01-13'),
      vencimentoLocal: d('2027-01-15'), hoje: d('2027-01-14'),
    })).toEqual(d('2027-01-15'));
    // no próprio dia novo também segue a data nova
    expect(resolverVencimento({
      vencimento: d('2027-01-15'), vencimentoOriginal: d('2027-01-13'),
      vencimentoLocal: d('2027-01-15'), hoje: d('2027-01-15'),
    })).toEqual(d('2027-01-15'));
  });

  it('rolagem de multa de fatura já vencida aqui: mantém a original', () => {
    expect(resolverVencimento({
      vencimento: d('2026-12-10'), vencimentoOriginal: d('2026-12-05'),
      vencimentoLocal: d('2026-12-05'), hoje: d('2026-12-10'),
    })).toEqual(d('2026-12-05'));
  });

  it('rolagem em fatura ainda não importada (dueDate = hoje): usa a original', () => {
    expect(resolverVencimento({
      vencimento: d('2026-12-10'), vencimentoOriginal: d('2026-12-05'), hoje: d('2026-12-10'),
    })).toEqual(d('2026-12-05'));
  });

  it('fatura nova remarcada para o futuro depois da data antiga: usa a nova', () => {
    expect(resolverVencimento({
      vencimento: d('2026-12-20'), vencimentoOriginal: d('2026-12-05'), hoje: d('2026-12-10'),
    })).toEqual(d('2026-12-20'));
  });

  it('data antecipada: usa o dueDate', () => {
    expect(resolverVencimento({
      vencimento: d('2027-01-11'), vencimentoOriginal: d('2027-01-13'), hoje: d('2026-12-10'),
    })).toEqual(d('2027-01-11'));
  });

  it('fatura gravada com a data antiga que já passou, data nova no futuro: corrige para a nova', () => {
    // Quarta 09/12 remarcada para sexta 11/12; a NX tinha gravado 09/12. Hoje 10/12.
    expect(resolverVencimento({
      vencimento: d('2026-12-11'), vencimentoOriginal: d('2026-12-09'),
      vencimentoLocal: d('2026-12-09'), hoje: d('2026-12-10'),
    })).toEqual(d('2026-12-11'));
  });

  it('remarcada e depois vencida: conta o atraso da data remarcada, não da primeira', () => {
    // Caso Brenda (Locaqui): 25/12 remarcada para 30/12. Em 31/12 voltava para 25/12 e
    // pulava os lembretes D+1 e D+2.
    expect(resolverVencimento({
      vencimento: d('2026-12-30'), vencimentoOriginal: d('2026-12-25'),
      vencimentoLocal: d('2026-12-30'), hoje: d('2026-12-31'),
    })).toEqual(d('2026-12-30'));
  });

  it('remarcada, vencida e rolada com multa todo dia: a data não anda nem volta', () => {
    let local = d('2026-12-30');
    for (const hoje of ['2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']) {
      local = resolverVencimento({
        vencimento: d(hoje), vencimentoOriginal: d('2026-12-25'), vencimentoLocal: local, hoje: d(hoje),
      });
      expect(local).toEqual(d('2026-12-30'));
    }
  });

  it('do cadastro ao atraso: remarcada antes de vencer passa por D0, D+1, D+2 e D+3', () => {
    let local = d('2026-12-25');
    const atraso: number[] = [];
    for (const hoje of ['2026-12-24', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']) {
      const due = hoje > '2026-12-30' ? hoje : '2026-12-30';
      local = resolverVencimento({
        vencimento: d(due), vencimentoOriginal: d('2026-12-25'), vencimentoLocal: local, hoje: d(hoje),
      });
      atraso.push((d(hoje).getTime() - local.getTime()) / 86400000);
    }
    expect(atraso).toEqual([-6, 0, 1, 2, 3]);
  });

  it('vencida aqui e remarcada de novo para o futuro: usa a data nova', () => {
    expect(resolverVencimento({
      vencimento: d('2027-01-05'), vencimentoOriginal: d('2026-12-25'),
      vencimentoLocal: d('2026-12-30'), hoje: d('2026-12-31'),
    })).toEqual(d('2027-01-05'));
  });

  it('data gravada fora do intervalo original..nova: corrige pelo limite', () => {
    expect(resolverVencimento({
      vencimento: d('2026-12-31'), vencimentoOriginal: d('2026-12-25'),
      vencimentoLocal: d('2026-12-20'), hoje: d('2026-12-31'),
    })).toEqual(d('2026-12-25'));
    expect(resolverVencimento({
      vencimento: d('2026-12-28'), vencimentoOriginal: d('2026-12-25'),
      vencimentoLocal: d('2026-12-30'), hoje: d('2026-12-31'),
    })).toEqual(d('2026-12-28'));
  });
});
