# ASC MHL v2: implementation reference for DIT Ingest

Researched 2026-11-09. Everything here comes from the primary sources listed in §1: the spec PDF, the XSDs, and the `ascmhl` Python source. I also ran the reference tool against folders I built (§9). If a statement is marked **(tested)**, I ran it with `ascmhl 1.2`. If it is marked **(code)**, it comes from reading the Python source.

---

## 0. TL;DR: what DIT Ingest must do

1. **One history per project root.** Put it at `<Project>/ascmhl/` and write every path relative to `<Project>/`. Never write an `ascmhl/` to a card, a drive root or a Day folder.
2. **Add a new generation file for each event.** That covers each ingest session (`<process>transfer</process>`), each full re-verification (`in-place`), each replica sync (`transfer`) and each post-ingest rename or move (`in-place` + `<previousPath>`). Never modify a manifest after its C4 is in the chain.
3. **The first record of a file in a history must be `action="original"`.** If it is `verified`, the reference verifier treats the file as unknown: `found new file`, exit 21 **(tested)**.
4. **xxh128 is written as 32 lowercase hex characters, canonical big-endian.** This is Python `xxhash.xxh3_128().hexdigest()`. Uppercase fails verification with exit 11 **(tested)**.
5. **Write paths with `/`, relative, with no `./` and no leading `/`.** Each path must be the exact string `readdir` returns on the destination, including the NFC/NFD form, because the reference compares strings exactly **(tested)**.
6. **Every generation carries the full ignore list:** `.DS_Store`, `ascmhl`, `ascmhl/`, `_DIT`, plus optional extras. Don't put `/` in our own patterns (§5.5). If the three defaults are missing, the `ascmhl/` files show up as "new files", exit 21 **(tested)**.
7. **The chain is `ascmhl/ascmhl_chain.xml`.** It holds one `<hashlist sequencenr="N"><path>file.mhl</path><c4>…</c4></hashlist>` entry per generation. The C4 is computed over the manifest's exact bytes. Write the manifest first, then the chain, both atomically.
8. **Renames done during ingest (card name → our name):** record the new path as `original`. Don't put the card name in `previousPath`; the registry keeps it, and an optional `<metadata>` can too (§5.4).
9. **Directory and root hashes are optional.** Emit them only when every file under them was hashed in that operation. `ascmhl-debug verify -dh` crashes if any generation lacks `<roothash>`, so it can't be a gate for multi-generation histories (§5.6).
10. **Test gate.** Validate each manifest against the XSD with `-xsd <vendored path>`. `ascmhl-debug verify <project>` must exit 0. `ascmhl create` on a copy must append a generation with every file `verified` and exit 0. `ascmhl info` must exit 0.

---

## 1. Sources and versions

| Source | Version / commit |
|---|---|
| Spec: `ascmitc/mhl-specification` → `Specification/ASCMHL_Specification_v1.0.pdf` | "Specification v1.0", 15 March 2022. Repo HEAD `54b7eea` (2023-05-24) |
| Implementation Guidelines: same repo, `ImplementationGuidelines/ASCMHL_Implementation-Guidelines_v1.0.pdf` | v1.0, 29 March 2023 |
| Reference implementation: `ascmitc/mhl` (PyPI `ascmhl`) | PyPI **1.2** (needs Python ≥ 3.11). Repo HEAD `0fb61f1e` (2025-07-04). The installed package is byte-identical to the repo's `ascmhl/` |
| XSDs: `ascmitc/mhl/xsd/` | `ASCMHL.xsd`, `ASCMHLDirectory.xsd`, `ASCMHLDirectory__combined.xsd` (same commit) |
| Libraries the reference uses | `xxhash` 4.1.0, `lxml` 6.1.3, `pathspec` 1.1.1 (gitwildmatch), `python-dateutil` |

The naming is confusing. The document is "ASC MHL Specification v1.0", but the XML format version is **2.0**: `version="2.0"`, `urn:ASC:MHL:v2.0`. The "2" separates it from the legacy, incompatible mediahashlist.org MHL v1. "ASC MHL v2" means this spec.

The reference implementation is maintained by Pomfort (`opensource@pomfort.com`), the maker of Silverstack and Offload Manager. I couldn't test Silverstack, Hedge or Offload. Conformance with the XSD plus `ascmhl` is the best available proxy.

---

## 2. Folder layout, generation naming and the chain file

### 2.1 Layout

```
Trip - Brasov - November 2026/          ← history root = "scope"; all <path> values are relative to this folder
  Photos/Day 01 - 02.11.2026/20261102_143012_A7IV_DSC0001.ARW
  _DIT/…                                ← must be ignored (see §5.5)
  ascmhl/                               ← exactly this name, lower-case, at the top level of the scope
    0001_Trip - Brasov - November 2026_2026-11-02_140501Z.mhl
    0002_Trip - Brasov - November 2026_2026-11-03_091233Z.mhl
    ascmhl_chain.xml
    README.txt                          ← optional, UTF-8, free text, not part of the history (spec 5.3.1)
```

- Spec 5.2 / 5.3.1: a manifest belongs to a history when it sits in a folder named `ascmhl` next to a chain file. The `ascmhl` folder must be at the root level of the history's scope, and all manifests in one history cover the same scope.
- No sub-folders inside `ascmhl/`. The reference walks `ascmhl/` recursively but joins every file name to `ascmhl/` itself. A `.mhl` inside a sub-folder crashes it with `FileNotFoundError`, exit 1 **(tested)**.
- Files whose names start with `._` (AppleDouble) are skipped by the reference **(code)**.

### 2.2 Generation file naming

Spec 6.3: `<numbering>_<foldername>_<date>_<time>.mhl`

| Part | Rule |
|---|---|
| `numbering` | Sequential within the `ascmhl` folder, starting at 1. Four digits zero-padded (`0001`), more digits after 9999 |
| `foldername` | Name of the folder the manifest covers, i.e. the basename of the history root. Spaces are fine |
| `date` | `YYYY-MM-DD`, **UTC** |
| `time` | `HHMMSSZ`, **UTC** with a literal trailing `Z` |

The date and time are taken **at the start of the operation**. All manifests written by one operation share them, including those in nested histories. The spec's Appendix F example omits the `Z`; the normative text and the reference both use it.

