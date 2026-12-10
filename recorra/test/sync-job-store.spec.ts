import { describe, it, expect } from 'vitest';
import { SyncJobStore } from '../src/modules/payments/sync-job.store';

describe('SyncJobStore.rodando', () => {
  const agora = Date.parse('2026-12-10T12:00:00Z');
  it('sem estado ou terminado: não está rodando', () => {
    expect(SyncJobStore.rodando(null, agora)).toBe(false);
    expect(SyncJobStore.rodando({ emCurso: false, iniciadoEm: '2026-12-10T11:59:00Z' }, agora)).toBe(false);
  });
  it('em curso recente: rodando', () => {
    expect(SyncJobStore.rodando({ emCurso: true, iniciadoEm: '2026-12-10T11:55:00Z' }, agora)).toBe(true);
  });
  it('em curso há mais de 30 min (queda do servidor): liberado', () => {
    expect(SyncJobStore.rodando({ emCurso: true, iniciadoEm: '2026-12-10T11:00:00Z' }, agora)).toBe(false);
  });
});
