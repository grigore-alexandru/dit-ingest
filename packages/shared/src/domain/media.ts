export type Category = 'photo' | 'video' | 'audio' | 'other';
export type FileRole = 'primary' | 'sidecar' | 'proxy' | 'thumbnail' | 'system' | 'junk';
export type ExcludeReason =
  'junk' | 'system' | 'proxy' | 'thumbnail' | 'user-excluded' | 'os-metadata';
export type TimeSource =
  | 'gps'
  | 'exif-offset'
  | 'exif-camera-offset'
  | 'video-utc'
  | 'video-local'
  | 'sidecar'
  | 'file-mtime'
  | 'user';
export type TimeConfidence = 'high' | 'medium' | 'low' | 'none';