The reference writes `f"{n:04d}_{basename(root)}_{utcnow:%Y-%m-%d_%H%M%SZ}.mhl"` **(code, tested)**. Our real run produced `0001_A001R1AB_2026-11-10_045100Z.mhl`.

When reading, the reference:

- only considers files ending in `.mhl`;
- matches the name without its extension against `^(\d{4,})(?:_(.+))?$`;
- takes the generation number from that numeric prefix, not from the chain.

A `.mhl` with a non-conforming name gets an error log line and is skipped, with exit 0 **(tested)**. The next number is max(existing) + 1.

DIT Ingest: compute the next number from the chain **and** the file names on the target drive, not from the registry. Other tools (`ascmhl create`, Silverstack) may have appended generations.

### 2.3 Chain file `ascmhl/ascmhl_chain.xml`

Spec ch. 7 + `ASCMHLDirectory.xsd`. Namespace: `urn:ASC:MHL:DIRECTORY:v2.0`.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<ascmhldirectory xmlns="urn:ASC:MHL:DIRECTORY:v2.0">
  <hashlist sequencenr="1">
    <path>0001_A001R1AB_2026-11-10_045100Z.mhl</path>
    <c4>c45xTN36fyK8sxcCT29N5yY4yzRGd3U628LdajpDsmCD3U3uoaUBDC6EVxuciKAvU2RTGFumpJbF9opEBmwha2yFPC</c4>
  </hashlist>
  <!-- one <hashlist> per generation, in order -->
