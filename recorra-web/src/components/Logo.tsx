// Marca NX Cobranças: símbolo "NX" azul (vetorizado a partir da arte oficial)
// + palavra "COBRANÇAS" em texto, que acompanha a cor do tema (claro/escuro).

export const NX_AZUL = '#2C6BC8';

/** Só o símbolo "NX". `size` é a ALTURA. */
export function LogoMark({ size = 32, cor = NX_AZUL }: { size?: number; cor?: string }) {
  return (
    <svg viewBox="0 0 370 140" height={size} width={(size * 370) / 140} aria-hidden="true" className="shrink-0" fill={cor}>
      <path d="M5 135V24Q5 2 27 2Q36 2 44 10L125 92V2H162V114Q162 137 140 137Q130 137 122 129L45 52V135Z" />
      <path d="M173 2H227L365 135H308Z" />
      <path d="M308 2H365L225 135H168Z" />
    </svg>
  );
}

/**
 * Logo completa: símbolo NX + "COBRANÇAS".
 * `size` é a altura do símbolo. `variant` mantido por compatibilidade:
 * 'white' força o texto branco (sobre fundo escuro).
 */
export function Logo({ size = 32, variant = 'auto' }: { size?: number; variant?: 'auto' | 'color' | 'white' }) {
  const corTexto = variant === 'white' ? 'text-white' : 'text-ink';
  return (
    <span role="img" aria-label="NX Cobranças" className="inline-flex shrink-0 items-center" style={{ gap: size * 0.28 }}>
      <LogoMark size={size} />
      <span className={`font-sans font-extrabold uppercase leading-none ${corTexto}`} style={{ fontSize: size * 0.62, letterSpacing: '0.06em' }}>
        Cobranças
      </span>
    </span>
  );
}
