// Branded ids (UUID v4 strings unless noted)
export type Brand<T, B extends string> = T & { readonly __brand: B };
export type CardId = Brand<string, 'CardId'>;
export type DriveId = Brand<string, 'DriveId'>; // from _DIT/drive.json
export type ProjectId = Brand<string, 'ProjectId'>; // from _DIT/project.json
export type SessionId = Brand<string, 'SessionId'>;
export type PlanId = Brand<string, 'PlanId'>;
export type JobId = Brand<string, 'JobId'>;
export type FileHash = Brand<string, 'FileHash'>; // xxh128, 32 lowercase hex chars
export type IsoUtc = Brand<string, 'IsoUtc'>; // e.g. 2026-11-02T22:30:12.000Z