</ascmhldirectory>
```

- `<hashlist>` (1..n) contains `<path>`, then `<c4>`, both required, in that order. `sequencenr` is an integer attribute. The XSD makes it optional, but spec 7.4 says it **shall be present and unique, continuous from 1, +1 per entry**.
- `<path>` is relative to the chain file, so it is just the file name.
- `<c4>` is the C4 ID of the manifest file's exact bytes. That is how each generation's own hash is recorded. The reference only supports `c4` here; any other format logs "not implemented" **(code)**.
- The chain itself is not hashed anywhere.
- The reference rewrites the whole chain each generation **(code)**.
- On load, the reference checks every chain entry **(tested)**:
  - the `ascmhl/` folder exists but has no chain: exit 32;
  - a listed manifest is missing: exit 33;
  - a listed manifest's C4 differs: exit 31.
- A `.mhl` that is in `ascmhl/` but **not** in the chain is still loaded, with no integrity check **(tested)**.

### 2.4 C4 ID (SMPTE ST 2114)

C4 = SHA-512 of the bytes, written as a big-endian integer in base58, left-padded with `1` to 88 characters, prefixed with `c4` (90 characters total). Reference: `hasher.py: class C4`.

```ts
import { createHash } from 'node:crypto';
const C4_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function c4id(data: Uint8Array): string {
  let n = BigInt('0x' + createHash('sha512').update(data).digest('hex'));
  let s = '';
  while (n > 0n) { s = C4_ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  return 'c4' + s.padStart(88, '1');
}
```

Test vectors **(tested in Node against the reference)**:

| Input | C4 ID |
|---|---|
| `"media-hash-list"` | `c456LycWwpMMS7VDZEKvYv2L1uJS6s4qAFnaJdnQiy5JVbBFZMA8aLDS6SPaJjLqxXH4qZdnbuktopMt9frtC2qL1R` (vector from the reference's own `tests/test_hasher.py`) |
| §3.1 manifest bytes | `c45xTN36fyK8sxcCT29N5yY4yzRGd3U628LdajpDsmCD3U3uoaUBDC6EVxuciKAvU2RTGFumpJbF9opEBmwha2yFPC` |

### 2.5 Write protocol (crash-safe)

1. Build the whole manifest in memory or the journal. Write it to a temporary name that does **not** end in `.mhl`, e.g. `ascmhl/.~0003.tmp`, then `fsync`.
2. Rename it to the final `NNNN_….mhl` and `fsync` the directory.
3. Compute the C4 of the final bytes.
4. Write the new chain (all old entries + the new one) to a temporary file, `fsync`, rename over `ascmhl_chain.xml`, then `fsync` the directory.
5. Recovery: a `.mhl` that isn't in the chain means step 4 never ran. Verify the file is complete, then append its chain entry (or delete the file), before writing anything new.

Never append to or re-format a manifest that is in the chain. Spec 5.2 says manifests are immutable, and any byte change gives exit 31. Write a generation once, at session end. Spec 6.4.9: no duplicate `<path>` within one manifest, so record a retried file once.

---

## 3. Manifest (generation) XML

### 3.1 Canonical example: real output of `ascmhl create` (ascmhl 1.2)

Command used: `ascmhl create -v -h xxh128 --author_name "Test DIT" --author_role DIT --location "Bucharest" --comment "ascmhl reference run" A001R1AB`.

Input folder:

- `A001R1AB/Clips/A001C001.mov` contains `abc` (3 bytes);
- `A001R1AB/Sidecar.txt` contains `hello world\n` (12 bytes).

Machine TZ was UTC−8 (the reference writes local time plus the current offset). Pasted verbatim. The chain below hashes these exact bytes, so the file ends with a single `\n`.

`A001R1AB/ascmhl/0001_A001R1AB_2026-11-10_045100Z.mhl`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<hashlist version="2.0" xmlns="urn:ASC:MHL:v2.0">
  <creatorinfo>
    <creationdate>2026-11-09T20:51:00-08:00</creationdate>
    <hostname>MacBook-Air-6.local</hostname>
    <tool version="1.2">ascmhl</tool>
    <author role="DIT">Test DIT</author>
    <location>Bucharest</location>
    <comment>ascmhl reference run</comment>
  </creatorinfo>
  <processinfo>
    <process>in-place</process>
    <roothash>
      <content>
        <xxh128 hashdate="2026-11-09T20:51:00.090446-08:00">d9d67fbc7f864bc6c781d8ebd5818c8b</xxh128>
      </content>
      <structure>
        <xxh128 hashdate="2026-11-09T20:51:00.090446-08:00">b88862aeb4abdbffb1d497f6611bf662</xxh128>
      </structure>
    </roothash>
    <ignore>
      <pattern>.DS_Store</pattern>
      <pattern>ascmhl</pattern>
      <pattern>ascmhl/</pattern>
    </ignore>
  </processinfo>
  <hashes>
    <hash>
      <path size="3" lastmodificationdate="2026-11-09T12:00:00-08:00">Clips/A001C001.mov</path>
      <xxh128 action="original" hashdate="2026-11-09T20:51:00.089941-08:00">06b05ab6733a618578af5f94892f3950</xxh128>
    </hash>
    <directoryhash>
      <path lastmodificationdate="2026-11-09T20:50:53-08:00">Clips</path>
      <content>
        <xxh128 hashdate="2026-11-09T20:51:00.090037-08:00">f758394eebabb2bb51ee911f78f31836</xxh128>
      </content>
      <structure>
        <xxh128 hashdate="2026-11-09T20:51:00.090037-08:00">733fa1481855182a0d12d56ffb80a037</xxh128>
      </structure>
    </directoryhash>
    <hash>
      <path size="12" lastmodificationdate="2026-11-09T12:00:00-08:00">Sidecar.txt</path>
      <xxh128 action="original" hashdate="2026-11-09T20:51:00.090378-08:00">eefac9d87100cd1336b2e733a5484425</xxh128>
    </hash>
  </hashes>
</hashlist>
```

`A001R1AB/ascmhl/ascmhl_chain.xml`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<ascmhldirectory xmlns="urn:ASC:MHL:DIRECTORY:v2.0">
  <hashlist sequencenr="1">
    <path>0001_A001R1AB_2026-11-10_045100Z.mhl</path>
    <c4>c45xTN36fyK8sxcCT29N5yY4yzRGd3U628LdajpDsmCD3U3uoaUBDC6EVxuciKAvU2RTGFumpJbF9opEBmwha2yFPC</c4>
  </hashlist>
</ascmhldirectory>
```

Running `ascmhl create` again on an unchanged copy produced generation `0002_…` with identical hashes. Both `<hash>` entries had `action="verified"`. The chain gained `<hashlist sequencenr="2">` **(tested)**.

Both files pass `ascmhl-debug xsd-schema-check` (with `-df` for the chain). `ascmhl-debug verify`, `verify -dh`, `ascmhl diff` and `ascmhl info` all exit 0 **(tested)**.

### 3.2 Element reference (XSD `ASCMHL.xsd`, namespace `urn:ASC:MHL:v2.0`)

Element order is enforced: every container is an `xs:sequence`. Use the default namespace exactly as above. The spec says prefixes are non-normative, but other tools may be less tolerant.

| Element (in order) | Req? | Notes |
|---|---|---|
| `<hashlist version="2.0">` | root | `version` is required and fixed to `2.0` |
| ├ `<creatorinfo>` | **req** | |
| │ ├ `<creationdate>` | **req** | `xs:dateTime` |
| │ ├ `<hostname>` | **req** | string (we'll use `os.hostname()`) |
| │ ├ `<tool version="…">` | **req** | Text is the tool name; `version` is optional |
| │ ├ `<author email phone role>` × 0..n | opt | Text is the person's name. `email` must match `[^@]+@[^\.]+\..+`, so `dit@localhost` **fails the XSD (tested)**. Omit `email` unless it is valid |
| │ ├ `<location>` | opt | free text |
| │ └ `<comment>` | opt | Free text. The guidelines recommend absolute source and destination paths here, e.g. "Backup of /Volumes/X/… to /Volumes/Y" |
| ├ `<processinfo>` | **req** | |
| │ ├ `<process>` | **req** | Enum: `in-place` \| `transfer` \| `flatten` |
| │ ├ `<roothash>` | opt | Contains `<content>` and `<structure>` (no path). See §5.6 |
| │ └ `<ignore>` | opt | Contains `<pattern>` × **1..n**, so an empty `<ignore/>` is invalid |
| ├ `<hashes>` | opt in repo XSD, **required** in spec Appendix A | Choice of `<hash>`/`<directoryhash>`, at least 1. An empty `<hashes/>` **fails the XSD (tested)**. Spec 6.4.1: at least one of `hashes`/`references` must be present. Always write a non-empty `<hashes>` |
| ├ `<metadata>` | opt | `anyType`. The spec 6.4.1 text puts it before `hashes`; the XSD (authoritative) puts it **after** `hashes` |
| └ `<references>` | opt | Contains `<hashlistreference>` × 1..n, each holding `<path>` (relative to this manifest's scope, e.g. `CARD/ascmhl/0002_CARD_….mhl`) then `<c4>` |

`<hash>` (a file), children in this order:

1. `<path size="…" creationdate="…" lastmodificationdate="…">rel/path</path>`. Required. All three attributes are optional (`size` is `xs:integer`, the dates are `xs:dateTime`).
2. One or more hash elements. Each format appears **at most once**, in the fixed order **`c4`, `md5`, `sha1`, `xxh128`, `xxh3`, `xxh64`**. Writing `xxh128` before `md5` **fails the XSD (tested)**. The spec allows `xxh32` nowhere.
3. `<previousPath>`, optional, see §5.4.
4. `<metadata>`, optional, `anyType`.

Hash element (`HashFormatType`): text = hash value; attributes `action` (`original` \| `verified` \| `failed`) and `hashdate` (`xs:dateTime`). Spec 6.5.1: `action` is **required for file hashes**. Directory hashes in the reference carry no `action` (§3.1). `hashdate` is optional; if missing, it defaults to the manifest's `creationdate`.

`<directoryhash>`, children in this order:

1. `<path creationdate lastmodificationdate>`. **No `size` attribute is allowed** on a directory path.
2. `<content>`, holding the hash element(s).
3. `<structure>`, holding the same formats as `<content>`.
4. `<previousPath>`, optional.
5. `<metadata>`, optional.

### 3.3 Dates

- Every date is `xs:dateTime`. All of these validate and parse:
  - `2026-11-09T12:00:00Z`
  - `2026-11-09T15:00:00+03:00`
  - fractional seconds (`.123456`, `.090`)
  - **no** time zone at all.
- No time zone parses too, but always write one.
- The reference writes `creationdate` and `lastmodificationdate` to whole seconds and `hashdate` with microseconds, all in **local time with the UTC offset** **(code, tested)**.
- Reference bug: it attaches the *current* DST offset to every date, including past file mtimes **(code)**. It never parses `lastmodificationdate` back (`# TODO: parse date`), so the value is informational.
- Only the generation **file name** must be UTC (`…_HHMMSSZ`).

```ts
// local wall time + numeric offset, e.g. 2026-11-09T22:51:00+02:00 (tested in -08:00, +02:00, +05:30, -03:30)
export function isoLocal(d: Date, withMs = false): string {
  const off = -d.getTimezoneOffset();
  const pad = (n: number) => String(Math.abs(Math.trunc(n))).padStart(2, '0');
  const wall = new Date(d.getTime() + off * 60_000).toISOString().slice(0, withMs ? 23 : 19);
  return `${wall}${off >= 0 ? '+' : '-'}${pad(off / 60)}:${pad(off % 60)}`;
}
// generation file-name stamp, UTC: 2026-11-09_205100Z
export const utcFileStamp = (d: Date) =>
  d.toISOString().replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2}).*$/, '$1_$2$3$4Z');
```

`date.toISOString()` (`…Z`) is equally valid everywhere.

### 3.4 Recommended DIT Ingest ingest generation (minimal, valid)

Every element and attribute here is backed by the tests in §9 (XSD, verify, `create` on top).

```xml
<?xml version="1.0" encoding="UTF-8"?>
<hashlist version="2.0" xmlns="urn:ASC:MHL:v2.0">
  <creatorinfo>
    <creationdate>2026-11-02T16:05:11+02:00</creationdate>
    <hostname>dit-macbook.local</hostname>
    <tool version="0.1.0">DIT Ingest</tool>
    <comment>Ingest of card "A7IV SD-1" from /Volumes/Untitled to /Volumes/T7/Trip - Brasov - November 2026</comment>
  </creatorinfo>
  <processinfo>
    <process>transfer</process>
    <ignore>
      <pattern>.DS_Store</pattern>
      <pattern>ascmhl</pattern>
      <pattern>ascmhl/</pattern>
      <pattern>_DIT</pattern>
      <pattern>._*</pattern>
      <pattern>~dit-*.part</pattern>
    </ignore>
  </processinfo>
  <hashes>
    <hash>
      <path size="25165824" lastmodificationdate="2026-11-02T14:30:12+02:00">Photos/Day 01 - 02.11.2026/20261102_143012_A7IV_DSC0001.ARW</path>
      <xxh128 action="original" hashdate="2026-11-02T16:05:13.412+02:00">06b05ab6733a618578af5f94892f3950</xxh128>
    </hash>
  </hashes>
</hashlist>
```

Serialization rules:

- UTF-8, no BOM, LF line endings.
- XML-escape `&`, `<` and `>` in text, plus `"` in attributes.
- Don't add whitespace inside `<path>`: spec 6.4.8 requires whitespace to be preserved.
- Reject file names containing characters XML 1.0 can't carry (C0 controls except TAB/LF/CR). A literal CR would be normalized by parsers.

---

## 4. xxh128 encoding (confirmed against the code)

- Reference `hasher.py`: `class XXH128(HexHasher)` uses `hashlib_type() → xxhash.xxh3_128`. The file is read in **1 MiB chunks** through `.update()`, and the digest is `.hexdigest()`. Directory hashes convert back to bytes with `binascii.unhexlify`. The seed is 0, the default.
- `hexdigest()` gives **32 lowercase hex characters**: the canonical big-endian form of the 128-bit value, high 64 bits first. It equals `format(intdigest(), '032x')` **(tested)**.
- Spec Appendix D says "XXH128 … 32-octet octet stream (64 characters)". That is a **typo**. The spec's own example `00fd03cd9996ee8cf8be6a756bf82a42` has 32 characters, as does every reference output.
- Comparison is exact string equality, so **uppercase hex fails**: `ascmhl-debug verify` exit 11 **(tested)**.

Node equivalents **(tested, outputs identical to Python)**:

- `@node-rs/xxhash` 1.7.8 (native NAPI-RS): `xxh3.xxh128(buf)` returns a `bigint`. Use `.toString(16).padStart(32, '0')`. The pad is mandatory: `bigint.toString(16)` drops leading zeros. The package has **no streaming 128-bit API**; its `xxh3.Xxh3` class only produces 64-bit digests. So it can't hash 8–16 MB blocks incrementally.
- `hash-wasm` 4.13.0: `createXXHash128()` with `.update()` / `.digest('hex')` streams correctly. It's WASM, so we can use it as a **test oracle** but not on the hot path.
- Whatever native streaming lib we pick, it must output the canonical big-endian form (`XXH128_canonicalFromHash`) and pass these vectors:

| Input bytes | xxh128 (seed 0) |
|---|---|
| empty | `99aa06d3014798d86001c324468d497f` |
| `abc` | `06b05ab6733a618578af5f94892f3950` |
| `hello world\n` | `eefac9d87100cd1336b2e733a5484425` |
| `media-hash-list` | `61a67c014f703a456ee7a776fd8c06bd` (from reference `tests/test_hasher.py`) |

---

## 5. Semantics and rules

### 5.1 Generations

- A new manifest generation is appended for each of these events (spec 5.6.2, 5.6.4, 5.6.5, 5.6.6; guidelines 2.1):
  - **Create / ingest.** First generation, or one appended for newly added files. An appended generation for new files contains **only the new files** (spec 5.6.5). An append-only gen 2 holding just the new file verifies fine **(tested)**.
  - **Verify.** "When verifying a managed data set using an ASC MHL History, a new ASC MHL Manifest generation shall be appended". It records the files verified.
  - **Rename.** A new generation with `previousPath`.
- The reference `ascmhl create` combines verify, completeness check and append. It records all files and **still writes the generation when verification fails**, marking `failed`, then exits 11 **(tested)**. `ascmhl-debug verify` never writes anything.

### 5.2 `original` / `verified` / `failed` (spec 5.2, 6.5.1; guidelines 2.7.1)

- `original` is the first hash of the file **within this history**.
- `verified` means the hash was computed from the current copy and matched a hash recorded earlier in this history. The new generation may record extra formats, e.g. md5 added later, which are also `verified`.
- `failed` means the hash was computed and did not match. Record the new (wrong) value. Never verify against `failed` values.
- Reference detail **(code + tested)**: `verify` uses the **first `action="original"` entry** in the earliest generation that has the path. With several formats in one `<hash>`, it takes the first in document order (c4 < md5 < sha1 < xxh128). So if we ever write both `md5` and `xxh128` as originals, the reference verifies with md5. A history in which a path never has an `original` entry gets that file reported as new (exit 21).

### 5.3 How a transfer (card → destination) is recorded

- Spec 6.4.6: `transfer` means the tool copied the files and created the manifest in the same process. Hashes come "from files at the source and/or destination", and the tool guarantees both are identical. Our pipeline matches that: source hash while reading, destination re-read and compared.
- Record at the **destination** project's `ascmhl/`:
  - `<process>transfer</process>`;
  - one `<hash>` per file copied in this session, with `action="original"` (first record in this history);
  - `hashdate` set to when the hash was computed;
  - `lastmodificationdate` set to the destination mtime, which we set to the card's original mtime;
  - `size` set to the byte count (`size="0"` is valid; the reference itself omits `size` for 0-byte files **(code, tested)**).
- **Never write to the card.**
- If the source already has an `ascmhl/` at its root (re-ingest from a travel drive or another DIT's offload), the reference workflow (repo `examples/scenarios`, scenario_02) copies the folder including `ascmhl/` and appends a `verified` generation. DIT Ingest renames and re-files everything, so the source history's paths don't exist in our scope. Use the source history only as a **verification oracle**: compare our source hash with its `original`/`verified` hash for that card path, and flag mismatches. Note the source manifest name and C4 in `<comment>`/`<metadata>`. Don't copy foreign `ascmhl/` folders into the project. Our scanner must skip `ascmhl/` folders on sources.

### 5.4 Renames (`previousPath`)

- Spec 5.6.6 / 6.5 and the XSD: `<previousPath>` (a relative path) goes in a `<hash>` or `<directoryhash>` of a **new generation**, after the hash elements. It carries "the path that was used in the previous ASC MHL Manifest within the ASC MHL History". It is written only in the generation that records the rename and isn't repeated later. Spec 5.3.3 requires implementations to follow it when locating records.
- Spec example: the renamed file has `action="verified"`. The reference's `create -dr` (rename detection) writes `original` for the renamed file instead. Both verify OK **(tested)**.
- Reference support **(code + tested)**:
  - the parser maps both `previousPath` and `path` to the record;
  - `verify` follows `previousPath` back to the original hash;
  - `info -sf -v` prints the old name;
  - `create -dr` emits it.
- Reference **flatten ignores renames**. It lists both the old and new name and drops `previousPath`, so `verify -pl` on that packing list fails with exit 10 **(tested)**. The repo README's "Known issues" still says renaming isn't properly handled in packing lists.

**Card renames during ingest** (`DSC0001.ARW` → `20261102_143012_A7IV_DSC0001.ARW`):

- The card path is **outside the scope**, and no earlier manifest in this history ever contained it. A `previousPath` here contradicts the definition.
- The reference happens to tolerate `previousPath` in generation 1: XSD, verify and `create` all pass **(tested)**. Other tools may try to resolve it and complain.
- **Recommendation:** record only the final path, as `original`. The registry and report keep the original-name mapping. If it should travel with the manifest, add a per-file `<metadata>` in a foreign namespace. Verified to pass the XSD, `verify` and `create` on top **(tested)**:

```xml
<metadata><dit:source xmlns:dit="urn:dit-ingest:mhl:1" card="A7IV SD-1" path="DCIM/100MSDCF/DSC0001.ARW"/></metadata>
```

  The reference parser strips namespaces and matches local names. Inside `<metadata>`, never use element names it reacts to: `path`, `previousPath`, `hash`, `directoryhash`, `roothash`, `c4`, `md5`, `sha1`, `xxh128`, `xxh3`, `xxh64`, `content`, `structure`, `ignore`, `pattern`, `creatorinfo`, `processinfo`, `hashlistreference`, `author`, `name`, `role`, `email`, `phone`, `tool`, `hostname`, `location`, `comment`, `creationdate` **(code)**. Pass data in attributes when possible.

**Post-ingest renames or moves inside the project** (camera label fix, Day-folder correction): this is the real use case. Write a new generation:

- `<process>in-place</process>`;
- `<hash>` with the new `path`;
- `xxh128 action="verified"` after re-hashing (or at least re-stating the known hash);
- `<previousPath>` set to the old relative path.

Moves across folders are fine because `previousPath` is a full relative path. A rename without such a generation shows up as a new file plus a missing file, exit 21/10 **(tested)**.

### 5.5 Ignore patterns (`<processinfo><ignore>`)

- Syntax: one gitignore line per `<pattern>` (spec 6.4.7, Appendix C). The reference uses `pathspec` `gitwildmatch`.
- Default list (spec 5.6.1.2): `.DS_Store`, `ascmhl`, `ascmhl/`. Every reference manifest writes all three (§3.1).
- **Reference merge rule (code + tested):** if the latest generation has any patterns, they **replace** the defaults instead of adding to them. Writing only custom patterns makes the reference traverse `ascmhl/` and report its files as new, exit 21. **Always write the full cumulative list, defaults included, in every generation.**
- Guideline 2.4: the ignore list of a history **can only grow**. Pick the list in generation 1.
- **Avoid `/` in our patterns** **(tested)**:
  - The reference `verify` matches patterns against **absolute** paths, so anchored patterns never match. `/_DIT/` gave exit 21 ("found new file `_DIT/project.json`"). Patterns with a middle slash fail the same way.
  - Trailing-slash patterns work at the root, but break nested handling. Reference bug: `path + pattern` without a separator. Running `ascmhl create` on a parent folder recorded `_DIT/project.json` **into our project history as `original`**. The project's own verify then failed with exit 10 (missing `_DIT`).
  - `_DIT` (no slash) works in every case tested. `**/x` prefixes are also handled.
- Recommended list: `.DS_Store`, `ascmhl`, `ascmhl/`, `_DIT`, `._*` (AppleDouble files macOS writes on exFAT/SMB), `~dit-*.part` (our temp files). Optional Windows noise: `Thumbs.db`, `desktop.ini`.
- Spec 5.6.1.2: a manifest must not contain records for ignored paths. Our directory hashes must skip ignored entries too.

### 5.6 Directory hashes (`<directoryhash>`, `<roothash>`): optional, exact algorithm

**Optional:**

- The spec says "Directory hashes can be included optionally" (5.6.2), and `roothash` is `minOccurs=0`.
- Guidelines 2.5.3: they may be omitted when only new files were hashed. They should only be recorded when **all** files under the directory were hashed in the current operation.

**Caveat (tested):**

- `ascmhl-debug verify -dh` (with or without `-h`) dereferences `root_media_hash` of **every** generation. It crashes with `AttributeError`, exit 1, if any generation lacks `<roothash>`. Even the reference's own `create -n` (no directory hashes) produces such generations.
- `verify -dh` returns exit 0 on a **root** content or structure mismatch. Only sub-directory mismatches produce exit 12.
- Policy for DIT Ingest:
  - ingest/append generations: omit directory and root hashes;
  - optionally emit both in full-verification generations;
  - test the algorithm with `verify -dh` only on a single-generation fixture.

**Algorithm** (spec 6.5.2 + Appendix G; `hasher.py: DirectoryHashContext`, `Hasher.hash_of_hash_list`). Use the same hash format throughout. For each directory, over its **immediate, non-ignored children**:

- **content** = H( concat( sort_lex( [file hash for each file] + [content hash for each subdir] ) as raw bytes ) )
- **structure** = H( concat( sort_lex( [ H(utf8(name) ‖ bytes(file hash)) for each file ] + [ H(utf8(name) ‖ bytes(subdir structure hash)) for each subdir ] ) as raw bytes ) )

Details:

- `sort_lex` sorts the lower-case hex **strings**. That is the same as byte order for equal-length hex.
- Duplicates are kept: two identical files contribute two hashes.
- `name` is the entry's basename exactly as on disk. Its NFC/NFD form changes the structure hash.
- An empty directory, or an empty list, gives H(empty): `99aa06d3014798d86001c324468d497f` for both content and structure.
- A child that is the root of a nested history uses that history's latest `roothash` (spec 6.5.2 note 1).
- The root's pair goes in `<processinfo><roothash>`, with no path. Every sub-directory gets a `<directoryhash>` with its relative path.
- Changing a name changes only `structure`. Moving a file between directories changes both.

```ts
const hex = (h: string) => Buffer.from(h, 'hex');
// xxh128hex: (b: Uint8Array) => string  — canonical lower-case 32-char hex
function hashOfHashes(hashes: string[]): string {
  return xxh128hex(Buffer.concat([...hashes].sort().map(hex)));
}
type Child = { name: string } & ({ kind: 'file'; hash: string } | { kind: 'dir'; content: string; structure: string });
export function dirHashes(children: Child[]) {
  const content = hashOfHashes(children.map(c => (c.kind === 'file' ? c.hash : c.content)));
  const structure = hashOfHashes(children.map(c =>
    xxh128hex(Buffer.concat([Buffer.from(c.name, 'utf8'), hex(c.kind === 'file' ? c.hash : c.structure)]))));
  return { content, structure };
}
```

This snippet reproduces the reference output exactly in Node. Vectors, from the §3.1 tree **(tested)**:

| Directory | content | structure |
|---|---|---|
| `Clips` (child `A001C001.mov` = `06b05a…3950`) | `f758394eebabb2bb51ee911f78f31836` | `733fa1481855182a0d12d56ffb80a037` |
| root (children `Clips/`, `Sidecar.txt` = `eefac9…4425`) | `d9d67fbc7f864bc6c781d8ebd5818c8b` | `b88862aeb4abdbffb1d497f6611bf662` |
| empty | `99aa06d3014798d86001c324468d497f` | `99aa06d3014798d86001c324468d497f` |

A hand-written manifest with these values, using `transfer`, no `action` on directory hashes, and `Z` dates, passed `verify -dh` **(tested, T9)**.

### 5.7 Flatten, packing lists, collections

- **Flatten** (spec 5.6.7): consolidate a history, including nested histories, into a stand-alone manifest with `<process>flatten</process>`. The rules:
  - it isn't appended to the history and verifies nothing;
  - `failed` hashes are dropped;
  - only the earliest hash per format is kept;
  - directory hashes are dropped, though they may be recomputed from existing hashes;
  - `previousPath` must be preserved.
- Reference output: `<dest>/packinglist_<rootfolder>_<YYYY-MM-DD_HHMMSSZ>.mhl`. In my run it had no `lastmodificationdate`, no roothash and no collection file **(tested)**. It can be checked with `ascmhl-debug verify -pl <packinglist.mhl> <folder>`.
- **Collection** (spec 5.5, ch. 8): `ascmhl_collection.xml`. Same schema as the chain, but its manifests may have independent scopes. Meant for sending packing lists ahead of a delivery.
- Not needed for DIT Ingest v1. If we export packing lists later, write `previousPath`-aware output. The reference's own flatten is buggy with renames (§5.4).

### 5.8 Deletion: no semantics

ASC MHL has no delete operation. A recorded file that disappears from the project is "missing" forever for the reference: `verify`/`create` exit 10. The only escape is an ignore pattern matching it, and patterns never shrink.

Our pipeline already avoids this for failed copies: files only get final names after verification, and the generation is written at session end. **Quarantine, Salvage or any move out of the project after a generation is written will break `ascmhl verify`.** Do such moves before the generation is written, or accept the exit 10.

### 5.9 Replicas and sync (design note)

Each copy's history is linear and local to that copy. There is no merge in ASC MHL.

- **First sync of a project to a new drive:** copy `ascmhl/` byte-for-byte with the media, then append a `transfer` generation on the replica with `verified` for the files hashed on the replica.
- **Later syncs:**
  - If the replica's chain is a prefix of the primary's (same C4s), copy the missing primary manifests in order, then append the replica's `transfer`/`verified` generation.
  - If the chains diverged (both appended generation N), never overwrite the replica's `ascmhl/`. Append on the replica; files the replica's history has never seen are `original` there.
- Never let two processes append to the same `ascmhl/` concurrently. Use the drive `.lock`.

---

## 6. Nested histories

- Spec 5.3.2: histories may nest. A file's records **shall** live in the **closest** history. Parent histories hold only files outside nested-history folders, plus `<directoryhash>` entries for the nested roots and `<references><hashlistreference>` (path + C4) to nested generations.
- Updates applied at a parent, such as a verify or an ignore change, **propagate down**: new generations are created in every nested history and referenced from the parent. Updates to a nested history do **not** propagate up; the parent's references simply become outdated, which is allowed.
- Reference behaviour **(tested)**: running `ascmhl create` on a parent with two card histories:
  - wrote `0002_…` in each card history (`verified`);
  - wrote `0001_<Parent>_….mhl` with `<directoryhash>` for each card folder, `<hash>` for loose files only, and `<references>` to the new card generations.
- **DIT Ingest:**
  - **One `ascmhl/` per project root.** No `ascmhl/` in `Photos/`, Day folders, drive root or `_DIT/`.
  - If a **parent** folder (e.g. the drive root) already has an `ascmhl/`, our project is a nested history. We don't update the parent; that's allowed. The parent's verify delegates our files to our history (`ascmhl-debug verify <parent>` passed with a project the parent didn't reference **(tested)**).
  - However, `ascmhl-debug verify` uses **only the root history's** ignore patterns. Run at a parent, it reports `<Project>/_DIT/project.json` as a new file, exit 21 **(tested)**. `ascmhl diff`/`create` do apply nested ignores. This is a reference-tool limitation, so our tests verify at the project root.
  - Someone running `ascmhl create` (or Silverstack) at a parent **will write generations into our `ascmhl/`**. They'll have process `in-place`, `<directoryhash>` + `<roothash>` entries, and our ignore list carried forward. Our reader must accept foreign generations. Numbering comes from what's on disk.
  - Verifying at a folder **without** its own history fails with exit 30, even if child histories exist (tested: `verify PROJ` with only card histories).

---

## 7. Validating with the official tool (test suite)

**Install** (isolated, Python ≥ 3.11; tested with Homebrew `python3.11`):

```sh
python3.11 -m venv .cache/ascmhl-venv
.cache/ascmhl-venv/bin/pip install 'ascmhl==1.2'     # pulls click~=8.1.7, lxml, xxhash, pathspec, python-dateutil, requests
.cache/ascmhl-venv/bin/ascmhl --version              # "ascmhl, version 1.2"
```

The package installs **two** CLIs. `verify` lives in **`ascmhl-debug`**, not `ascmhl`, even though the README writes `ascmhl verify`. `ascmhl verify` gives "No such command", exit 2 **(tested)**.

| Purpose | Command |
|---|---|
| Verify all files: hash, completeness, unknown files | `ascmhl-debug verify [-v] <historyRoot>` |
| Verify one file | `ascmhl-debug verify -sf <relpath> <historyRoot>` |
| Directory hashes | `ascmhl-debug verify -dh [-h xxh128] [-co] [-ro] <historyRoot>` (caveat in §5.6) |
| Verify against a packing list | `ascmhl-debug verify -pl <list.mhl> <folder>` |
| Diff (no hashing) | `ascmhl diff <historyRoot>` |
| List generations | `ascmhl info [-v] <historyRoot>` / `ascmhl info -sf <file>` |
| XSD-check a manifest | `ascmhl-debug xsd-schema-check -xsd <vendored>/ASCMHL.xsd <file.mhl>` |
| XSD-check the chain | `ascmhl-debug xsd-schema-check -df -xsd <vendored>/ASCMHLDirectory__combined.xsd ascmhl/ascmhl_chain.xml` |
| Hash a file | `ascmhl-debug hash -h xxh128 <file>` (also `-h c4`) |
| Append a generation (interop "another tool continues our chain") | `ascmhl create [-h xxh128] <historyRoot>` (**mutates**: run on a temp copy) |

`xsd-schema-check` loads `xsd/ASCMHL.xsd` **relative to the CWD**. If the file isn't there it crashes with `OSError`, exit 1 **(tested)**. Vendor the three files from `ascmitc/mhl/xsd` at commit `0fb61f1e` (MIT) into e.g. `test/fixtures/xsd/` and always pass `-xsd`. The combined chain XSD imports the local `ASCMHL.xsd` first, and `ASCMHLDirectory.xsd` then re-imports the same namespace from an https URL. Validation succeeded. I didn't test it with the network disabled.

**Exit codes** (`errors.py`, all **tested** except 12 and 20):

| Code | Meaning |
|---|---|
| 0 | OK. Also returned for a root-hash mismatch in `verify -dh` and for a non-conforming `.mhl` name (logged only) |
| 1 | Python exception: missing XSD path, `verify -dh` on a generation without `<roothash>`, sub-folder in `ascmhl/` |
| 2 | Click usage error (e.g. `ascmhl verify`) |
| 10 | Files recorded in the history are missing |
| 11 | Hash mismatch. **Also** returned by `xsd-schema-check` when the XML is invalid |
| 12 | Directory-hash mismatch (sub-directories only) |
| 20 | `-sf` file not found |
| 21 | New files not recorded in the history |
| 30 | No history at that path |
| 31 | Manifest C4 differs from the chain (modified manifest) |
| 32 | `ascmhl/` without `ascmhl_chain.xml` |
| 33 | Chain lists a manifest that is missing |

Precedence in `verify` **(code)**: when several problems exist, the last assignment wins, giving **11 > 21 > 20 > 10**. In `diff`, 10 wins over 21. Errors go to stderr; `-v` lists each `OK`.

Every invocation starts a background GitHub "latest release" check, joined with a 1 s timeout. It may print "Please update…" to stdout, so don't assert on exact stdout.

**Vitest sketch:**

```ts
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
const BIN = process.env.ASCMHL_BIN ?? '.cache/ascmhl-venv/bin';
const XSD = 'test/fixtures/xsd';
const run = (tool: 'ascmhl' | 'ascmhl-debug', ...args: string[]) => {
  const r = spawnSync(`${BIN}/${tool}`, args, { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
};
describe.skipIf(!existsSync(`${BIN}/ascmhl-debug`))('ASC MHL interop', () => {
  it('validates and verifies', () => {
    for (const f of manifests) expect(run('ascmhl-debug', 'xsd-schema-check', '-xsd', `${XSD}/ASCMHL.xsd`, f).code).toBe(0);
    expect(run('ascmhl-debug', 'xsd-schema-check', '-df', '-xsd', `${XSD}/ASCMHLDirectory__combined.xsd`, chain).code).toBe(0);
    expect(run('ascmhl-debug', 'verify', projectRoot).code).toBe(0);
    expect(run('ascmhl', 'info', projectRoot).code).toBe(0);
  });
  it('lets the reference tool continue the chain', () => {
    const copy = copyToTmp(projectRoot);
    expect(run('ascmhl', 'create', copy).code).toBe(0);     // new generation: every file action="verified"
    expect(run('ascmhl-debug', 'verify', copy).code).toBe(0);
  });
  it('detects tampering', () => { /* flip a byte in a media file → 11; edit a manifest → 31; delete a file → 10; add a file → 21 */ });
});
```

---

## 8. Pitfalls (what makes the reference reject a history)

| # | Case | Observed result |
|---|---|---|
| 1 | Upper-case hex | `verify` exit 11 (string compare) **(tested)** |
| 2 | First record of a file is `verified` (no `original`) | File treated as new, exit 21 **(tested)** |
| 3 | Ignore list without `.DS_Store`/`ascmhl`/`ascmhl/` | `ascmhl/*` reported as new, exit 21 **(tested)** |
| 4 | Anchored or slashed patterns (`/_DIT/`) | Not applied by `verify`, exit 21 **(tested)** |
| 5 | Trailing-slash pattern plus a parent history running `create` | `_DIT/*` recorded into the project history, then project verify exit 10 **(tested)** |
| 6 | Unicode form differs: manifest NFC, disk NFD (or vice versa) | "new file" + "missing file", exit 21 **(tested)**. APFS preserves whatever form was written; HFS+ forces NFD; SMB/exFAT vary. **Record the name exactly as `readdir` on the destination returns it after the final rename. Don't normalize the MHL path independently.** This deviates from the project's "NFC everywhere" rule; resolve it by creating files with NFC names and reading them back. On HFS+, accept NFD in the manifest |
| 7 | Path with `./`, leading `/`, `\` or `..` | Mismatch, exit 21/10 **(tested for `./`)**. Spec 6.4.8 forbids all of these |
| 8 | Case differences | Case must be preserved (spec 6.4.8). The reference compares exactly; there's no case-folding even on case-insensitive volumes **(code)** |
| 9 | Hash elements out of XSD order (`xxh128` before `md5`) | XSD invalid **(tested)** |
| 10 | `author/@email` without a dot after `@` | XSD invalid **(tested)** |
| 11 | Empty `<hashes/>` or empty `<ignore/>` | XSD invalid (`<hashes/>` **tested**; `<ignore>` per XSD `pattern` 1..n). A session that copied nothing writes no generation |
| 12 | `size` on a `<directoryhash>` path; duplicate format in one `<hash>`; duplicate `<path>` in one manifest | XSD invalid / spec violation (from XSD and spec) |
| 13 | Any generation without `<roothash>` | `verify -dh` crashes, exit 1 **(tested)**. Plain `verify`/`create`/`info` are fine |
| 14 | Manifest modified after chaining (even whitespace) | exit 31 **(tested)** |
| 15 | `.mhl` not in the chain / non-conforming name / sub-folder in `ascmhl/` | Loaded silently / logged and ignored / crash, exit 1 **(tested)** |
| 16 | Deleting or moving a recorded file out of the project | exit 10 forever (§5.8) **(tested for delete)** |
| 17 | Renaming without a `previousPath` generation | exit 21 + 10 **(tested)** |
| 18 | Time zones | Any `xs:dateTime` is accepted, with offset, `Z` or none **(tested)**. The file name must be UTC with `Z`. Reference mtimes carry the current DST offset (bug, informational only) |
| 19 | File sizes | `xs:integer` bytes; `size="0"` OK **(tested)**. JS `number` is exact up to 2^53 |
| 20 | `bigint.toString(16)` without `padStart(32,'0')` | Drops leading zeros, so 31-character hashes and a mismatch |
| 21 | Both md5 and xxh128 `original` | Reference verifies with md5, which is slower (§5.2) **(tested)** |
| 22 | Ignored `_DIT` but verifying from a parent folder | exit 21: the reference `verify` ignores nested patterns **(tested)** |
| 23 | Characters illegal in XML 1.0 in file names | Can't be serialized; reject at ingest (sanitizer) |

Things that work and are safe to rely on **(tested)**:

- `<process>transfer</process>`;
- no `<roothash>`/`<directoryhash>` (except for `-dh`);
- no `hashdate`;
- `Z` dates;
- `previousPath` in generation 1;
- foreign-namespace `<metadata>`;
- append-only generations containing only new files;
- `README.txt` in `ascmhl/`.

---

## 9. Experiment log (reproducible)

Environment: macOS, Python 3.11.13 venv at `/private/tmp/claude-501/ascmhl-venv`, `pip install ascmhl` gave 1.2. Repos cloned into `/private/tmp/claude-501/ascmhl-src/` (`mhl`, `mhl-specification`). Test trees in `/private/tmp/claude-501/ascmhl-test/`. Scripts in `/private/tmp/claude-501/ascmhl-work/` (`handwritten.py`, `handwritten2.py`, `nested_ignore*.py`) build hand-written histories the way a non-Python writer would, then run the CLI. These tmp paths are ephemeral.

| Test | Result |
|---|---|
| `ascmhl create` on a 2-file tree, then `verify`, `verify -dh`, `diff`, `info`, XSD (manifest + chain) | All exit 0. Output in §3.1 |
| Re-run `create` on an unchanged copy | gen 0002, all `verified`, exit 0 |
| Modify / delete / add a file; tamper the manifest; remove the chain; remove a manifest; no history | 11 / 10 / 21 / 31 / 32 / 33 / 30 |
| Rename a file, then `create -dr` | gen 2 has `previousPath`; `verify` 0; `info -sf -v` shows the old name |
| `flatten` after a rename, then `verify -pl` | exit 10 (both names listed) |
| T1 hand-written `transfer`, no roothash | verify 0, xsd 0, `create` on top 0, `verify -dh` crash (1) |
| T2 `previousPath` in gen 1 / T3 `<metadata>` / T6 no `<ignore>` / T8 `size="0"` / T9 own directory hashes | all 0 (T9 also `verify -dh` 0) |
| T4 uppercase / T5 custom ignore only / T7 NFC-vs-NFD | 11 / 21 / 21 |
| U1 gen 1 `verified` / U2 `/_DIT/` vs `_DIT/` vs `_DIT` / U3 order / U4 md5+xxh128 / U5 append-only / U6 email / U7 unchained `.mhl` / U8 `./` / U9 empty hashes / U10 date forms | 21 / 21,0,0 / XSD fail / uses md5 / 0 (and `-dh` crash) / XSD fail / 0 / 21 / XSD fail / 0 |
| Nested: two card histories plus `ascmhl create` on the parent; new card history added later; parent verify | Child gen 0002s plus parent 0001 with references; parent verify 0; `_DIT` pattern edge cases as in §5.5 / §6 |
| Node cross-check: `@node-rs/xxhash` 1.7.8 `xxh3.xxh128`, `hash-wasm` 4.13.0 streaming, C4 and `dirHashes` snippets | Byte-identical to Python for every vector above |
