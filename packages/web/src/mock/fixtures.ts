import type {
  CardId,
  CardRecord,
  DriveRecord,
  IsoUtc,
  Project,
  ProjectId,
  ReportSummary,
  SessionId,
  ApiSessionReport,
  ApiSyncProposal,
  Template,
  TemplateNode,
} from '@dit/shared';
import { DRIVE_LACIE, DRIVE_RAID, DRIVE_T7, GB, TB } from './devices.js';
import { mockHex, mockUuid } from './rng.js';

const iso = (s: string) => s as IsoUtc;

export const PROJECT_LISBON = mockUuid('project-lisbon') as ProjectId;
export const PROJECT_WEDDING = mockUuid('project-wedding') as ProjectId;

export function mockProjects(): Project[] {
  return [
    {
      settings: {
        projectId: PROJECT_LISBON,
        template: 'trip',
        name: 'Lisbon',
        monthLabel: null,
        startDate: '2026-11-04',
        endDate: '2026-11-10',
        zones: [{ zone: 'Europe/Lisbon', fromUtc: null }],
        cameraClocks: [
          { cameraKey: 'sony-a6400-3471', offsetMinutes: 120, source: 'user' },
          { cameraKey: 'dji-fc8482', offsetMinutes: 0, source: 'gps-calibration' },
        ],
        dayCutoff: '04:00',
        renameFiles: true,
        dayNightSplit: { enabled: false, eveningOffsetMinutes: 60 },
        requiredCopies: 2,
      },
      folderName: 'Trip - Lisbon - November 2026',
      templateId: 'builtin-trip',
      createdAt: iso('2026-11-04T07:58:00.000Z'),
      updatedAt: iso('2026-11-08T21:14:00.000Z'),
      drives: [
        { driveId: DRIVE_T7, name: 'T7 Shield 2TB', connected: true },
        { driveId: DRIVE_LACIE, name: 'LaCie Rugged 4TB', connected: true },
      ],
      files: 1184,
      bytes: 214 * GB,
    },
    {
      settings: {
        projectId: PROJECT_WEDDING,
        template: 'event',
        name: 'Ana & Mihai Wedding',
        monthLabel: null,
        startDate: '2026-10-17',
        endDate: '2026-10-18',
        zones: [{ zone: 'Europe/Bucharest', fromUtc: null }],
        cameraClocks: [],
        dayCutoff: '04:00',
        renameFiles: true,
        dayNightSplit: { enabled: true, eveningOffsetMinutes: 60 },
        requiredCopies: 2,
      },
      folderName: 'Event - Ana & Mihai Wedding - October 2026',
      templateId: 'builtin-event',
      createdAt: iso('2026-10-16T18:02:00.000Z'),
      updatedAt: iso('2026-10-19T09:40:00.000Z'),
      drives: [
        { driveId: DRIVE_RAID, name: 'Studio RAID 16TB', connected: false },
        { driveId: DRIVE_LACIE, name: 'LaCie Rugged 4TB', connected: true },
      ],
      files: 3920,
      bytes: 611 * GB,
    },
  ];
}

const n = (
  id: string,
  pattern: string,
  role: TemplateNode['role'],
  children: TemplateNode[] = [],
): TemplateNode => ({
  id,
  pattern,
  role,
  children,
});

