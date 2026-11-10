import type { IsoUtc, ProjectId } from './ids.js';

export type TemplateKind = 'trip' | 'event' | 'project';
export interface ZoneSegment {
  zone: string; // IANA zone
  fromUtc: IsoUtc | null; // null = from project start
}
export interface CameraClock {
  cameraKey: string;
  offsetMinutes: number;
  source: 'user' | 'gps-calibration' | 'reference-photo' | 'default';
}
export interface ProjectSettings {
  projectId: ProjectId;
  template: TemplateKind;
  name: string; // {Location} for trips, {Name} otherwise
  monthLabel: string | null; // override, e.g. "October–November 2026"
  startDate: string; // YYYY-MM-DD in project zone (Day 01)
  endDate: string | null;
  zones: ZoneSegment[]; // at least one
  cameraClocks: CameraClock[];
  dayCutoff: string; // "04:00"
  renameFiles: boolean; // default true
  dayNightSplit: { enabled: boolean; eveningOffsetMinutes: number }; // default {false, 60}
  requiredCopies: number; // default 2
}
