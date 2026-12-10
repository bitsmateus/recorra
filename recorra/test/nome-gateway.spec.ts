import { describe, it, expect } from 'vitest';
import { nomeGateway, normalizarApelido } from '../src/modules/payments/nome-gateway';

describe('nome do gateway: "Asaas - (nome)"', () => {
  it('monta com prefixo fixo', () => {
    expect(nomeGateway({ provider: 'ASAAS', apelido: 'Matriz' })).toBe('Asaas - Matriz');
  });
  it('sem nome: só o gateway', () => {
    expect(nomeGateway({ provider: 'ASAAS', apelido: null })).toBe('Asaas');
    expect(nomeGateway({ provider: 'ASAAS', apelido: '   ' })).toBe('Asaas');
  });
  it('não duplica o prefixo se a pessoa digitar', () => {
    expect(normalizarApelido('ASAAS', 'Asaas - Filial Centro')).toBe('Filial Centro');
    expect(normalizarApelido('ASAAS', 'ASAAS: Filial')).toBe('Filial');
    expect(normalizarApelido('ASAAS', 'asaas')).toBeNull();
    expect(nomeGateway({ provider: 'ASAAS', apelido: 'Asaas - Asaas - X' })).toBe('Asaas - X');
  });
  it('mantém nomes que só começam parecido', () => {
    expect(normalizarApelido('ASAAS', 'Asaas2 loja')).toBe('Asaas2 loja');
  });
  it('limita o tamanho e junta espaços', () => {
    expect(normalizarApelido('ASAAS', '  Loja   Norte  ')).toBe('Loja Norte');
    expect(normalizarApelido('ASAAS', 'x'.repeat(100))?.length).toBe(60);
  });
});