export function mockTemplates(): Template[] {
  const dayTree = [
    n('cat', '{Category}', 'category', [n('day', 'Day {Day NN} - {DD.MM.YYYY}', 'day')]),
  ];
  const file = '{YYYYMMDD}_{HHMMSS}_{Camera}_{OriginalName}.{ext}';
  const at = iso('2026-11-01T00:00:00.000Z');
  return [
    {
      id: 'builtin-trip',
      kind: 'trip',
      name: 'Trip',
      builtin: true,
      rootPattern: 'Trip - {Location} - {Month YYYY}',
      tree: dayTree,
      fileNamePattern: file,
      updatedAt: at,
    },
    {
      id: 'builtin-event',
      kind: 'event',
      name: 'Event',
      builtin: true,
      rootPattern: 'Event - {Name} - {Month YYYY}',
      tree: dayTree,
      fileNamePattern: file,
      updatedAt: at,
    },
    {
      id: 'builtin-project',
      kind: 'project',
      name: 'Project',
      builtin: true,
      rootPattern: 'Project - {Name} - {Month YYYY}',
      tree: dayTree,
      fileNamePattern: file,
      updatedAt: at,
    },
    {
      id: 'custom-doc',
      kind: 'project',
      name: 'Documentary (per camera)',
      builtin: false,
      rootPattern: 'Project - {Name} - {Month YYYY}',
      tree: [
        n('cat', '{Category}', 'category', [
          n('day', 'Day {Day NN} - {DD.MM.YYYY}', 'day', [n('cam', '{Camera}', 'camera')]),
        ]),
        n('sel', 'Selects', 'static'),
      ],
      fileNamePattern: file,
      updatedAt: iso('2026-10-02T12:00:00.000Z'),
    },
  ];
}

const session = (k: string) => mockUuid(`session-${k}`) as SessionId;

export function mockReports(): ReportSummary[] {
  return [
    {
      sessionId: session('l3'),
      projectId: PROJECT_LISBON,
      projectName: 'Trip - Lisbon - November 2026',
      startedAt: iso('2026-11-08T21:02:11.000Z'),
      endedAt: iso('2026-11-08T21:31:40.000Z'),
      outcome: 'ok',
      cards: ['CARD-07', 'CARD-09'],
      drives: ['T7 Shield 2TB', 'LaCie Rugged 4TB'],
      files: 412,
      bytes: 61.2 * GB,
    },
    {
      sessionId: session('l2'),
      projectId: PROJECT_LISBON,
      projectName: 'Trip - Lisbon - November 2026',
      startedAt: iso('2026-11-06T22:40:00.000Z'),
      endedAt: iso('2026-11-06T23:05:12.000Z'),
      outcome: 'warnings',
      cards: ['CARD-12'],
      drives: ['T7 Shield 2TB', 'LaCie Rugged 4TB'],
      files: 64,
      bytes: 88.4 * GB,
    },
    {
      sessionId: session('l1'),
      projectId: PROJECT_LISBON,
      projectName: 'Trip - Lisbon - November 2026',
      startedAt: iso('2026-11-05T23:10:00.000Z'),
      endedAt: iso('2026-11-05T23:41:55.000Z'),
      outcome: 'ok',
      cards: ['CARD-07'],
      drives: ['T7 Shield 2TB', 'LaCie Rugged 4TB'],
      files: 371,
      bytes: 48.9 * GB,
    },
    {
      sessionId: session('w2'),
      projectId: PROJECT_WEDDING,
      projectName: 'Event - Ana & Mihai Wedding - October 2026',
      startedAt: iso('2026-10-18T03:12:00.000Z'),
      endedAt: iso('2026-10-18T04:20:31.000Z'),
      outcome: 'errors',
      cards: ['CARD-03', 'CARD-04'],
      drives: ['Studio RAID 16TB', 'LaCie Rugged 4TB'],
      files: 2210,
      bytes: 402 * GB,
    },
    {
      sessionId: session('w1'),
      projectId: PROJECT_WEDDING,
      projectName: 'Event - Ana & Mihai Wedding - October 2026',
      startedAt: iso('2026-10-17T16:30:00.000Z'),
      endedAt: iso('2026-10-17T17:02:09.000Z'),
      outcome: 'ok',
      cards: ['CARD-01'],
      drives: ['Studio RAID 16TB', 'LaCie Rugged 4TB'],
      files: 1710,
      bytes: 209 * GB,
    },
  ];
}

