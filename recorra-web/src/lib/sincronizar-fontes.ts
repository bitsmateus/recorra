import { api } from '@/lib/api';

export interface ResultadoSincronizacao {
  clientes: number;
  clientesAtualizados: number;
  faturas: number;
  faturasAtualizadas: number;
  erpIniciados: number;
  erros: string[];
}

/** Estado guardado no servidor (24h): a última sincronização ou a que está rodando. */
export interface EstadoSincronizacao {
  emCurso: boolean;
  iniciadoEm?: string;
  terminadoEm?: string;
  resultado?: ResultadoSincronizacao;
  erro?: string;
}

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function lerStatusSincronizacao(): Promise<EstadoSincronizacao> {
  return api<EstadoSincronizacao>('/cobrancas/sincronizar/status');
}

/**
 * Acompanha a sincronização que está rodando no servidor até ela terminar e
 * devolve o estado final. Serve tanto para a que acabou de ser disparada quanto
 * para retomar uma que já estava rodando quando a página abriu.
 */
export async function acompanharSincronizacao(opts: { limiteMs?: number } = {}): Promise<EstadoSincronizacao> {
  const limite = Date.now() + (opts.limiteMs ?? 20 * 60_000);
  let falhasSeguidas = 0;
  while (Date.now() < limite) {
    await esperar(3000);
    let st: EstadoSincronizacao;
    try {
      st = await lerStatusSincronizacao();
      falhasSeguidas = 0;
    } catch (e) {
      // Oscilação de rede durante o acompanhamento não derruba a sync do servidor.
      if (++falhasSeguidas >= 5) throw e;
      continue;
    }
    if (!st.emCurso) return st;
  }
  throw new Error('A sincronização segue rodando no servidor. Atualize a página em alguns minutos.');
}

/**
 * Inicia a sincronização de fontes (gateway + ERP) e acompanha até terminar.
 * Ela roda em segundo plano no servidor: em contas grandes leva minutos e uma
 * requisição única era cortada pelo proxy.
 */
export async function sincronizarFontesAteTerminar(opts: { limiteMs?: number } = {}): Promise<ResultadoSincronizacao> {
  await api('/cobrancas/sincronizar', { method: 'POST' });
  const st = await acompanharSincronizacao(opts);
  if (st.erro) throw new Error(st.erro);
  if (st.resultado) return st.resultado;
  throw new Error('Não foi possível obter o resultado da sincronização.');
}

/** "0 cliente(s) novo(s) · 49 atualizado(s) · 0 cobrança(s) nova(s) · 205 atualizada(s)" */
export function resumoSincronizacao(r: ResultadoSincronizacao): string {
  return [
    `${r.clientes} cliente(s) novo(s)`,
    r.clientesAtualizados ? `${r.clientesAtualizados} atualizado(s)` : '',
    `${r.faturas} cobrança(s) nova(s)`,
    r.faturasAtualizadas ? `${r.faturasAtualizadas} atualizada(s)` : '',
  ].filter(Boolean).join(' · ');
}

/** Mensagem completa do resultado (sucesso, avisos por conta e ERP). */
export function mensagemSincronizacao(r: ResultadoSincronizacao): string {
  const erp = r.erpIniciados ? ' · sincronização do ERP em segundo plano (atualize em instantes)' : '';
  const base = `✓ Sincronizado: ${resumoSincronizacao(r)}${erp}.`;
  return r.erros?.length ? `${base} ⚠️ ${r.erros.join('; ')}` : base;
}
