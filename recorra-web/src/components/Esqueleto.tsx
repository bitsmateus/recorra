/** Blocos cinza pulsantes: mostram a forma da tela enquanto os dados carregam. */
export function Esqueleto({ className = 'h-4 w-full' }: { className?: string }) {
  return <div aria-hidden="true" className={`animate-pulse rounded-lg bg-canvas ${className}`} />;
}

/** Esqueleto de página: título, cartões de métrica e uma tabela. */
export function EsqueletoPagina({ metricas = 4, linhas = 6 }: { metricas?: number; linhas?: number }) {
  return (
    <div role="status" aria-label="Carregando" aria-busy="true">
      <div className="mb-7">
        <Esqueleto className="h-9 w-56" />
        <Esqueleto className="mt-3 h-4 w-80 max-w-full" />
      </div>
      {metricas > 0 && (
        <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
          {Array.from({ length: metricas }).map((_, i) => <Esqueleto key={i} className="h-24" />)}
        </div>
      )}
      <div className="rounded-lg border border-line bg-surface p-4">
        <Esqueleto className="mb-4 h-5 w-40" />
        <div className="space-y-3">
          {Array.from({ length: linhas }).map((_, i) => <Esqueleto key={i} className="h-9" />)}
        </div>
      </div>
      <span className="sr-only">Carregando…</span>
    </div>
  );
}

/** Linhas de tabela em esqueleto (dentro de <tbody>). */
export function EsqueletoLinhas({ colunas, linhas = 6 }: { colunas: number; linhas?: number }) {
  return (
    <>
      {Array.from({ length: linhas }).map((_, i) => (
        <tr key={i} aria-hidden="true">
          <td colSpan={colunas} className="px-4 py-2"><Esqueleto className="h-8" /></td>
        </tr>
      ))}
    </>
  );
}