export function mockReportDetail(summary: ReportSummary): ApiSessionReport {
  const errors = summary.outcome === 'errors' ? 2 : 0;
  const excludedProxy = Math.round(summary.files * 0.08);
  const copied = summary.files - errors;
  return {
    ...summary,
    sources: summary.cards.map((c, i) => ({
      cardId: mockUuid(`card-${c}`) as CardId,
      label: c,
      serial: `5A1C-2E0${String(i)}`,
      capacityBytes: 128 * GB,
      generation: 1 + i,
      readerName: 'SanDisk Extreme PRO SD UHS-II',
    })),
    destinations: summary.drives.map((d, i) => ({
      driveId: i === 0 ? DRIVE_T7 : DRIVE_LACIE,
      name: d,
      fsType: 'exfat' as const,
      freeBeforeBytes: (i === 0 ? 1.2 : 2.8) * TB,
      freeAfterBytes: (i === 0 ? 1.2 : 2.8) * TB - summary.bytes,
      avgBytesPerSec: i === 0 ? 248e6 : 141e6,
    })),
    summary: {
      copiedFiles: copied,
      copiedBytes: summary.bytes,
      alreadyPresent: 0,
      duplicates: 3,
      excluded: [
        { reason: 'proxy', files: excludedProxy },
        { reason: 'system', files: 2 },
      ],
      errors,
      retries: errors > 0 ? 7 : 1,
    },
    accounting: summary.cards.map((c) => {
      const total = Math.round(summary.files / summary.cards.length);
      const failed = summary.outcome === 'errors' && c === 'CARD-04' ? 2 : 0;
      return {
        cardLabel: c,
        cardTotal: total + 4,
        copied: total - failed,
        alreadyPresent: 0,
        duplicates: 1,
        excluded: 3,
        failed,
        unreadable: 0,
        balanced: true,
      };
    }),
    timeCorrections: [
      { camera: 'A6400', offsetMinutes: 120, source: 'user (camera on Romanian time)' },
    ],
    integrity: {
      algorithm: 'xxh128',
      alsoMd5: false,
      mhlManifests: summary.drives.map(
        (d) =>
          `${d}/ascmhl/0003_${summary.projectName.replaceAll(' ', '_')}_2026-11-08_210211Z.mhl`,
      ),
      levels: [
        {
          name: 'Source ↔ destination hash (independent re-read)',
          result: errors ? 'fail' : 'pass',
          detail: errors
            ? '2 files failed after 2 retries (CARD-04 read errors)'
            : 'All files matched',
        },
        {
          name: 'ASC MHL v2 manifest written',
          result: 'pass',
          detail: 'Chain updated on every destination',
        },
        { name: 'Cold verify', result: 'skipped', detail: 'Not requested' },
      ],
    },
    narrative:
      errors > 0
        ? 'Two cards were offloaded to Studio RAID and LaCie. CARD-04 produced repeated read errors on two clips (C0451.MP4, C0452.MP4); each was retried three times with smaller blocks and finally marked Unreadable. Everything else verified on both drives. CARD-04 is not safe to format.'
        : `Offloaded ${summary.cards.join(', ')} to ${summary.drives.join(' and ')}. The A6400 clock was on Romanian time (+02:00); the offset was applied to all of its files. Sony proxies (S03) were skipped. Every file verified on both drives; the card(s) are safe to format.`,
    files: {
      html: `/api/reports/${summary.sessionId}/report.html`,
      pdf: `/api/reports/${summary.sessionId}/report.pdf`,
      json: `/api/reports/${summary.sessionId}`,
    },
  };
}

export function mockCards(): CardRecord[] {
  const rows: [string, CardRecord['health'], number, number, string[], boolean][] = [
    ['CARD-01', 'safe-to-format', 1710, 209, ['Sony A7 IV'], false],
    ['CARD-03', 'safe-to-format', 1104, 201, ['Sony A7 IV'], false],
    ['CARD-04', 'errors', 1106, 201, ['Sony FX3'], false],
    ['CARD-07', 'single-copy', 412, 61.2, ['Sony A6400'], true],
    ['CARD-09', 'safe-to-format', 220, 31.4, ['Sony A6400'], false],
    ['CARD-12', 'incomplete', 64, 88.4, ['GoPro HERO12 Black'], true],
  ];
  return rows.map(([label, health, files, gb, cameras, connected], i) => ({
    cardId: mockUuid(`card-${label}`) as CardId,
    shortLabel: label,
    label: i % 2 ? 'Untitled' : 'NO NAME',
    serial: `${mockHex(label, 4).toUpperCase()}-${mockHex(`${label}s`, 4).toUpperCase()}`,
    capacityBytes: (i % 3 === 0 ? 256 : 128) * GB,
    generation: 1 + (i % 3),
    health,
    files,
    bytes: gb * GB,
    verifiedCopies:
      health === 'safe-to-format' ? 2 : health === 'single-copy' ? 1 : health === 'errors' ? 1 : 0,
    cameras,
    firstSeenAt: iso('2026-10-17T16:30:00.000Z'),
    lastSeenAt: iso(connected ? '2026-11-09T08:41:00.000Z' : '2026-11-06T22:40:00.000Z'),
    connected,
  }));
}

