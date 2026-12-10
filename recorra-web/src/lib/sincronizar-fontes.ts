import { api } from '@/lib/api';

export interface ResultadoSincronizacao {
  clientes: number;
  clientesAtualizados: number;
  faturas: number;
  faturasAtualizadas: number;
  erpIniciados: number;
  erros: string[];
}

interface EstadoSync {
  emCurso: boolean;
  resultado?: ResultadoSincronizacao;
  erro?: string;
}

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Inicia a sincronização de fontes (gateway + ERP) e acompanha até terminar.
 * Ela roda em segundo plano no servidor: em contas grandes leva minutos e uma
 * requisição única era cortada pelo proxy.
 */
export async function sincronizarFontesAteTerminar(opts: { limiteMs?: number } = {}): Promise<ResultadoSincronizacao> {
  const limite = Date.now() + (opts.limiteMs ?? 20 * 60_000);
  await api('/cobrancas/sincronizar', { method: 'POST' });
  let falhasSeguidas = 0;
  while (Date.now() < limite) {
    await esperar(3000);
    let st: EstadoSync;
    try {
      st = await api<EstadoSync>('/cobrancas/sincronizar/status');
      falhasSeguidas = 0;
    } catch (e) {
      // Oscilação de rede durante o acompanhamento não derruba a sync do servidor.
      if (++falhasSeguidas >= 5) throw e;
      continue;
    }
    if (st.emCurso) continue;
    if (st.erro) throw new Error(st.erro);
    if (st.resultado) return st.resultado;
    throw new Error('Não foi possível obter o resultado da sincronização.');
  }
  throw new Error('A sincronização segue rodando no servidor. Atualize a página em alguns minutos.');
}
