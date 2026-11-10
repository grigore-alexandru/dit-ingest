# Video (and still) capture timestamps: what cameras really write

Research for DIT Ingest's day-sorting. Date: 2026-11-09. Tooling checked: ExifTool 13.61 (bundled in `exiftool-vendored.pl`), `exiftool-vendored` 39.2.0 (latest on npm at time of writing).

Our model: `real UTC = camera wall-clock − camera clock offset`, then `day = UTC → project IANA zone`.

## Confidence legend

| Level | Meaning |
| --- | --- |
| **V-src** | Verified from an authoritative primary source: ExifTool docs or ExifTool source code written by Phil Harvey (PH), a manufacturer or standards spec, AOSP or Apple OSS source, or `exiftool-vendored` source. |
| **V-test** | Verified by our own test in this session, on the real A6400 ARW fixtures or on synthetic ffmpeg-made MP4/MOV files. |
| **C-high** | Community reports: several independent reports agree, or one report includes raw dumps that show it directly. |
| **C-low** | One anecdotal report, conflicting reports, or our inference. Must be confirmed with a sample before we rely on it. |

---

## 0. TL;DR

1. **Never treat QuickTime `CreateDate` as having one meaning.** The QuickTime spec says UTC. Apple, Android, Canon and newer Sony, Nikon Z and some DJI bodies do write UTC. GoPro, older Nikon and older Sony, Panasonic (seen on a GH5M2) and some DJI bodies write the **camera wall-clock**. ExifTool deliberately assumes nothing (V-src). The only exception is Canon CR3, which ExifTool always treats as UTC.
2. **A "UTC" value written by the camera is only as good as the camera's zone setting.** The camera computes it as wall-clock minus *its configured* offset. If someone sets the clock to Romanian time but leaves the zone menu on, say, London, the "UTC" is wrong by the difference. **Do not subtract our "camera clock offset" from a camera-computed UTC field**: that double-corrects. The time profile must say per tag whether it holds *wall-clock* or *camera-UTC*. See §1.
3. **Prefer a field that carries an explicit offset** when there is one:
   - Sony `XML:CreationDateValue` (embedded in the MP4 and in the `M01.XML` sidecar)
   - Apple `Keys:CreationDate`
   - Panasonic `Keys:PanasonicSemi-ProMetadataXml` → `<CreationDate>`
   - EXIF `OffsetTimeOriginal`
   - GoPro `TimeZone` (GPMF `TZON`)

   The offset tells us what the camera *believed*. We can then check it against the user-declared clock zone.
4. **GPS time is the only clock-independent truth.** Sources: GoPro `GPSU`/`GPS9`, DJI `djmd` `GPSDateTime`, Insta360 trailer GPS, Sony `SonyDateTime2` (older bodies), EXIF `GPSDateStamp`+`GPSTimeStamp`. Use it to *measure* the camera clock offset; don't make it the primary key. Ignore `Composite:GPSDateTime` values that ExifTool *approximates* from `CreateDate`: those depend on the host TZ.
5. **Start vs. end:**
   - Android writes `CreateDate` at **stop**. That is the end of recording, in UTC (V-src, AOSP).
   - ExifTool's own code treats DJI telemetry files as "CreateDate at end" (V-src).
   - Filesystem mtime ≈ end of recording (V-src, exFAT spec).
   - For day-sorting, subtract `Duration` when a profile says "end". This matters for clips that cross midnight.
6. **Sony A6400 stills (our fixtures):** ARW has `DateTimeOriginal` plus `OffsetTime*` (EXIF 0231, firmware v2.00), and **no `SubSecTime*`**. All 169 samples say `+01:00`. The mtime disagrees with that by exactly 2 h, so at least one of the two is not the real offset. See §5.
7. **exiftool-vendored defaults are wrong for us:**
   - `defaultVideosToUTC: true` stamps every zoneless video date as UTC.
   - `backfillTimezones` plus GPS then *shifts the displayed wall-clock* (V-test).
   - `useMWG: true` silently merges `OffsetTime*` into `DateTimeOriginal`.
   - The default `-fast` skips the Insta360 trailer.

   Use the config in §4.4.

---

## 1. The model we need: "wall-clock" vs "camera-UTC"

Every camera has one clock (wall-clock `W`) and, in most bodies, a zone or "area" setting `Z_cam` with an optional DST flag. Fields are written either as:

- **wall-clock**: `W`, with no zone. Examples: EXIF `DateTimeOriginal`, GoPro/DJI-drone `CreateDate`.
- **wall-clock + offset**: `W` with `Z_cam`. Examples: `OffsetTimeOriginal`, Sony XML `CreationDate`, Apple `Keys:CreationDate`.
- **camera-UTC**: `W − Z_cam`. Example: Sony/Canon/Apple/Android QuickTime `CreateDate`.

The user declares the zone the clock was *actually* set to, `Z_decl` (e.g. Europe/Bucharest). Then:

| Field kind | Correct UTC |
| --- | --- |
| wall-clock | `W` interpreted in `Z_decl` (IANA-aware, so DST is handled) |
| wall-clock + offset | `W` interpreted in `Z_decl`. If the offset ≠ `Z_decl`'s offset at that instant, **flag** it: the camera's zone menu was wrong. |
| camera-UTC | `value + Z_cam − Z_decl(at W)`. When `Z_cam` is unknown (no offset field in the file), assume `Z_cam == Z_decl`, i.e. the value is already UTC. Mark confidence lower. |