export function mockDrives(): DriveRecord[] {
  return [
    {
      driveId: DRIVE_T7,
      name: 'T7 Shield 2TB',
      kind: 'ssd',
      fsType: 'exfat',
      capacityBytes: 2 * TB,
      freeBytes: 1.12 * TB,
      physicalDiskKey: 'S6XANS0W1234',
      files: 1184,
      bytes: 214 * GB,
      projects: ['Trip - Lisbon - November 2026'],
      lastVerifiedAt: iso('2026-11-08T21:31:40.000Z'),
      healthCheckDue: false,
      lastSeenAt: iso('2026-11-09T08:40:00.000Z'),
      connected: true,
    },
    {
      driveId: DRIVE_LACIE,
      name: 'LaCie Rugged 4TB',
      kind: 'hdd',
      fsType: 'exfat',
      capacityBytes: 4 * TB,
      freeBytes: 2.71 * TB,
      physicalDiskKey: 'NAA1B2C3',
      files: 5104,
      bytes: 825 * GB,
      projects: ['Trip - Lisbon - November 2026', 'Event - Ana & Mihai Wedding - October 2026'],
      lastVerifiedAt: iso('2026-07-30T10:00:00.000Z'),
      healthCheckDue: true,
      lastSeenAt: iso('2026-11-09T08:40:00.000Z'),
      connected: true,
    },
    {
      driveId: DRIVE_RAID,
      name: 'Studio RAID 16TB',
      kind: 'hdd',
      fsType: 'apfs',
      capacityBytes: 16 * TB,
      freeBytes: 9.4 * TB,
      physicalDiskKey: 'RAID-PROMISE-01',
      files: 3920,
      bytes: 611 * GB,
      projects: ['Event - Ana & Mihai Wedding - October 2026'],
      lastVerifiedAt: iso('2026-10-19T09:40:00.000Z'),
      healthCheckDue: false,
      lastSeenAt: iso('2026-10-29T17:12:00.000Z'),
      connected: false,
    },
  ];
}

