export interface CameraIdentity {
  make: string | null;
  model: string | null;
  bodySerial: string | null;
}

function norm(v: string | null): string {
  return (v ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toUpperCase();
}

/**
 * Stable key of a camera body: `MAKE|MODEL|SERIAL` (NFC, upper-case). Without a serial the key identifies the
 * model only (`MAKE|MODEL|`). `UNKNOWN||` when nothing identifies the camera.
 */
export function cameraKeyFor(id: CameraIdentity): string {
  const make = norm(id.make);
  const model = norm(id.model);
  if (make === '' && model === '') return 'UNKNOWN||';
  return `${make}|${model}|${norm(id.bodySerial)}`;
}

/** Model-level part of a camera key (`MAKE|MODEL`), shared by all bodies of the same model. */
export function modelKeyFor(id: Pick<CameraIdentity, 'make' | 'model'>): string {
  return `${norm(id.make)}|${norm(id.model)}`;
}
