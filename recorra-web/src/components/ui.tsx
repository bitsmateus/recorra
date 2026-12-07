export function PageTitle({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="surgir mb-7">
      <h1 className="font-display text-[34px] font-semibold leading-[1.05] tracking-tight text-ink md:text-[42px]">{title}</h1>
      {subtitle && <p className="mt-2 max-w-2xl text-sm text-muted">{subtitle}</p>}
    </div>
  );
}

/** Cores de destaque antigas (azul/teal/grafite) viram os tons do tema atual. */
function corDestaque(accent?: string) {
  if (!accent || accent.toUpperCase() === '#16233A') return 'var(--ink)';
  const a = accent.toUpperCase();
  if (a === '#2C6BC8' || a === '#14857C') return 'var(--primary)';
  // Verdes/vermelhos/âmbar fixos somem no escuro: viram os tokens do tema.
  if (a === '#0F6E56' || a === '#1F8A4C') return 'var(--good)';
  if (a === '#EF4444' || a === '#A32D2D' || a === '#B8401F') return 'var(--bad)';
  if (a === '#F0A93B' || a === '#854F0B') return 'var(--warn-text)';
  return accent;
}

export function Metric({ label, value, accent }: { label: string; value: string; accent?: string }) {
  return (
    <div className="surgir rounded-lg border border-line bg-surface p-5">
      <div className="text-xs font-medium text-muted">{label}</div>
      <div className="tabular mt-1.5 text-[28px] font-semibold leading-tight tracking-tight" style={{ color: corDestaque(accent) }}>
        {value}
      </div>
    </div>
  );
}

const bandMap: Record<string, { label: string; bg: string; fg: string; dot: string }> = {
  BOM: { label: 'Bom pagador', bg: 'var(--success-tint)', fg: 'var(--good)', dot: 'var(--good)' },
  ATENCAO: { label: 'Atenção', bg: 'var(--warning-tint)', fg: '#E09A2E', dot: '#F0A93B' },
  RISCO: { label: 'Risco', bg: 'var(--danger-tint)', fg: 'var(--bad)', dot: 'var(--coral)' },
};

export function RiskBadge({ faixa }: { faixa?: string }) {
  const b = bandMap[faixa || ''] || { label: '—', bg: 'var(--canvas)', fg: 'var(--muted)', dot: 'var(--muted)' };
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold"
      style={{ background: b.bg, color: b.fg }}
    >
      <span className="h-2 w-2 rounded-full" style={{ background: b.dot }} />
      {b.label}
    </span>
  );
}

export function brl(v: number): string {
  return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

/** Campo de data com rótulo (De / Até) — evita o input solto e o texto "dd/mm/aaaa" cortado. */
export function CampoData({ rotulo, value, onChange }: { rotulo: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="flex min-w-0 items-center gap-2 text-xs font-medium text-muted">
      <span className="shrink-0">{rotulo}</span>
      <input
        type="date"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="min-w-[8.5rem] flex-1 rounded border border-line px-2 py-2 text-sm font-normal text-ink outline-none focus:border-primary"
      />
    </label>
  );
}