export function mockSyncProposal(projectId: string): ApiSyncProposal {
  const lisbon = projectId === PROJECT_LISBON;
  const id = mockUuid(`sync-${projectId}`);
  return {
    proposalId: id,
    proposalHash: mockHex(`sync-${projectId}`, 64),
    projectId: projectId as ProjectId,
    projectName: lisbon
      ? 'Trip - Lisbon - November 2026'
      : 'Event - Ana & Mihai Wedding - October 2026',
    createdAt: iso('2026-11-09T09:02:00.000Z'),
    replicas: lisbon
      ? [
          {
            driveId: DRIVE_T7,
            name: 'T7 Shield 2TB',
            role: 'master',
            status: 'in-sync',
            connected: true,
            lastSyncedAt: iso('2026-11-08T21:31:40.000Z'),
            files: 1184,
            bytes: 214 * GB,
          },
          {
            driveId: DRIVE_LACIE,
            name: 'LaCie Rugged 4TB',
            role: 'backup',
            status: 'behind',
            connected: true,
            lastSyncedAt: iso('2026-11-07T08:12:00.000Z'),
            files: 1171,
            bytes: 211 * GB,
          },
        ]
      : [
          {
            driveId: DRIVE_RAID,
            name: 'Studio RAID 16TB',
            role: 'master',
            status: 'missing',
            connected: false,
            lastSyncedAt: iso('2026-10-19T09:40:00.000Z'),
            files: 3920,
            bytes: 611 * GB,
          },
          {
            driveId: DRIVE_LACIE,
            name: 'LaCie Rugged 4TB',
            role: 'backup',
            status: 'in-sync',
            connected: true,
            lastSyncedAt: iso('2026-10-19T09:40:00.000Z'),
            files: 3920,
            bytes: 611 * GB,
          },
        ],
    pendingReason: lisbon
      ? null
      : 'Studio RAID 16TB is not connected — sync pending until it is attached',
    actions: lisbon
      ? [
          {
            actionId: 'a1',
            kind: 'copy',
            fromDriveId: DRIVE_T7,
            toDriveId: DRIVE_LACIE,
            path: 'Exports/Lisbon_teaser_v3.mov',
            newPath: null,
            sizeBytes: 4.2 * GB,
            reason: 'New on T7 Shield',
            selectedByDefault: true,
            conflictChoices: null,
          },
          {
            actionId: 'a2',
            kind: 'copy',
            fromDriveId: DRIVE_T7,
            toDriveId: DRIVE_LACIE,
            path: 'Exports/Lisbon_teaser_v3.srt',
            newPath: null,
            sizeBytes: 12_000,
            reason: 'New on T7 Shield',
            selectedByDefault: true,
            conflictChoices: null,
          },
          {
            actionId: 'a3',
            kind: 'move',
            fromDriveId: DRIVE_T7,
            toDriveId: DRIVE_LACIE,
            path: 'Videos/Day 02 - 05.11.2026/20261105_181204_A6400_C0219.MP4',
            newPath: 'Selects/20261105_181204_A6400_C0219.MP4',
            sizeBytes: 1.1 * GB,
            reason: 'Same hash, new path on T7 Shield — moved without re-copy',
            selectedByDefault: true,
            conflictChoices: null,
          },
          {
            actionId: 'a4',
            kind: 'update',
            fromDriveId: DRIVE_T7,
            toDriveId: DRIVE_LACIE,
            path: 'Resolve/Lisbon.drp',
            newPath: null,
            sizeBytes: 38e6,
            reason: 'Modified on T7 Shield — old version kept in _DIT/Versions',
            selectedByDefault: true,
            conflictChoices: null,
          },
          {
            actionId: 'a5',
            kind: 'restore',
            fromDriveId: DRIVE_T7,
            toDriveId: DRIVE_LACIE,
            path: 'Photos/Day 01 - 04.11.2026/20261104_101544_A6400_DSC01852.ARW',
            newPath: null,
            sizeBytes: 24.8e6,
            reason: 'Hash mismatch on LaCie (bit rot?) — restore from the healthy copy',
            selectedByDefault: true,
            conflictChoices: null,
          },
          {
            actionId: 'a6',
            kind: 'conflict',
            fromDriveId: null,
            toDriveId: null,
            path: 'Notes/shotlist.txt',
            newPath: null,
            sizeBytes: 4_100,
            reason: 'Modified differently on both drives — both versions are kept',
            selectedByDefault: false,
            conflictChoices: [DRIVE_T7, DRIVE_LACIE],
          },
          {
            actionId: 'a7',
            kind: 'delete',
            fromDriveId: DRIVE_T7,
            toDriveId: DRIVE_LACIE,
            path: 'Exports/Lisbon_teaser_v1.mov',
            newPath: null,
            sizeBytes: 3.9 * GB,
            reason: 'Deleted on T7 Shield — move to quarantine on LaCie (30 days)?',
            selectedByDefault: false,
            conflictChoices: null,
          },
          {
            actionId: 'a8',
            kind: 'postpone',
            fromDriveId: DRIVE_T7,
            toDriveId: DRIVE_LACIE,
            path: 'Exports/Lisbon_full_v1.mov',
            newPath: null,
            sizeBytes: 11.7 * GB,
            reason: 'Size changing (active export) — postponed',
            selectedByDefault: false,
            conflictChoices: null,
          },
        ]
      : [],
  };
}
