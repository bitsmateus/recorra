import { useEffect, useRef, useState } from 'react';

/** Largura real (px) do contêiner: o SVG é desenhado nela, sem escalar, para ocupar o cartão inteiro. */
export function useLargura<T extends HTMLElement>(minimo = 320, inicial = 720) {
  const ref = useRef<T>(null);
  const [largura, setLargura] = useState(inicial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const medir = () => setLargura(Math.max(minimo, Math.floor(el.clientWidth)));
    medir();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(medir);
    ro.observe(el);
    return () => ro.disconnect();
  }, [minimo]);
  return [ref, largura] as const;
}

/** Passo "redondo" do eixo (1, 2, 2,5 ou 5 × 10^n) — rótulos que batem com as linhas. */
export function passoBonito(bruto: number): number {
  const mag = 10 ** Math.floor(Math.log10(Math.max(bruto, 1)));
  const n = bruto / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * mag;
}

/** Eixo Y com ~3 divisões redondas: devolve o teto e as marcas. */
export function eixoY(maxBruto: number, divisoes = 4) {
  const passo = passoBonito(Math.max(1, maxBruto) / divisoes);
  const max = passo * Math.max(1, Math.ceil(Math.max(1, maxBruto) / passo));
  const ticks = Array.from({ length: Math.round(max / passo) + 1 }, (_, k) => k * passo);
  return { max, ticks };
}

/** Rótulo curto do eixo: 1,5 mil / 2 mi. */
export function rotuloEixo(v: number): string {
  if (v >= 1_000_000) return `${(v / 1_000_000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mi`;
  if (v >= 1000) return `${(v / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mil`;
  return String(Math.round(v));
}
