import type { DriveId, IsoUtc } from './ids.js';

// Content of <root>/_DIT/drive.json
export interface DriveFile {
  schema: 1;
  driveId: DriveId;
  volumeUuid: string | null;
  name: string;
  createdAt: IsoUtc;
}
