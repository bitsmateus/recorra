import { describe, it, expect } from 'vitest';
import { mensagemFalhaImportacao } from '../src/modules/payments/falha-importacao';

describe('mensagemFalhaImportacao', () => {
  it('chave recusada (401/403)', () => {
    expect(mensagemFalhaImportacao({ response: { status: 401 } })).toMatch(/recusou a chave/);
    expect(mensagemFalhaImportacao({ response: { status: 403 } })).toMatch(/recusou a chave/);
  });
  it('limite de requisições (429)', () => {
    expect(mensagemFalhaImportacao({ response: { status: 429 } })).toMatch(/limitou/);
  });
  it('timeout de rede', () => {
    expect(mensagemFalhaImportacao({ code: 'ECONNABORTED' })).toMatch(/não respondeu/);
  });
  it('erro desconhecido cai na mensagem genérica', () => {
    expect(mensagemFalhaImportacao(new Error('x'))).toMatch(/Verifique as credenciais/);
  });
});