Phones get network time, so `Z_decl` is irrelevant for them: their UTC is real. **Confidence: C-low.** This is our derivation, but it follows directly from the V-src facts below.

---

## 2. QuickTime `CreateDate` / `MediaCreateDate` / `TrackCreateDate` per maker

The spec and ExifTool:

- ExifTool documents: "According to the specification, integer-format QuickTime date/time tags should be stored as UTC. Unfortunately, digital cameras often store local time values instead... by default ExifTool does not assume a time zone." **V-src** — [QuickTime tags](https://exiftool.org/TagNames/QuickTime.html), [ExifTool API: QuickTimeUTC](https://exiftool.org/ExifTool.html#QuickTimeUTC)
- CR3 exception: "(all CR3 files store UTC times - PH)". ExifTool always converts CR3 QuickTime dates from UTC to the host local time, with or without `QuickTimeUTC`. **V-src** — ExifTool `lib/Image/ExifTool/QuickTime.pm` (`%timeInfo`, `ValueConv`), ExifTool 13.61.
- `CreateDate`, `MediaCreateDate` and `TrackCreateDate` are normally identical (V-test on synthetic files; C-high from dumps in the forum threads cited below). Treat a mismatch as a warning sign. On iPhone, `CreateDate` can be later than the real capture time (edited files, some unedited ones) — C-low, [forum msg 80803](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=80803).

> Note: exiftool.org/forum was offline during this research. Forum citations use web.archive.org copies of the same `msg=` URLs.

| Maker / family | QuickTime `CreateDate` holds | Zone-bearing companion | Conf. | Source |
| --- | --- | --- | --- | --- |
| **Apple iPhone** | camera-UTC (network time, so true UTC) | `Keys:CreationDate` (`com.apple.quicktime.creationdate`), e.g. `2023:06:11 14:30:35+01:00` | V-src + C-high | [ExifTool Keys table](https://exiftool.org/TagNames/QuickTime.html#Keys); StarGeek, [msg 80470](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=80470); J. R. Ellis, [Adobe idea](https://community.adobe.com/t5/lightroom-classic-ideas/p-handle-video-capture-times-for-cameras-obeying-the-quicktime-mp4-standard/idi-p/14007948) |
| **Android (AOSP `MPEG4Writer`)** | true UTC, taken with `time(NULL)` **when `moov` is written at stop**, so it is the **end** of recording | Samsung: `Keys:AndroidTimeZone` (`samsung.android.utc_offset`) | V-src (AOSP) + C-high | [AOSP MPEG4Writer.cpp](https://android.googlesource.com/platform/frameworks/av/+/refs/heads/main/media/libstagefright/MPEG4Writer.cpp) (`getMpeg4Time`, `reset()→writeMoovBox`); [ExifTool Keys](https://exiftool.org/TagNames/QuickTime.html#Keys); Pixel example in [exiftool-vendored #113](https://github.com/photostructure/exiftool-vendored.js/issues/113): filename `PXL_20220831_003137144` (start, UTC) vs `CreateDate 00:32:06` (≈ end) |
| **Sony Alpha XAVC S/HS MP4** (A7S 2014, A7 III, A7R III, RX100M7; A6400 / A7 IV / FX3 by extension) | camera-UTC | `XML:CreationDateValue` (NonRealTimeMeta XML inside the MP4 at `meta/xml `, and the same XML as the `C0001M01.XML` sidecar), e.g. `2021-12-26T09:56:58-06:00`; also `XML:LastUpdate` | C-high (several independent reports with dumps). A6400 / A7 IV / FX3 themselves are **not** sample-verified. | A7S: [msg 30045](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=30045) ("Create Date ... Greenwich time", "Creation Date Value ... +8:00"); A7 III XML dump: [topic 13146](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?topic=13146.0); RX100M7 / A7R III: [Adobe idea](https://community.adobe.com/t5/lightroom-classic-ideas/p-handle-video-capture-times-for-cameras-obeying-the-quicktime-mp4-standard/idi-p/14007948); ExifTool parses the Sony `nrtm`/XML: `QuickTime.pm` (`'xml '` → `XMP::XML`, `IgnoreProp NonRealTimeMeta`) |
| Sony, older (pre-time-zone-menu camcorders, AVCHD) | wall-clock (older bodies). AVCHD `.MTS` carries `DateTimeOriginal` **with** offset and a DST flag (`+02:00 DST`). | — | C-low | [Adobe idea](https://community.adobe.com/t5/lightroom-classic-ideas/p-handle-video-capture-times-for-cameras-obeying-the-quicktime-mp4-standard/idi-p/14007948); NEX-7 MTS dump: [msg 54095](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=54095) |
| **Canon** MP4 / MOV / CR3 / CRM | camera-UTC ("most (all?) Canons"). CR3: UTC per PH. | Embedded EXIF (CMT boxes): `DateTimeOriginal` (wall-clock), `OffsetTime*` on newer bodies; MakerNotes `TimeZone` (minutes), `TimeZoneCity`, `DaylightSavings` (0/60) | CR3: V-src. MP4: C-high. MOV / CRM: C-low. | `QuickTime.pm` CR3 note; [Canon TimeInfo tags](https://exiftool.org/TagNames/Canon.html#TimeInfo); G5X II MP4 dump: [msg 74960](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=74960); digiKam "assume UTC with Canon QuickTime video container": [KDE bug 479676](https://bugs.kde.org/show_bug.cgi?id=479676) |
| **Panasonic Lumix** (GH5M2 seen) | **wall-clock** (MediaInfo "Encoded date 12:14:46 UTC" equals the XML local `12:14:46+01:00`) | `Keys:PanasonicSemi-ProMetadataXml` → `<CreationDate>` / `<StartDate>` with offset. Tag name derived from the ExifTool source and confirmed on a synthetic file (V-test). MakerNotes `TimeStamp` is "UTC maybe?" per PH. | C-low (one raw dump) | [Advanced Renamer thread](https://www.advancedrenamer.com/forum_thread/reading-out-mov-creationdate-from-panasonic-metadata-14578); `Panasonic.pm` 0xaf `TimeStamp` comment; Lumix leaves exFAT TZ bytes zero: [Sleuth Kit notes](https://wiki.sleuthkit.org/ExFAT-Implementation-Notes/) |
| **Fujifilm** (X-T4…) | unknown: same value as EXIF `DateTimeOriginal`, so most likely wall-clock | `MVTG` atom holds an EXIF IFD; no zone tag in ExifTool's FujiFilm tables | C-low | [Adobe idea](https://community.adobe.com/t5/lightroom-classic-ideas/p-handle-video-capture-times-for-cameras-obeying-the-quicktime-mp4-standard/idi-p/14007948) ("I don't know if that's UTC or local"); [FujiFilm tags](https://exiftool.org/TagNames/FujiFilm.html) |
| **Nikon** | Z series and newer D: camera-UTC. Older (e.g. D850): wall-clock. | `NCTG` atom: `CreateDate`, `DateTimeOriginal`, `TimeZone`; stills: `WorldTime` `TimeZone` + `DaylightSavings` (**TimeZone excludes DST** → +60 min when DST=Yes) | C-high (UTC/local split); V-src (tags) | [Adobe idea](https://community.adobe.com/t5/lightroom-classic-ideas/p-handle-video-capture-times-for-cameras-obeying-the-quicktime-mp4-standard/idi-p/14007948); [Nikon tags](https://exiftool.org/TagNames/Nikon.html); [exiftool-vendored #215](https://github.com/photostructure/exiftool-vendored.js/issues/215) |
| **DJI drones** (Mavic / Mini / Air) | **conflicting**: J. R. Ellis says "at least some DJI drones write UTC". The user's own experience and many forums say local. For telemetry-subtitle files, ExifTool assumes `CreateDate` = **end** of the clip and **local** time unless `QuickTimeUTC` is set. | `.SRT` sidecar / embedded subtitle text: GPS + timestamp (local on most models; ExifTool doesn't read the standalone `.SRT`). Newer bodies: `djmd` protobuf `GPSDateTime` (UTC) | Behaviour: C-low (model-dependent). End-of-clip flag: V-src. | `QuickTimeStream.pl` (`CreateDateAtEnd`, `SetGPSDateTime`); [Adobe idea](https://community.adobe.com/t5/lightroom-classic-ideas/p-handle-video-capture-times-for-cameras-obeying-the-quicktime-mp4-standard/idi-p/14007948) |
| **DJI Osmo Action 4/5/6, Osmo 360, Avata 2, Pocket 3** | unconfirmed. ExifTool synthesises `GPSDateTime` for `djmd` assuming `CreateDate` **is UTC**, marked "(NC)" (not confirmed). digiKam added an Osmo Pocket 3-specific date fix. | `djmd` `GPSDateTime` (UTC) when a GPS source (e.g. GPS remote) is present | C-low | `QuickTimeStream.pl` line `SetGPSDateTime($et, $tagTbl, $time[$i], 1); # (NC)`; [DJI tags](https://exiftool.org/TagNames/DJI.html); [KDE bug 479676](https://bugs.kde.org/show_bug.cgi?id=479676) |
| **GoPro** | **wall-clock** (no zone known to the camera on older models) | GPMF `GPSU` → `GPSDateTime` (UTC, needs `-ee`; HERO5–11 and 13; **HERO12 has no GPS**); `GPS9` (days since 2000 + secs since midnight, UTC); header `TZON` → `GoPro:TimeZone` (minutes, e.g. −480) and `CDAT` "local time epoch" on newer models | wall-clock: C-high. GPMF fields: V-src. | StarGeek: "the GoPro is writing the local time to the file instead of UTC" ([msg 65972](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=65972)); [GoPro GPMF spec](https://github.com/gopro/gpmf-parser#readme); [ExifTool GoPro tags](https://exiftool.org/TagNames/GoPro.html) |
| **Insta360** (`.insv`, `.insp`, MP4) | unknown (no authoritative report) | Trailer: GPS records with `GPSDateTime` …`Z` (UTC), needs `-ee` and **no `-fast`** | C-low | `QuickTimeStream.pl` `ProcessInsta360`; `QuickTime.pm` (trailer skipped when `FastScan`); [msg 77753](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=77753) |
| **Blackmagic BRAW** | **ExifTool cannot read BRAW** (no BRAW type in ExifTool 13.61). Needs the Blackmagic RAW SDK. The file name encodes camera wall-clock `MMDDHHMM`, e.g. `A001_08151512_C001`. | none known; no zone found in any public source | V-src (no ExifTool support); C-low (naming / metadata) | `ExifTool.pm` file-type table (grep: no `BRAW`); [Pocket Cinema Camera manual, file naming](https://manualslib.fr/manual/390846/Blackmagic-Design-Pocket-Cinema-Camera.html?page=223); [NeoFinder BRAW notes](https://cdfinder.de/guide/22/22.5/neofinder_blackmagic_raw.html) |
| ffmpeg-remuxed / NLE-exported files (`Encoder: Lavf…`) | whatever the tool wrote (ffmpeg writes `creation_time` as UTC). Insta360 Studio exports were seen shifted by the UTC offset. | — | C-low | [msg 77753](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=77753); synthetic tests (§4) |

Phil Harvey on choosing the default: QuickTime "local time was more common" when support was added, "but now I think that UTC has become more common". This is quoted in search snippets; the original thread could not be opened, so it is C-low as a quote.

---

## 3. Tags that carry a time zone

| Tag (ExifTool name) | Where | Semantics | Conf. | Source |
| --- | --- | --- | --- | --- |
| `ExifIFD:OffsetTimeOriginal` / `OffsetTimeDigitized` / `OffsetTime` | EXIF 2.31+ | Offsets for `DateTimeOriginal`, `CreateDate` and `ModifyDate` respectively. `OffsetTime` belongs to `ModifyDate`, which editors rewrite, so don't use it for capture time. | V-src | [EXIF tags](https://exiftool.org/TagNames/EXIF.html); [exiftool-vendored #220](https://github.com/photostructure/exiftool-vendored.js/issues/220) |
| `ExifIFD:TimeZoneOffset` | EXIF (old) | Whole hours, DTO offset (plus optional ModifyDate offset) | V-src | [EXIF tags](https://exiftool.org/TagNames/EXIF.html) |
| Canon `MakerNotes:TimeZone`, `TimeZoneCity`, `DaylightSavings` | Canon stills and video (CMT) | Minutes, plus a 0/60 DST flag. One Exiv2 sample suggests TimeZone already includes DST (Paris summer = 120, DST = 60). Undocumented. | V-src (tags); C-low (DST semantics) | [Canon TimeInfo](https://exiftool.org/TagNames/Canon.html#TimeInfo); search summary of [Exiv2 #1231](https://dev.exiv2.org/issues/1231) |
| Nikon `WorldTime:TimeZone` + `DaylightSavings`; `NCTG:TimeZone` | Nikon | TimeZone **excludes** DST (exiftool-vendored adds +60 for Nikon) | C-high | [exiftool-vendored #215](https://github.com/photostructure/exiftool-vendored.js/issues/215); `DefaultExifToolOptions.ts` `defaultAdjustTimeZoneIfDaylightSavings` |
| **Sony MakerNotes** | — | **ExifTool decodes no Sony TimeZone/DaylightSavings tag** (none in [Sony tags](https://exiftool.org/TagNames/Sony.html)). Sony puts its zone into EXIF `OffsetTime*` (stills) and XML `CreationDate` (video). `SonyDateTime2` on ILCE-7/7R/7S/7M2/5000/5100/6000/QX1 only: "hours usually different from SonyDateTime – UTC?" | V-src (absence); C-low (`SonyDateTime2` = UTC) | `Sony.pm` 0x0051 comment; V-test (A6400 ARW: only `SonyDateTime`, no zone tag) |
| `XML:CreationDateValue`, `XML:LastUpdate` | Sony NRT XML (in MP4 and `M01.XML`) | ISO 8601 with offset = recording start in camera zone | C-high | [topic 13146](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?topic=13146.0); [FFmpeg #5901](https://fftrac-bg.ffmpeg.org/ticket/5901) |
| `Keys:CreationDate` | Apple (`com.apple.quicktime.creationdate`) | Local + offset | V-src (tag) + C-high | [QuickTime Keys](https://exiftool.org/TagNames/QuickTime.html#Keys) |
| `Keys:AndroidTimeZone` | Samsung (`samsung.android.utc_offset`) | Offset | V-src | same |
| `QuickTime:TimeZone` (MTDT 0x0b) | rare `MTDT` box | Offset | V-src | [QuickTime MetaData](https://exiftool.org/TagNames/QuickTime.html#MetaData) |
| `GoPro:TimeZone` (`TZON`) | GPMF header (newer GoPro) | Minutes | V-src | [GPMF spec](https://github.com/gopro/gpmf-parser#readme) |
| `Keys:PanasonicSemi-ProMetadataXml` | Panasonic MOV | XML containing `<CreationDate>…+01:00` | C-low / V-test (name) | §2 |
| GPS: `GPSDateTime` (GoPro `GPSU`, DJI `djmd`, Insta360, NMEA), EXIF `GPSDateStamp`/`GPSTimeStamp` | various | **UTC** by definition; gives the true instant, not a zone | V-src | `GoPro.pm`, `DJI.pm`, `QuickTimeStream.pl` |
| DJI `.SRT` sidecar | DJI drones | Per-frame text with a date-time and GPS. Not parsed by ExifTool as a standalone file. Most models print local time. Parse it ourselves. | C-low | — |
| `Composite:GPSDateTime` "Approximating GPSDateTime as CreateDate (± Duration) + SampleTime" | ExifTool synthetic | **Do not use.** Derived from `CreateDate` using the *host* TZ unless `QuickTimeUTC`. | V-src | `QuickTimeStream.pl` `SetGPSDateTime` |

---

## 4. ExifTool and exiftool-vendored behaviour

### 4.1 ExifTool options (V-src: [ExifTool API docs](https://exiftool.org/ExifTool.html), `ExifTool.pm`)

- **`QuickTimeUTC`**: "assume that integer-valued QuickTime date/time values are stored as UTC, causing conversion to local time... many digital cameras store local time instead... default is to not convert these times (except for Canon CR3 files, which always use UTC times). This option also disables the auto-detection of incorrect time-zero offsets".
- **`KeepUTCTime`**: "keep UTC times in Zulu time zone instead of converting to local time". The source (`ConvertUnixTime`) shows that any epoch→local conversion then emits `…Z`. This covers CR3, `QuickTimeUTC` and `FileModifyDate`, and makes output independent of the host TZ.
- **`-fast` (level 1)** skips `IdentifyTrailers` for QuickTime, so the **Insta360 trailer is not read** (`QuickTime.pm`: `if ($topLevel and not $fast)`). `-fast2` also stops at `mdat` and skips MakerNotes.
- **`LargeFileSupport`** now defaults to 1. Immich still passes it explicitly ([Immich metadata.repository.ts](https://github.com/immich-app/immich/blob/main/server/src/repositories/metadata.repository.ts)).
- **`-ee`** (`ExtractEmbedded`) is needed for timed GPS (GoPro, DJI, Insta360). It scans samples, so it is costly on big files.

### 4.2 exiftool-vendored 39.2.0 defaults (V-src: `src/DefaultExifToolOptions.ts`, `src/ReadTask.ts`, `src/Timezones.ts`)

| Option | Default | Effect relevant to us |
| --- | --- | --- |
| `defaultVideosToUTC` | `true` | If MIMEType is `video/*`, **every zoneless date is parsed as UTC**. That is wrong for GoPro, Panasonic and DJI wall-clock. |
| `backfillTimezones` | `true` | Zoneless dates get the inferred zone. For videos, dates parsed as UTC are then `setZone(inferred)`: the instant is kept and the wall-clock is shifted. |
| `inferTimezoneFromDatestamps` | `true` | Takes the zone from the first non-UTC offset among `SubSecDateTimeOriginal`, `SubSecCreateDate`, `DateTimeOriginal`, `CreateDate`, `MediaCreateDate`, `CreationDate`, `DateTimeCreated`, `TimeCreated`. |
| `inferTimezoneFromTimeStamp` | `false` | — |
| `preferTimezoneInferenceFromGps` | `false` | GPS is still the *second* step of the chain. |
| zone-inference chain | — | `TimeZone` / `OffsetTimeOriginal` / `OffsetTimeDigitized` / `TimeZoneOffset` → GPS (`tz-lookup`) → datestamps → `defaultVideosToUTC` → offset from `GPSDateTime` / `DateTimeUTC` / `SonyDateTime2` → TimeStamp. `TimeZone` is taken from *any* group (Canon, Nikon, GoPro, QuickTime). Only Nikon gets a DST correction. |
| `useMWG` | `true` | `DateTimeOriginal` becomes the MWG composite. On our ARW its `rawValue` was `"2026:08:08 10:19:17+01:00"`: `OffsetTimeOriginal` merged in (V-test). |
| `keepUTCTime` | `true` | Passes `-api keepUTCTime` (good). |
| `readArgs` | `["-fast"]` | Skips the Insta360 trailer. |
| `geolocation` | `false` | — |
| `ExifDateTime` | — | Keeps `rawValue`, `zone`, `tzoffsetMinutes`, `inferredZone`. **`toDate()` / `toMillis()` on a zoneless value uses the host zone** (code comment: "will inherit the system timezone if this instance has an unset zone"). |
| `readRaw()` | — | Returns ExifTool JSON strings with **no** date parsing or zone inference. It does **not** add `-api keepUTCTime` itself. |

### 4.3 Synthetic proof (V-test, host `TZ=America/Los_Angeles`)

Files were made with ffmpeg 7.1.1 in the scratchpad. `mvhd` = 10:19:16; file C also has a Keys GPS position in San Francisco.

| File | Defaults → `CreateDate` | Strict config (§4.4) → `CreateDate` |
| --- | --- | --- |
| A: bare MP4 | `2026-08-08T10:19:16Z` (zone UTC, `tzSource=defaultVideosToUTC`) | `2026-08-08T10:19:16` (no zone, raw kept) |
| B: MOV + `Keys:CreationDate 10:19:16+03:00`, mvhd 07:19:16 | `10:19:16+03:00` (`tzSource=CreationDate`) | `07:19:16` (no zone). `CreationDate` keeps its explicit `+03:00`. |
| C: MP4 + GPS (SF) | **`2026-08-08T03:19:16-07:00`**: assumed UTC, then shifted to LA. For a DJI/GoPro wall-clock file that is off by the full zone difference. | `10:19:16` (no zone). `tz=America/Los_Angeles` is still reported as metadata. |
| ExifTool CLI, `-api QuickTimeUTC -api KeepUTCTime` on A | `2026:08:08 10:19:16Z` (same digits; label only) | — |
| ExifTool CLI, `-api QuickTimeUTC` without KeepUTCTime | `03:19:16-07:00`: depends on host TZ | — |

### 4.4 Recommended exiftool-vendored settings

The goal is raw values plus explicit zone fields, with all conversion done by us, deterministically.

```ts
import { ExifTool } from "exiftool-vendored";

export const et = new ExifTool({
  // turn OFF every heuristic: zoneless stays zoneless
  defaultVideosToUTC: false,
  backfillTimezones: false,          // "removes all timezone inference"
  inferTimezoneFromDatestamps: false,
  inferTimezoneFromTimeStamp: false,
  preferTimezoneInferenceFromGps: false,
  geolocation: false,
  adjustTimeZoneIfDaylightSavings: () => undefined, // we apply Nikon/Canon DST rules ourselves
  useMWG: false,                     // no composite merging of OffsetTime into DateTimeOriginal
  keepUTCTime: true,                 // epoch→local conversions (CR3, FileModifyDate) emit "Z"
  readArgs: [],                      // NOT "-fast": we need the Insta360 trailer; never -fast2 (drops MakerNotes)
});

// Primary read: raw strings, group-qualified, no parsing.
const raw = await et.readRaw(file, {
  readArgs: [
    "-G1", "-a", "-s",
    "-api", "KeepUTCTime=1",         // readRaw doesn't add it
    "-api", "LargeFileSupport=1",
    "-time:all",                     // all Time-group tags in every group (QuickTime, Track*, Keys, XML, ExifIFD, MakerNotes, GoPro, DJI…)
    "-Make", "-Model", "-Software", "-MIMEType", "-FileType",
    "-Duration#", "-TimeZone#", "-DaylightSavings#", "-OffsetTime*",
    "-XML:all", "-Keys:all",         // Sony NRT XML, Apple/Samsung/Panasonic keys
  ],
});
// Second pass with "-ee3"/"-ee" only for makers whose profile needs GPS time (GoPro/DJI/Insta360) and only when needed — it is slow.
```

Rules for our code:

- Never pass `-api QuickTimeUTC` (ExifTool's FAQ advice). We decide UTC vs wall-clock per profile.
- Never call `ExifDateTime.toDate()` on a zoneless value. Parse `rawValue` (or the raw string) ourselves and attach `Z_decl` with an IANA-aware library (Luxon/Temporal).
- Ignore `Composite:GPSDateTime` when ExifTool warns "Approximating GPSDateTime".
- CR3 under `KeepUTCTime` comes out as `…Z`. That is camera-UTC, not true UTC.
- If we ever use `read()` instead of `readRaw()`, use the same constructor options. `tz` / `tzSource` remain useful as diagnostics only.

---

## 5. Still images: Sony ARW (A6400, `ILCE-6400`)

Measured on our 169 fixtures `fixtures/samples/DSC09365–…ARW` (V-test, ExifTool 13.61):

| Field | Value / finding |
| --- | --- |
| `ExifIFD:DateTimeOriginal`, `ExifIFD:CreateDate`, `IFD0:ModifyDate` | Wall-clock, e.g. `2026:08:08 10:19:17` |
| `ExifIFD:OffsetTime`, `OffsetTimeOriginal`, `OffsetTimeDigitized` | **Present**: `+01:00` on all 169. `ExifVersion 0231`, firmware `ILCE-6400 v2.00`. So the A6400 *does* write OffsetTime, at least on fw 2.00. |
| `SubSecTime*` | **Absent**. 1-second resolution only. Burst ordering must use file number or name. |
| `Sony:SonyDateTime` | Same wall-clock. No Sony zone tag. `SonyDateTime2` is not written by this model (per `Sony.pm` model condition). |
| GPS | None |
| `FileModifyDate` (copy on this Mac) | Exactly **3 h before** the wall-clock on all 169 (`07:19:16Z` vs `10:19:17`). With `+01:00` the instant would be `09:19:17Z`. |

Interpretation (C-low; needs the user's camera settings):

- The mtime fits a +03:00 clock (Romania, EEST, in August).
- `OffsetTimeOriginal` says +01:00. So either the clock was set by hand to Romanian time while the Area/zone menu was left at a +01:00 zone, or the mtime was interpreted by a Mac sitting in EEST at copy time (see §6).
- Either way, **`OffsetTimeOriginal` cannot be trusted blindly**. It reflects the *menu*, not the clock. This is exactly the `Z_cam ≠ Z_decl` case in §1, and it would also corrupt the camera-UTC `CreateDate` of any A6400 MP4 shot with the same settings.
- **Action:** ask the user what Area Setting / DST the A6400 had. Have them shoot a frame of a reference clock (time.is) to calibrate.

---

## 6. File-system modification time (FAT32 / exFAT)

| Fact | Conf. | Source |
| --- | --- | --- |
| FAT stores **local time, no zone**; write time has 2 s resolution, create time 10 ms, access time 1 day. "The FAT file system records times on disk in local time." | V-src | [MS Learn: File Times](https://learn.microsoft.com/en-us/windows/win32/sysinfo/file-times) |
| Windows converts FAT local→UTC with the **current** zone and DST rules (`FindFirstFile`), so a timestamp from the other DST season is off by 1 h. `GetFileTime` caching can be off by 1 h after a DST change until reboot. | V-src | same |
| exFAT (spec revision 1.00): `LastModifiedTimestamp` (local, 2 s) + `10msIncrement` + `LastModifiedUtcOffset`. Offset is in 15-min units including DST, plus an `OffsetValid` bit. "If this field contains the value 0, then implementations shall treat the Timestamp... as having the same UTC offset as the current local date and time." | V-src | [MS exFAT spec §7.4.6–7.4.10](https://learn.microsoft.com/en-us/windows/win32/fileio/exfat-specification) |
| UtcOffset was empty in early Windows (Vista SP1). Windows 7 and macOS write it. **Panasonic Lumix leaves it zero.** Many cameras probably do too. | C-high | [Sleuth Kit exFAT notes](https://wiki.sleuthkit.org/ExFAT-Implementation-Notes/) |
| macOS FAT (msdosfs): converts using a single seconds-west value captured **at mount time**, including the then-current DST. "If the current daylight savings time setting does not match the date being converted, then it will be off by one hour." | V-src | [Apple msdosfs_conv.c](https://github.com/apple-oss-distributions/msdosfs/blob/main/msdosfs.kextproj/msdosfs.kmodproj/msdosfs_conv.c) |
| macOS exFAT: closed source. Presumably it honours `OffsetValid=1` and otherwise uses the Mac's zone, per the spec. **Unverified.** | C-low | — |
| Linux exfat: uses the `time_offset` mount option, default UTC, rather than the system TZ, when the offset is invalid | C-low | [LKML 2021 patch discussion](https://lkml.org/lkml/2021/10/5/4) |
| **Video mtime ≈ end of recording.** exFAT updates LastModified whenever cluster contents, `ValidDataLength` or `DataLength` change. The last such write is the moov/index at stop. Windows: "last write time is not fully updated until all handles... are closed". | V-src (spec) + C-high (behaviour) | exFAT spec §7.4.6; MS Learn File Times |
| Copies: Finder `cp` preserves mtime as the *already-converted* instant. The copy therefore bakes in the reader's zone interpretation (our A6400 copies show `−07:00` display of a `07:19:16Z` instant). | V-test | §5 |

Consequence for DIT Ingest:

- Use the card-side mtime only as a weak fallback or sanity check: `start ≈ mtime − Duration`.
- Read it from the card *before* copying.
- Record the host zone and whether the volume is FAT32 or exFAT. We cannot read `OffsetValid` through `fs.stat`, so treat it as unknown.

---

## 7. Per-maker time profiles

"Trust" = which tag we key on. "Kind" uses §1 terms: **W** = wall-clock, **W+off** = wall-clock with offset, **cUTC** = camera-UTC, **GPS** = true UTC.

| Maker / family | Primary tag → kind | Cross-check | Start or end? | Conf. | Confirm with a sample |
| --- | --- | --- | --- | --- | --- |
| Sony Alpha stills (A6400, A7 IV…) | `ExifIFD:DateTimeOriginal` → W, with `OffsetTimeOriginal` (= `Z_cam`) | `FileModifyDate` | instant of shutter | V-test (A6400) | Already done; still need the user's menu settings (§5) |
| Sony Alpha video (A6400, A7 IV, FX3: XAVC S/HS MP4) | `XML:CreationDateValue` → W+off (`Z_cam`). Fallback: `QuickTime:CreateDate` → cUTC. | Check that `CreateDate` = `CreationDateValue` converted to UTC | start (XML `CreationDate`); assume `CreateDate` is start too | C-high | One clip per body, `exiftool -a -G1 -s -time:all -XML:all`; the `M01.XML` sidecar should match |
| Canon EOS / PowerShot MP4, CR3, MOV | `QuickTime:CreateDate` → cUTC (CR3: ExifTool outputs `…Z` under KeepUTCTime) | Embedded `DateTimeOriginal` (W) + `OffsetTime*` / Canon `TimeZone`+`DaylightSavings` gives `Z_cam` | start (assumed) | CR3 V-src; MP4 C-high | Check `CreateDate + offset == DateTimeOriginal` |
| Panasonic Lumix MOV/MP4 | `Keys:PanasonicSemi-ProMetadataXml` `<CreationDate>` → W+off. Fallback: `QuickTime:CreateDate` → **W**. | `<StartDate>` | start | C-low | Compare `CreateDate` with the XML local time |
| Fujifilm MOV | `QuickTime:CreateDate` → W (assumed) | `MVTG` EXIF `DateTimeOriginal` | unknown | C-low | Record a clip at a known clock time |
| Nikon Z / recent D | `QuickTime:CreateDate` → cUTC | `NCTG:DateTimeOriginal` (W) + `NCTG:TimeZone`; stills: `WorldTime` (+60 min if DST=Yes) | start | C-high | Check `CreateDate + TimeZone(+DST) == NCTG:DateTimeOriginal` |
| Nikon older (D850…) | `QuickTime:CreateDate` → W | `NCTG` | start | C-high | same |
| DJI drones | `QuickTime:CreateDate` → **W (default; model-dependent, some cUTC)** | SRT sidecar time and GPS; `djmd` `GPSDateTime` | **end** (ExifTool `CreateDateAtEnd` for telemetry files) | C-low | Compare `CreateDate` with SRT frame 1 and the filename `DJI_YYYYMMDDHHMMSS`; check whether it is ≈ start + Duration |
| DJI Osmo Action / Pocket 3 / 360 / Avata 2 | `QuickTime:CreateDate` → unknown (ExifTool guesses cUTC "NC") | `djmd` `GPSDateTime` (`-ee`); filename | unknown | C-low | Same as above |
| GoPro HERO | `QuickTime:CreateDate` → **W** | `GoPro:TimeZone` (TZON) if present gives W+off; `GPSDateTime` (GPSU/GPS9, `-ee`) gives GPS truth; HERO12 has no GPS | start (assumed) | C-high (W); V-src (GPMF) | Compare `CreateDate − TZON` with the first `GPSDateTime` |
| Insta360 (.insv) | `QuickTime:CreateDate` → unknown | Trailer `GPSDateTime` (`-ee`, no `-fast`); filename `VID_YYYYMMDD_HHMMSS` (assumed W) | unknown | C-low | Compare `CreateDate` vs filename vs trailer GPS |
| iPhone | `Keys:CreationDate` → W+off (network-synced) | `QuickTime:CreateDate` → true UTC | start | V-src/C-high | `CreationDate − offset == CreateDate` (±s) |
| Android (AOSP muxer) | `QuickTime:CreateDate` → true UTC | Samsung `AndroidTimeZone`; filename (Pixel `PXL_` = UTC start) | **end** | V-src | `CreateDate − Duration ≈ filename time` |
| Blackmagic BRAW | **No ExifTool support.** BRAW SDK metadata, else filename `MMDDHHMM` → W (no year, no seconds) | mtime (≈ end) | start (filename) | C-low | Needs the BRAW SDK or a sample + SDK dump |
| Unknown / remuxed (`Encoder: Lavf…`) | `QuickTime:CreateDate` → ambiguous; flag for review | mtime | — | — | — |

**Default for unknown makers:** treat zoneless video `CreateDate` as **ambiguous**. Pick W vs cUTC by whichever is closer to `(card mtime − Duration)` interpreted under `Z_decl`. Send items to the Inbox (not auto-file) when the two candidates fall on different project days.

---

## 8. Open items / to verify with real samples

1. **A6400 offset mismatch** (§5): get the user's Area Setting and DST, plus a reference-clock frame.
2. No video samples exist (decisions D2). Every video row is ≤ C-high until a sample per body is dumped with `exiftool -a -G1 -s -ee -time:all -XML:all -Keys:all`.
3. Canon `TimeZone` vs DST semantics; DJI per-model UTC vs local; Fujifilm; Insta360; GoPro `TZON` model coverage.
4. macOS exFAT handling of `OffsetValid`: test with a card image created on Windows (offset set) vs one made by a camera (offset zero). This needs an `.dmg` exFAT image, not a real card.

## Sources (consolidated)

**ExifTool documentation**
- [QuickTime tags](https://exiftool.org/TagNames/QuickTime.html)
- [ExifTool API options](https://exiftool.org/ExifTool.html)
- [exiftool application docs](https://exiftool.org/exiftool_pod.html)
- Tag tables: [Sony](https://exiftool.org/TagNames/Sony.html), [Canon](https://exiftool.org/TagNames/Canon.html), [Nikon](https://exiftool.org/TagNames/Nikon.html), [Panasonic](https://exiftool.org/TagNames/Panasonic.html), [FujiFilm](https://exiftool.org/TagNames/FujiFilm.html), [DJI](https://exiftool.org/TagNames/DJI.html), [GoPro](https://exiftool.org/TagNames/GoPro.html), [EXIF](https://exiftool.org/TagNames/EXIF.html)

**ExifTool 13.61 source** (as bundled in npm `exiftool-vendored.pl`)
- `QuickTime.pm`, `QuickTimeStream.pl`, `Sony.pm`, `Canon.pm`, `Nikon.pm`, `Panasonic.pm`, `GoPro.pm`, `DJI.pm`, `ExifTool.pm`

**exiftool-vendored**
- [repo](https://github.com/photostructure/exiftool-vendored.js), including `src/DefaultExifToolOptions.ts`, `src/ExifToolOptions.ts`, `src/ReadTask.ts`, `src/Timezones.ts`, `src/ExifDateTime.ts`, `docs/DATES.md`
- Issues [#113](https://github.com/photostructure/exiftool-vendored.js/issues/113), [#156](https://github.com/photostructure/exiftool-vendored.js/issues/156), [#215](https://github.com/photostructure/exiftool-vendored.js/issues/215), [#220](https://github.com/photostructure/exiftool-vendored.js/issues/220)

**ExifTool forum** (archived copies via web.archive.org)
- [74960](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=74960), [52414](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=52414), [80470](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=80470), [65972](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=65972), [73184](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=73184), [80803](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=80803), [65547](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=65547), [30045](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=30045), [54095](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=54095), [77316](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?msg=77316), [topic 13146](https://web.archive.org/web/2025/https://exiftool.org/forum/index.php?topic=13146.0)

**Other tools and community**
- [Adobe Lightroom idea, J. R. Ellis](https://community.adobe.com/t5/lightroom-classic-ideas/p-handle-video-capture-times-for-cameras-obeying-the-quicktime-mp4-standard/idi-p/14007948)
- [KDE bug 479676](https://bugs.kde.org/show_bug.cgi?id=479676)
- [Immich metadata.repository.ts](https://github.com/immich-app/immich/blob/main/server/src/repositories/metadata.repository.ts)
- [Advanced Renamer (Panasonic XML)](https://www.advancedrenamer.com/forum_thread/reading-out-mov-creationdate-from-panasonic-metadata-14578)
- [FFmpeg #5901](https://fftrac-bg.ffmpeg.org/ticket/5901)

**Manufacturer and standards sources**
- [GoPro GPMF spec](https://github.com/gopro/gpmf-parser#readme)
- [AOSP MPEG4Writer.cpp](https://android.googlesource.com/platform/frameworks/av/+/refs/heads/main/media/libstagefright/MPEG4Writer.cpp)
- [Microsoft exFAT spec](https://learn.microsoft.com/en-us/windows/win32/fileio/exfat-specification)
- [MS Learn File Times](https://learn.microsoft.com/en-us/windows/win32/sysinfo/file-times)
- [Apple msdosfs_conv.c](https://github.com/apple-oss-distributions/msdosfs/blob/main/msdosfs.kextproj/msdosfs.kmodproj/msdosfs_conv.c)
- [Sleuth Kit exFAT notes](https://wiki.sleuthkit.org/ExFAT-Implementation-Notes/)
- [Blackmagic Pocket manual (file naming)](https://manualslib.fr/manual/390846/Blackmagic-Design-Pocket-Cinema-Camera.html?page=223)
