import { describe, it, expect, vi } from 'vitest';
import { sugerirNome, nomeValidoMeta, variaveisDoCorpo, erroMeta, numerosDaWaba } from '../src/modules/channels/meta-graph';

describe('nome do template (regras da Meta)', () => {
  it('tira acentos e pontuação, junta com underscore', () => {
    expect(sugerirNome('Cobrança Atrasada — Ação!')).toBe('cobranca_atrasada_acao');
  });

  it('o nome sugerido é sempre válido para a Meta', () => {
    for (const t of ['Boleto gerado', 'Última chance!', 'Aviso 3 dias', 'ÁÉÍÓÚ ção']) {
      expect(nomeValidoMeta(sugerirNome(t))).toBe(true);
    }
  });

  it('rejeita nome com maiúscula, espaço ou hífen', () => {
    expect(nomeValidoMeta('Boleto')).toBe(false);
    expect(nomeValidoMeta('boleto gerado')).toBe(false);
    expect(nomeValidoMeta('boleto-gerado')).toBe(false);
    expect(nomeValidoMeta('boleto_gerado')).toBe(true);
  });

  it('rejeita nome vazio', () => {
    expect(nomeValidoMeta('')).toBe(false);
  });
});

describe('variáveis do corpo', () => {
  it('extrai na ordem e sem repetir', () => {
    expect(variaveisDoCorpo('Olá {{1}}, valor {{2}} vence {{3}}. Confere {{1}}.')).toEqual([1, 2, 3]);
  });

  it('ordena mesmo fora de sequência', () => {
    expect(variaveisDoCorpo('{{3}} {{1}} {{2}}')).toEqual([1, 2, 3]);
  });

  it('corpo sem variável devolve vazio', () => {
    expect(variaveisDoCorpo('Sem variáveis aqui')).toEqual([]);
  });
});

describe('erroMeta', () => {
  it('traduz token inválido (code 190)', () => {
    const e = { isAxiosError: true, response: { data: { error: { code: 190, message: 'Invalid OAuth token' } } } };
    expect(erroMeta(e)).toContain('Token sem acesso');
  });

  it('traduz falta de permissão (code 200)', () => {
    const e = { isAxiosError: true, response: { data: { error: { code: 200, message: 'Permissions error' } } } };
    expect(erroMeta(e)).toContain('Sem permissão');
  });

  it('prefere a mensagem para o usuário quando a Meta manda', () => {
    const e = { isAxiosError: true, response: { data: { error: { code: 100, message: 'tecnico', error_user_msg: 'Nome já existe' } } } };
    expect(erroMeta(e)).toBe('Nome já existe');
  });
});

describe('números da WABA', () => {
  it('lê os números da conta e ignora os incompletos', async () => {
    const axios = (await import('axios')).default;
    const spy = vi.spyOn(axios, 'get').mockResolvedValueOnce({
      data: { data: [
        { id: '111', display_phone_number: '+55 11 91111-1111', verified_name: 'Loja A' },
        { id: '222', display_phone_number: '+55 11 92222-2222' },
        { id: '333' },
      ] },
    });
    const r = await numerosDaWaba({ wabaId: 'W1', token: 't', versao: '21.0', origem: 'x' });
    expect(spy.mock.calls[0][0]).toBe('https://graph.facebook.com/v21.0/W1/phone_numbers');
    expect(r).toEqual([
      { id: '111', numero: '+55 11 91111-1111', nome: 'Loja A' },
      { id: '222', numero: '+55 11 92222-2222' },
    ]);
    spy.mockRestore();
  });
});
