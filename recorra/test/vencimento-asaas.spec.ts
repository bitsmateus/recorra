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
});
