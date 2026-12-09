import { describe, expect, it } from 'vitest';
import { ChannelType } from '@prisma/client';
import {
  cidadeDesligada, contaDaCidade, lerDisparosPorCidade, normalizarCidade, regraDaCidade, RoteamentoCidade,
} from '../src/modules/channels/cidade-envio';

function ctx(over: Partial<RoteamentoCidade['pref']> = {}, contas: [string, ChannelType][] = [['numA', 'NX_SYSTEMS'], ['numB', 'WHATSAPP_CLOUD']]): RoteamentoCidade {
  return {
    pref: {
      ativo: true,
      cidades: [
        { cidade: 'São José', channelAccountId: 'numA', disparosAtivos: true },
        { cidade: 'Palhoça', channelAccountId: 'numB', disparosAtivos: true },
        { cidade: 'Biguaçu', channelAccountId: null, disparosAtivos: false },
      ],
      ...over,
    },
    contas: new Map(contas.map(([id, canal]) => [id, { id, canal }])),
  };
}

describe('normalizarCidade', () => {
  it('ignora acento, caixa e espaços', () => {
    expect(normalizarCidade('  São   JOSÉ ')).toBe('sao jose');
    expect(normalizarCidade('sao jose')).toBe('sao jose');
    expect(normalizarCidade(null)).toBe('');
  });
});

describe('lerDisparosPorCidade', () => {
  it('padrão é desligado e sem cidades', () => {
    expect(lerDisparosPorCidade(null)).toEqual({ ativo: false, cidades: [] });
    expect(lerDisparosPorCidade({ outraCoisa: 1 })).toEqual({ ativo: false, cidades: [] });
  });
  it('descarta linhas inválidas e assume disparos ligados', () => {
    const p = lerDisparosPorCidade({ disparosPorCidade: { ativo: true, cidades: [{ cidade: ' X ', channelAccountId: '' }, { cidade: '' }, null] } });
    expect(p).toEqual({ ativo: true, cidades: [{ cidade: 'X', channelAccountId: null, disparosAtivos: true }] });
  });
});

describe('roteamento por cidade', () => {
  it('número da cidade passa por cima (comparação sem acento/caixa)', () => {
    expect(contaDaCidade(ctx(), 'SAO JOSE', 'WHATSAPP_CLOUD')).toEqual({ id: 'numA', canal: 'NX_SYSTEMS' });
    expect(contaDaCidade(ctx(), 'palhoca', 'NX_SYSTEMS')).toEqual({ id: 'numB', canal: 'WHATSAPP_CLOUD' });
  });

  it('chave geral desligada: nada muda', () => {
    const c = ctx({ ativo: false });
    expect(contaDaCidade(c, 'São José', 'NX_SYSTEMS')).toBeNull();
    expect(cidadeDesligada(c, 'Biguaçu')).toBeNull();
  });

  it('cidade sem regra, cliente sem cidade ou canal que não é WhatsApp: segue o número padrão', () => {
    expect(contaDaCidade(ctx(), 'Florianópolis', 'NX_SYSTEMS')).toBeNull();
    expect(contaDaCidade(ctx(), null, 'NX_SYSTEMS')).toBeNull();
    expect(contaDaCidade(ctx(), 'São José', 'EMAIL')).toBeNull();
    expect(contaDaCidade(ctx(), 'São José', 'SMS')).toBeNull();
  });

  it('número removido ou desligado cai no padrão em vez de travar', () => {
    expect(contaDaCidade(ctx({}, [['numB', 'WHATSAPP_CLOUD']]), 'São José', 'NX_SYSTEMS')).toBeNull();
  });

  it('cidade com disparos desligados', () => {
    expect(cidadeDesligada(ctx(), 'biguacu')).toBe('Biguaçu');
    expect(cidadeDesligada(ctx(), 'São José')).toBeNull();
    expect(regraDaCidade(ctx(), 'Biguaçu')?.channelAccountId).toBeNull();
  });
});
