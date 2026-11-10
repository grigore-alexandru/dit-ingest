# DIT Ingest — Edge cases și mitigări

Nov 9, 2026 · @Silviu-Alexandru Grigore

## Principii de neîncălcat

Garanția realistă nu e „nicio problemă niciodată”: un card se poate strica, un cablu poate cădea. Garanția e **nicio pierdere nedetectată** și **nicio problemă ireparabilă cât timp cardul nu e formatat**. Toate cazurile de mai jos derivă din aceste reguli:

1. **Sursa e read-only.** Aplicația nu scrie, nu redenumește, nu șterge și nu formatează nimic pe card, nici măcar un fișier de identificare.
2. **Nimic nu se suprascrie la destinație.** O coliziune de nume primește sufix și apare în raport.
3. **Nimic nu se șterge automat.** Orice ștergere cere aprobarea ta și trece prin carantină (`_DIT/Quarantine`).
4. **Un fișier primește numele final doar după verificare** (hash sursă = hash destinație). Până atunci e un `.part` temporar.
5. **Registrul nu declară „Verified” decât după verificare.** Actualizarea e o tranzacție, făcută după redenumirea finală.
6. **Contabilitate completă.** Fiecare fișier de pe card apare în raport ca copiat, deja existent, duplicat sau exclus cu motiv. Suma trebuie să dea totalul de pe card.
7. **„Safe to format” doar după 2 copii verificate**, pe drive-uri fizice diferite (numărul e configurabil).
8. **Motorul e independent de context.** Rulează intern în UTC, deci nu depinde de fusul laptopului, și identifică drive-urile după ID, nu după cale sau literă.
9. **Totul e reluabil.** Orice întrerupere lasă o stare consistentă, iar jobul continuă de unde a rămas.
10. **Planul aprobat e înghețat.** Dacă cardul sau destinația s-au schimbat între plan și execuție, planul expiră și se recalculează.

## Cum se copiază un singur fișier

Fiecare fișier trece prin aceeași secvență tranzacțională, iar fiecare pas e scris în jurnal înainte de următorul. Aplicația nu folosește copierea sistemului de operare, ci propriul motor.

&#91;embedded content: copierea unui fișier · 4 pași, o decizie, două ramuri de eșec\]

Orice drum care nu trece prin „Hash egal? → da” se termină fără nume final, deci fără un fișier care să pară copiat.

1. **Pre-check:** citește mărimea și data sursei, confirmă că numele final nu există deja la destinație și că e spațiu.
2. **Fișier temporar:** creează `~dit-<id>.part` în folderul final, pe același volum, ca redenumirea de la final să fie atomică.
3. **Citire în blocuri de 8–16 MB:** fiecare bloc intră în hash-ul sursei (xxh128) și se scrie în destinație, cu mai multe blocuri în zbor, ca citirea și scrierea să se suprapună. Cardul se citește o singură dată, chiar dacă scrii pe SSD și HDD (în paralel sau în cascadă, vezi Performanță).
4. **Erori de citire:** 3 reîncercări cu pauză crescătoare, apoi blocuri mai mici. Eșec persistent = status `Unreadable`.
5. **Sursa s-a schimbat?** Recitește mărimea și data sursei la final. Dacă diferă, fișierul s-a modificat în timpul copierii și se reîncepe.
6. **Flush:** `fsync` pe fișier, apoi verifică mărimea scrisă.
7. **Verificare:** recitește destinația independent, în timp ce fișierul următor se copiază, ideal fără cache-ul sistemului (secțiunea Verificare), calculează hash-ul și îl compară cu al sursei.
8. **Nepotrivire:** șterge `.part`-ul (e al aplicației, nu al tău) și reîncearcă de maxim 2 ori. Dacă tot nu merge: `Failed`, alertă, iar destinația e suspendată dacă eșecurile se repetă (semn de drive defect).
9. **Potrivire:** setează data originală a fișierului, apoi redenumire atomică `.part` → nume final, fără overwrite.
10. **Flush pe folder,** ca redenumirea să fie persistentă pe disc, pe loturi (ex. la 50 de fișiere sau 2 secunde).
11. **Registru:** o tranzacție pe lot, la aceeași cadență cu flush-ul pe folder, cu sursa, destinația, hash-ul, mărimea și statusul `Verified`.
12. **Manifest:** intrarea se adaugă în manifestul MHL al sesiunii.

Memoria e limitată la câteva blocuri în zbor (backpressure), deci în scrierea paralelă viteza o dictează destinația cea mai lentă; de aceea o destinație mult mai lentă decât cardul trece în cascadă (secțiunea Performanță). La pornire, aplicația șterge orice `.part` orfan, pentru că un `.part` nu a fost niciodată verificat.

## Performanță: viteză apropiată de copierea nativă

Copierea în sine rulează la viteza sistemului de operare: țintă ≥ 95% din viteza copierii native pentru fișiere mari (video, RAW) și ≥ 90% pentru mii de fișiere mici. Singurul cost real în plus e o citire a destinației pentru verificare: pe SSD se suprapune cu copierea, iar pe HDD rulează în fundal, fără să țină cardul ocupat.

Aproape mereu, gâtul de sticlă e cardul (aproximativ: SD UHS-I \~90 MB/s, UHS-II \~250–300 MB/s), nu SSD-ul (\~1.000 MB/s). Asta lasă loc pentru hash și verificare fără să încetinească citirea cardului.

| Cost | Impact dacă e făcut naiv | Optimizare |
| --- | --- | --- |
| Hash xxh128 | Neglijabil: peste 10 GB/s pe un nucleu, de zeci de ori peste un card | Bibliotecă nativă (nu JavaScript/WASM), în worker thread, pe același bloc deja citit |
| Verificare (recitirea destinației) | O citire în plus a destinației | Pipeline: fișierul N se verifică în timp ce N+1 se copiază; pe SSD costul dispare din timpul total |
| Scriere dublă cu un HDD lent | Totul coboară la viteza HDD-ului | Cascadă (mai jos) |
| Citire și scriere alternate | Timp mort între ele | Mai multe blocuri de 8–16 MB în zbor, ca citirea să nu aștepte scrierea; fișierul destinație prealocat |
| `fsync` pe fiecare fișier | Câteva ms pe SSD, zeci de ms pe HDD | Rămâne pe fișier (necesar pentru o verificare reală); flush-ul pe folder și commit-ul în registru se fac pe loturi |
| Registru SQLite + MHL | Un commit pe fișier = multe flush-uri pe drive-ul extern | Loturi (ex. la 50 de fișiere sau 2 secunde); la crash, fișierele cu nume final neînregistrate se reverifică rapid față de hash-ul sursei |
| Mii de fișiere mici | Overhead-ul per fișier domină | 2–4 fișiere în paralel sub \~8 MB; fișierele mari, secvențial, pentru că cardurile SD citesc cel mai repede secvențial |
| Citirea fără cache la verificare | Lentă cu blocuri mici | Blocuri mari, aliniate, la viteza maximă a SSD-ului |
| Scanarea metadatelor înainte de plan | Zeci de secunde la câteva mii de fișiere | Pornește automat, doar în citire, când introduci cardul; ExifTool persistent, cu set minim de tag-uri; miniaturile se generează doar când apar pe ecran |
| Progresul trimis către UI | Un mesaj la fiecare bloc frânează motorul | Maxim 10 actualizări pe secundă; animația rulează în browser |
| Antivirus (Windows Defender) | Încetinește orice scriere, inclusiv copierea nativă | Recomandare de excludere pentru drive-urile de media |
| Paranoid mode și strict mode | Dublează citirea cardului | Rămân opționale, oprite implicit |

**Cascada.** Când o destinație e mult mai lentă decât cardul (ex. HDD \~150 MB/s), aplicația copiază întâi pe SSD la viteza cardului, apoi copiază de pe SSD pe HDD în fundal. HDD-ul e verificat față de hash-urile originale de la card, nu de la SSD, deci lanțul de integritate rămâne intact. Cardul poate fi scos imediat ce SSD-ul e verificat; „Safe to format” apare abia după ce și HDD-ul e verificat. Când destinațiile au viteze apropiate (două SSD-uri), scrierea rămâne paralelă. Alegerea e automată, după viteza măsurată în primele secunde, și poate fi forțată manual.

**Estimări pentru 128 GB** (aproximative; aplicația afișează viteza reală măsurată):

| Scenariu | Copiere nativă, neverificată | Aplicația, verificat |
| --- | --- | --- |
| Card UHS-I → SSD | \~24 min | \~25 min |
| Card UHS-II → SSD | \~9 min | \~9–10 min |
| Card UHS-II → SSD + HDD | \~23 min (cardul citit de două ori) | Card liber după \~10 min; HDD verificat la \~30 min de la start, în fundal |

HDD-ul verificat durează cam dublu față de o copiere nativă pe HDD, pentru că verificarea înseamnă recitirea a tot ce s-a scris. E prețul oricărei verificări reale, la orice tool DIT; la fel când sursa e mai rapidă decât SSD-ul (carduri CFexpress).

**Criterii de acceptare pentru Claude Code**

- Viteza fazei de copiere ≥ 95% din copierea nativă (`cp`/Finder pe Mac, `robocopy` pe Windows), pe același card și drive, pentru fișiere mari; ≥ 90% pentru fișiere mici.
- Timpul până la „verificat pe SSD” ≤ copierea nativă + 10%, fără scanare.
- Sub un nucleu de CPU la viteze de card; memorie plafonată (sub 512 MB).
- Benchmark automat în suita de teste, rulat pe imaginea de card.

## Identitatea cardurilor, cititoarelor și drive-urilor

Identitatea nu folosește niciodată slotul, cititorul, litera de drive sau calea de montare. Un card e recunoscut după mai multe semnale combinate, iar dacă recunoașterea greșește, registrul de fișiere (pe hash) previne oricum dublurile și pierderile.

**Semnalele unui card:** serialul volumului (scris la formatare), eticheta, capacitatea și o amprentă a conținutului (hash peste lista sortată de căi, mărimi și date + hash parțial al primelor fișiere). Pe macOS vin din `diskutil info -plist`, pe Windows din `Get-Volume` / WMI. ID-ul hardware din fabrică al cardului nu e expus de cititoarele USB, deci nu se poate folosi.

**Rezultatul recunoașterii** e unul din cinci: același card neschimbat · același card cu fișiere noi · același card cu fișiere șterse · card reformatat · card necunoscut.

| Situație | Risc | Mitigare |
| --- | --- | --- |
| Același card în alt slot sau alt cititor | Tratat ca nou | Semnalele nu depind de hardware-ul de citire |
| Litera se schimbă (E: → F:) sau macOS montează „Untitled 1” | Surse confundate | Calea e doar temporară; totul se leagă de ID |
| Două carduri cu aceeași etichetă („NO NAME”, „EOS\_DIGITAL”) și capacitate | Confundate | Serialul diferă; dacă și el coincide, decide amprenta |
| Card reformatat (serial nou) | Fișierele vechi lipsesc | Marcat „generație nouă”; dacă confirmi că e același card fizic, istoricul rămâne legat |
| Card reformatat cu același serial (rar) | Pare cardul vechi | Amprenta: fișierele vechi lipsesc sau aceleași nume au alt conținut → „card reformatat” |
| Două carduri cu conținut identic (clonă) | Unul ignorat | Conținutul identic se copiază o dată, ambele surse sunt notate |
| SSD/HDD destinație | Identificare | `_DIT/drive.json` cu UUID unic + UUID-ul volumului + numele dat de tine („T7 Alex”) |
| SSD clonat cu software (același `drive.json`) | Două drive-uri cu același ID | ID egal dar UUID de volum diferit, sau ambele conectate → „clonă detectată”, ID nou cu confirmare |
| Drive reformatat | ID și registru pierdute | Catalogul global de pe calculator știe că exista; proiectele lui devin „replică pierdută” |
| Volum cu mai multe partiții | Una ratată | Fiecare volum e tratat separat |

Opțional, aplicația îți propune o etichetă scurtă pentru fiecare card („CARD-07”), pe care o lipești fizic pe el. Așa fac și DIT-ii profesioniști, iar asta elimină orice ambiguitate la discuția cu Claude.

## Sursa: conținutul cardului

Decizia „copiat deja sau nu” se ia pe fișier, nu pe card. Un fișier e considerat deja copiat dacă se potrivesc mărimea, ora capturii, numele original și camera, plus un hash parțial (primul și ultimul MB). Orice dubiu duce la hash complet, iar modul „strict” rehashuiește tot cardul.

| Situație | Risc | Mitigare |
| --- | --- | --- |
| Ai filmat în continuare pe același card | Recopiere a celor vechi | Se copiază doar fișierele noi |
| Ai șters fișiere din cameră | Pare o eroare | Informativ: „copiat anterior, nu mai e pe card” |
| Contorul camerei a pornit iar de la DSC0001 | Fișier nou sărit din cauza numelui | Numele nu decide; conținutul diferit = fișier nou, prefixul data/ora îl separă |
| Cameră dual-slot în mod backup (același fișier pe două carduri) | Copiat de două ori | Deduplicare pe hash; ambele carduri primesc statusul fișierului |
| RAW pe slotul 1, JPEG pe slotul 2 | Perechi despărțite | Rămân împreună prin același nume; opțional „sari JPEG când există RAW” |
| Sectoare defecte, erori de citire | Fișier incomplet marcat OK | Reîncercări; `Unreadable` în roșu; cardul nu primește „safe to format”; recomandare: alt cititor, nu formata |
| Recuperare din card defect | Date parțiale amestecate cu cele bune | Mod „salvage” opțional, doar în `_DIT/Salvage`, niciodată în proiect |
| Cititor instabil (date diferite la citiri repetate) | Copie greșită „verificată” | Paranoid mode recitește sursa; statistică de erori per cititor |
| Sistemul scrie pe card (`.Spotlight-V100`, `.fseventsd`, `System Volume Information`) | Modificarea sursei | Ignorate la scanare; recomandare: lacătul fizic al SD-ului; pe macOS, montare read-only opțională |
| Windows propune „Scan and fix” / macOS First Aid pe card | Reparația poate șterge fișiere | Avertisment în aplicație: nu repara un card înainte de backup |
| Fișiere junk (`._*`, `.DS_Store`, `Thumbs.db`) | Zgomot | Excluse și numărate în raport |
| Fișiere de 0 bytes sau clipuri nefinalizate (camera s-a oprit în timpul filmării) | Pierdute ca „inutile” | Copiate oricum, marcate „posibil corupt”, pentru că pot fi recuperate ulterior |
| Fișiere necunoscute | Ignorate în tăcere | Categoria „Other” + raport |
| Sursa e un folder (export de pe telefon, alt drive) | Fără identitate de card | Mod „folder source”: identitate = drive + cale |
| Telefon sau cameră conectate direct prin USB (MTP/PTP) | Nu sunt sisteme de fișiere normale | În afara v1: import întâi într-un folder sau prin cititor |
| Introduci din greșeală SSD-ul de arhivă ca sursă | Reingest | Toate fișierele sunt deja în registru → „pare un drive de arhivă, nu un card” |
| 4 carduri deodată | Contenție pe USB și pe destinație | Coadă per dispozitiv: citire în paralel, scriere limitată per destinație |

## Tipuri de fișiere și clasificare

Fiecare fișier de pe card intră într-o categorie cu o politică clară. Video-urile se copiază plat, fișier cu fișier, fără structura cardului.

| Categorie | Exemple | Ce se întâmplă |
| --- | --- | --- |
| Photos | ARW, CR3, CR2, NEF, RAF, DNG, RW2, JPG, HEIC/HIF | `Photos/Day …` |
| Videos | MP4, MOV, MXF, BRAW, MTS, INSV | `Videos/Day …` |
| Audio | WAV, MP3 (Zoom, DJI Mic, Tascam) | `Audio/Day …`, doar dacă există (propunere) |
| Sidecar-uri utile | XMP, SRT de la DJI (telemetrie GPS), XML Sony (`C0001M01.XML`) | Lângă fișierul lor, cu același prefix |
| Proxy-uri | Sony `SUB/…S03.MP4`, GoPro `.LRV`, DJI `.LRF` | Sărite implicit, contabilizate |
| Miniaturi și fișiere de sistem | THM, CTG, BIN, `AVINDEX`, `MEDIAPRO.XML`, `CLIPINF` | Sărite, contabilizate |

**Cazuri speciale**

- **RAW + JPEG cu același nume** rămân împreună, cu același prefix.
- **Live Photos (HEIC + MOV scurt)** rămân împreună în Photos.
- **Clipuri împărțite în bucăți** (chapter-urile GoPro `GX010001`, `GX020001`; tăierea la 4 GB pe carduri FAT32) sunt grupate. Toate bucățile merg în ziua primei bucăți, iar numele le păstrează ordinea.
- **Clip început la 23:50 și terminat la 00:20** aparține zilei în care a început (ora de start, nu de final).
- **Formate care se strică dacă sunt aplatizate:** RED (folderul `.RDC` cu segmente), Panasonic P2 (audio și video separate cu nume legate). Se copiază ca unitate, marcate „clip structurat”. Pentru Sony, Canon, DJI, GoPro și iPhone (MP4/MOV), aplatizarea e sigură.
- **Insta360:** perechile de lentile (`_00_` și `_10_`) rămân împreună.
- **Timelapse sau burst cu sute de JPEG:** v1 doar le semnalează în plan; un subfolder automat poate veni ulterior.
- **Extensii cu litere mari sau mici** (`.ARW` / `.arw`): comparație case-insensitive, păstrăm forma originală.

## Timp, fus orar și împărțirea pe zile

Ziua unui fișier se calculează în fusul locului unde ai filmat, nu în fusul laptopului. Modelul are două setări:

- **Fusul proiectului:** o zonă IANA (ex. `America/Los_Angeles`), eventual pe segmente dacă trip-ul trece prin mai multe orașe.
- **Offsetul ceasului fiecărei camere:** ora pe care o arăta camera față de UTC (ex. +02:00 dacă a rămas pe ora României). E un offset fix, pentru că ceasul camerei nu trece singur la ora de iarnă.

Ora reală (UTC) = ora din fișier minus offsetul camerei. Ziua = ora UTC convertită în fusul proiectului.

**Surse de timp, în ordinea încrederii**

1. `GPSDateTime` (UTC, precis). Dacă există, calibrează automat offsetul camerei.
2. `DateTimeOriginal` + `OffsetTimeOriginal` (camerele noi și telefoanele scriu fusul).
3. `DateTimeOriginal` fără fus → se aplică offsetul camerei.
4. Video, `CreateDate`: standardul spune UTC, dar multe camere scriu ora locală. Profil per model de cameră, confirmat cu un eșantion.
5. Sidecar-uri cu fus orar (XML Sony).
6. Data modificării fișierului, ultima soluție, cu „încredere scăzută”: la video e ora de final, iar pe FAT/exFAT e interpretată după fusul calculatorului (exact problema din San Francisco).

| Situație | Mitigare |
| --- | --- |
| Camera pe ora României în SF | Offset camera +02:00 (ora de iarnă UE, după 25.10.2026) sau +03:00 dacă a rămas pe ora de vară |
| Ceas resetat după scoaterea bateriei (2000-01-01 etc.) | Date implauzibile detectate (în afara proiectului, date implicite) → flag + corecție per card |
| Mai multe camere nesincronizate | Offset per corp de cameră, după serialul corpului |
| Calibrare | Poză de referință cu ceasul telefonului, GPS de la telefon sau dronă, ori „camera era cu 9h în urmă” |
| Schimbarea orei în timpul călătoriei (SUA: 01.11.2026, UE: 25.10.2026) | Conversia IANA o tratează corect; offsetul camerei rămâne fix |
| Filmezi la 01:30 noaptea | Oră de tăiere a zilei (propunere: 04:00), ca să rămână în ziua trăită |
| Footage înainte de start (aeroport) | `Day 00` sau folder „Pre-trip” (decizie) |
| Adaugi mai târziu un card cu footage mai vechi | Numerotarea zilelor e fixată de data de start a proiectului, nu de primul fișier, deci nu se renumerotează nimic |
| Zile fără footage | Folderul nu se creează (pot exista goluri: Day 01, Day 03) |
| Fișiere fără nicio dată | Planul nu se aprobă până nu le atribui sau le accepți în „Unsorted” |
| Descoperi după copiere că fusul era greșit | „Re-plan”: previzualizare, apoi mutări pe același volum (fără recopiere), propagate pe backup; avertisment că un proiect Resolve existent va cere relink |

Metadatele originale ale fișierelor nu se modifică niciodată; corecțiile stau în registru și în raport.

**Zi/noapte (opțional):** răsărit și apus din GPS sau din coordonatele orașului proiectului; „seară” începe după apus plus un prag configurabil (ex. 60 de minute).

## Denumire și structură de foldere

Șablonul implicit pentru trip-uri e fix și determinist; aceleași fișiere produc mereu aceeași structură.

```
Trip - San Francisco - November 2026/
  Photos/Day 01 - 02.11.2026/20261102_143012_A7IV_DSC0001.ARW
  Videos/Day 01 - 02.11.2026/20261102_151840_A7IV_C0001.MP4
  _DIT/   (project.json, rapoarte, jurnal)
  ascmhl/ (manifestele de checksum)
```

| Situație | Risc | Mitigare |
| --- | --- | --- |
| Numele lunii | Apare „noiembrie” pe un sistem în română | Listă fixă în engleză, independentă de limba sistemului |
| Trip peste două luni (28.10–05.11) | Lună ambiguă | Implicit luna de start; editabil („October–November 2026”) |
| Caractere interzise pe Windows (`: ? * " < > \|`), punct sau spațiu la final, nume rezervate (CON, AUX, NUL, COM1) | Folder imposibil de creat pe Windows | Curățare automată a numelor de proiect și locație, vizibilă în previzualizare |
| Diacritice („Šibenik”, „Brașov”) | macOS poate stoca forma descompusă (NFD), Windows pe cea compusă (NFC) → același folder pare două la sincronizare | Normalizare NFC peste tot: la scriere, în registru și la comparații |
| Căi lungi pe Windows (limita de 260 de caractere) | Explorer sau Resolve nu deschid fișierul | Motorul folosește căi lungi intern, dar avertizează peste \~240 de caractere |
| `Day 01` vs `day 01` | Pe Mac și Windows e același folder | Comparații case-insensitive |
| Numele camerei | ExifTool dă coduri interne (Sony A7 IV = `ILCE-7M4`, dronele DJI = coduri `FC…`) | Tabel de traducere editabil; eticheta ta se ține minte după serialul corpului |
| Două corpuri de același model | `DSC0001` la aceeași secundă devine posibil | Etichete distincte (`A7IV-A`, `A7IV-B`), propuse automat când apare al doilea corp |
| Burst: mai multe poze în aceeași secundă | Ordine pierdută | Numele original le separă; subsecundele (`SubSecTimeOriginal`) păstrează ordinea |
| Fișier deja redenumit (reingest de pe alt drive) | Prefix dublat | Prefixul existent e detectat și nu se mai adaugă |
| Sidecar-uri (XMP, SRT, `M01.XML`) | Legătura cu clipul ruptă | Primesc același prefix ca fișierul lor |
| Coliziune finală pe nume (foarte rar) | Overwrite | Sufix `_1` + raport |
| Folderul proiectului există deja, făcut manual | Structură dublată sau mutări nedorite | „Adoptare”: scanează, potrivește hash-uri, nu mută nimic fără aprobare |
| Redenumești manual folderul proiectului | Legătura cu registrul se rupe | `_DIT/project.json` cu UUID-ul proiectului păstrează identitatea |

Registrul și raportul păstrează pentru fiecare fișier perechea nume original → nume nou, deci orice fișier poate fi urmărit înapoi până la cardul și calea de pe care a venit.

## Destinații și sisteme de fișiere

Înainte de orice copiere rulează un preflight pe fiecare destinație: spațiu, sistem de fișiere, test de scriere și compatibilitate. Un preflight eșuat blochează planul, nu îl lasă să pornească și să cadă la jumătate.

| Situație | Risc | Mitigare |
| --- | --- | --- |
| Spațiu insuficient | Copiere oprită la jumătate | Preflight: bytes necesari (doar fișierele noi) + marjă (2% sau 2 GB) per destinație |
| Spațiul se termină în timpul copierii (alt program scrie) | Fișier trunchiat | Eroarea e prinsă, jobul intră în pauză cu starea salvată; reiei după ce eliberezi spațiu |
| Destinație FAT32 | Fișierele peste 4 GB nu se pot scrie | Detectat la preflight; fișierele mari sunt blocate cu explicație |
| NTFS pe Mac (doar citire implicit), APFS/HFS+ pe Windows (ilizibile) | Drive inutilizabil pe celălalt sistem | Test de scriere + avertisment de compatibilitate; recomandare exFAT pentru drive-urile folosite pe ambele |
| exFAT scos fără eject | Sistem de fișiere corupt | Flush complet + eject sigur din aplicație; verificare la rece la reconectare |
| Drive read-only sau fără permisiuni | Eșec la primul fișier | Test de scriere (fișier temporar în `_DIT`, fsync, citire, ștergere), doar pe destinație |
| Destinația e cardul însuși sau un folder de pe card | Scriere pe sursă | Blocat |
| Ambele destinații pe același drive fizic | Iluzia unui backup | Avertisment: „nu e backup”, nu contează ca a doua copie |
| Destinație într-un folder Google Drive, Dropbox, iCloud sau OneDrive | Clientul de sync blochează, mută sau înlocuiește fișierele cu placeholder-e după verificare | Avertisment explicit la selectare |
| Drive de rețea sau NAS | Latență, blocări de fișiere | Suportat cu avertisment; registrul SQLite nu stă niciodată pe rețea |
| Scriere dublă SSD + HDD | Viteză limitată, o destinație cade | Citire o dată; scriere în paralel dacă vitezele sunt apropiate, altfel cascadă (secțiunea Performanță); dacă una cade, pauză implicit; opțional „continuă pe una”, iar cealaltă devine „replică în urmă” |
| HDD-ul e acasă, ai doar SSD-ul | O singură copie | Ingest doar pe SSD; banner permanent „X fișiere există într-o singură copie”; sync propus la conectarea HDD-ului |
| Replicile nu erau sincronizate înainte de ingest | Divergență mai mare | Aplicația propune întâi sync |
| Antivirus sau Spotlight blochează fișiere noi | Erori aleatorii de acces | Reîncercări pe erori de blocare; opțional `.metadata_never_index` la rădăcina drive-ului pe Mac |
| La destinație există deja fișierul, identic (registru pierdut) | Recopiere inutilă | Recunoscut după hash, înregistrat, sărit |
| La destinație există fișier cu același nume dar alt conținut | Overwrite | Nu se suprascrie: sufix + conflict în raport |
| HDD mecanic | Verificarea imediată după fiecare fișier provoacă salturi ale capului de citire | Coadă de verificare per dispozitiv, ajustată după tipul drive-ului |

## Întreruperi: deconectare, crash, curent, sleep

Orice întrerupere lasă cel mult un `.part` neverificat, care se șterge și se refăce. Un fișier cu nume final înseamnă întotdeauna un fișier verificat.

| Situație | Mitigare |
| --- | --- |
| Card scos în timpul copierii | Eroarea I/O e prinsă, jobul devine „Întrerupt”; la reintroducere cardul e recunoscut și jobul reia de la fișierul curent, copiat de la zero |
| Destinație scoasă | La fel; la reconectare se curăță `.part`-urile și se reverifică ultimele fișiere scrise, pentru că datele din cache pot să nu fi ajuns pe disc |
| Cablul cititorului mișcat (cad toate sloturile) | Toate joburile intră în pauză și se reiau la reconectare |
| Crash sau aplicația oprită forțat | Jurnal append-only per sesiune; la pornire, joburile neterminate apar cu „Reia”, iar `.part`-urile orfane se șterg |
| Pană de curent sau baterie descărcată | Același mecanism + reverificarea ultimelor fișiere; SQLite cu jurnal tranzacțional nu se corupe |
| Laptopul intră în sleep | Sleep blocat în timpul joburilor (macOS `caffeinate`, Windows `SetThreadExecutionState`); dacă închizi capacul, la trezire drive-urile se remontează și jobul se reia |
| Închizi tab-ul de browser | Copierea continuă pe server; UI-ul se reconectează și arată starea reală |
| Serverul cade cu UI-ul deschis | UI-ul afișează „Motor deconectat”, nu progres fals |
| Două instanțe ale aplicației sau două joburi pe același drive | Lock pe portul serverului + `_DIT/.lock` cu PID, calculator și oră; un lock al unui proces mort e recunoscut și preluat |
| Clip de 50 GB întrerupt la 90% | v1 reia fișierul de la zero (mai sigur); reluarea de la offset, cu verificarea părții deja scrise, poate veni în v2 |

## Verificare, checksum și integritate pe termen lung

Fiecare fișier are un hash xxh128 calculat la sursă și comparat cu hash-ul destinației. xxh128 depășește cu mult viteza oricărui drive, deci nu încetinește copierea; MD5 se poate adăuga opțional, pentru compatibilitate cu alți DIT-i.

**Cinci nivele de verificare**

1. **La citire:** hash-ul sursei se calculează în timp ce se citește cardul.
2. **Per fișier:** destinația se recitește independent, în paralel cu copierea fișierului următor, și se compară.
3. **Audit final:** planul vs realitatea — număr de fișiere și bytes per folder, fiecare fișier de pe card mapat, niciun fișier în plus neașteptat.
4. **La rece:** după eject și reconectare (pe Mac, remontare automată), se recitește tot și se compară cu manifestul.
5. **Paranoid mode (opțional):** recitește și sursa după copiere.

**Două capcane și cum le evităm**

- **Cache-ul sistemului.** Imediat după scriere, sistemul poate servi recitirea din RAM, nu de pe disc, deci verificarea ar trece chiar dacă discul a scris greșit. Soluția: un helper nativ mic care citește fără cache (macOS `F_NOCACHE`, Windows `FILE_FLAG_NO_BUFFERING`); dacă nu e disponibil, verificarea la rece acoperă golul.
- **O eroare în memoria RAM.** Hash-ul sursei se calculează din același bloc care se scrie, deci un bloc corupt în memorie ar da hash-uri egale. Doar paranoid mode prinde asta, recitind cardul. E rar, dar e motivul pentru care există modul.

**Manifeste MHL.** Fiecare proiect are un folder `ascmhl/` în standardul ASC MHL v2, cu o generație nouă la fiecare ingest sau sync. Silverstack, Hedge și Offload le pot verifica, iar testele le validează cu tool-ul oficial `ascmhl`.

**Health check periodic.** Aplicația recitește arhiva și compară cu hash-urile salvate, cu reminder la 3–6 luni. Așa se prinde degradarea lentă a datelor pe un drive (bit rot).

**Auto-reparare.** Dacă un fișier e corupt pe un drive și intact pe altul, aplicația propune înlocuirea din copia sănătoasă, verificată. Nu face nimic fără aprobare.

**Statusuri.** Un fișier poate fi: Pending, Copying, Verifying, Verified, Mismatch (în reîncercare), Failed, Unreadable, Duplicate sau Excluded. Un card e verde („Safe to format”) doar dacă toate fișierele media sunt Verified pe 2 drive-uri fizice diferite, galben cu o singură copie și roșu cu erori.

## Sincronizare SSD ↔ HDD

Sincronizarea compară trei stări: ultima stare sincronizată comună, SSD-ul acum și HDD-ul acum. Așa știe ce drive s-a schimbat, fără să ghicească după date (care se modifică la copierea între sisteme). Schimbările se detectează pe hash.

Fiecare proiect are o listă de replici (SSD, HDD, eventual un al doilea HDD), fiecare cu status: În sync · În urmă · Divergent · Lipsă. Implicit SSD-ul e master (lucrezi pe el) și HDD-ul e backup, dar algoritmul funcționează în ambele direcții.

| Situație | Acțiune propusă |
| --- | --- |
| Fișier nou pe SSD | Copiat pe HDD, cu verificare |
| Fișier mutat sau redenumit pe SSD (același hash, altă cale) | Mutat și pe HDD, fără recopiere |
| Folderul proiectului redenumit | Mutare, recunoscută prin UUID-ul proiectului |
| Fișier modificat pe SSD | Copiat pe HDD; versiunea veche păstrată în `_DIT/Versions` |
| Fișier modificat diferit pe ambele | Conflict: ambele versiuni păstrate, tu alegi |
| Fișier șters pe SSD | Nu se șterge automat; listă „șters pe SSD, șterg și pe HDD?”; la aprobare merge în carantină, cu retenție (propunere: 30 de zile) |
| Fișier dispărut de pe HDD, dar prezent în registrul lui | Posibilă ștergere accidentală → restaurare din SSD propusă |
| Fișier corupt pe HDD (hash greșit) | Restaurare din copia sănătoasă de pe SSD |
| Fișiere generate de Resolve (cache, proxy, render) | Excluse după tipare configurabile (`CacheClip`, `.gallery`, `ProxyMedia`); proiectele `.drp` și exporturile, incluse opțional |
| Fișier deschis sau în curs de scriere (export activ) | Detectat prin schimbarea mărimii în timpul copierii → amânat, raportat |
| Doar unul dintre drive-uri e conectat | Sync în așteptare, banner până la conectare |
| Proiect mutat pe alt SSD (spațiu plin) | „Migrare”: copiere verificată; vechea locație devine replică sau se eliberează doar cu aprobare |
| Sync întrerupt | Reluabil ca orice job |

## Registrul și recuperarea lui

Registrul există în trei locuri, deci pierderea unuia nu pierde istoricul.

1. **Pe fiecare drive:** `_DIT/registry.sqlite`, cu căi relative la rădăcina drive-ului, ca să călătorească odată cu drive-ul.
2. **Catalogul global pe calculator:** toate cardurile, drive-urile și proiectele văzute vreodată.
3. **Manifestele MHL din fiecare proiect:** text citibil de oameni, sursa de adevăr de rezervă.

**Ce ține pentru fiecare fișier:** hash, mărime, nume și cale originală pe card, identitatea cardului și generația lui, camera (serial), timpii originali, corectați și sursa lor, destinațiile cu status pe fiecare, sesiunea. Nu ține conținutul pozelor; GPS-ul rămâne local.

| Situație | Mitigare |
| --- | --- |
| `_DIT` șters sau registru corupt | „Reindex”: reconstruire din MHL + scanare + hash, completată din catalogul global |
| Registrul pe un drive extern scos în timpul scrierii | SQLite cu jurnal tranzacțional clasic și commit-uri pe loturi; backup automat al registrului (ultimele 10 versiuni) |
| Folosești drive-ul pe Mac și pe Windows | Căi cu `/`, nume NFC, fără litere de drive; catalogul fiecărui calculator se completează la conectare |
| Aplicația se actualizează și schema se schimbă | Schema versionată, migrări automate, backup înainte de fiecare migrare |

## Diferențe Windows vs macOS

Codul e unul singur (Node + TypeScript); tot ce ține de sistemul de operare stă izolat în module de platformă, în spatele aceleiași interfețe. Testele automate rulează pe ambele sisteme.

| Zonă | macOS | Windows |
| --- | --- | --- |
| Detectare drive-uri | `diskutil list/info -plist`, evenimente de montare în `/Volumes` | PowerShell `Get-Volume`, `Get-Disk`, WMI |
| Tip dispozitiv (pentru iconițe: card, SSD, HDD, intern) | `diskutil info`: Removable, Protocol (USB, SD), Solid State | `Get-PhysicalDisk`: MediaType (SSD/HDD), BusType (USB, SD, NVMe) |
| Eject | `diskutil eject` | API-ul de eject al sistemului |
| Blocare sleep | `caffeinate` | `SetThreadExecutionState` |
| Citire fără cache | `F_NOCACHE` | `FILE_FLAG_NO_BUFFERING` |
| Permisiuni | Prima accesare a volumelor externe cere aprobare pentru terminal/Node | Defender poate scana sau bloca fișierele noi |
| Unicode în nume | Poate apărea forma descompusă (NFD) | Forma compusă (NFC) |
| Limite de nume | — | 260 de caractere implicit, nume rezervate |
| ExifTool | Instalat prin Homebrew | Executabil Windows; obligatoriu `-charset filename=utf8` pentru căi cu diacritice |
| Ascunderea `.part`-urilor | Prefix cu punct | Atribut „hidden” |

La pornire, aplicația verifică dependențele (versiunea ExifTool, helper-ul nativ) și îți spune exact ce lipsește, în loc să eșueze la mijlocul unei copieri. ExifTool rulează în mod persistent (`-stay_open`), ca să citească rapid metadatele a mii de fișiere.

## Planificare, previzualizare și aprobare

Nimic nu se copiază până nu vezi și aprobi planul. Planul e un dry-run complet: arată exact ce va exista pe fiecare destinație după copiere.

**Ce arată planul**

- Arborele final, cu numărul de fișiere și GB pe fiecare folder.
- Diferența față de destinație: noi · deja existente · conflicte.
- Fișierele cu încredere scăzută la oră, duplicatele și excluderile, fiecare cu motiv.
- Spațiul necesar vs disponibil pe fiecare destinație și durata estimată.
- Miniaturi pe zile, extrase din preview-ul încorporat al RAW-urilor (rapid, fără decodare).

**Calibrarea timpului.** Pentru fiecare cameră, planul arată câteva eșantioane cu miniatură („acest clip apare la 22:14, 5 noiembrie — corect?”). Corectezi o dată, iar corecția se aplică întregii camere.

**Fișiere în afara proiectului.** Ce iese din intervalul proiectului ajunge într-un „Inbox”, iar planul nu poate fi aprobat până nu decizi: atribui, alt proiect sau „Unsorted”. Un card cu footage din mai multe proiecte e împărțit după intervale de date.

**Editare înainte de aprobare.** Poți muta un fișier sau un grup în altă zi, schimba eticheta camerei sau exclude ceva.

**Aprobare = plan înghețat.** Planul primește un ID și un hash. La start, aplicația reverifică amprenta cardului, destinația și spațiul. Dacă ceva diferă, planul expiră și se recalculează.

## Status, raport și notificări

UI-ul arată în timp real schema sursă → destinații, cu contoare „X din Y” pe fiecare folder, bara globală (fișiere, GB, MB/s, ETA calculat pe o medie mobilă) și statusul fiecărui fișier. Serverul e sursa de adevăr; UI-ul doar afișează.

**Raportul fiecărei sesiuni** (HTML, PDF și JSON, în `_DIT/Reports`):

- **Surse:** cardul (etichetă, serial, capacitate, generație) și cititorul.
- **Destinații:** drive, sistem de fișiere, spațiu înainte și după.
- **Rezumat:** fișiere și bytes copiați, deja existenți, duplicate, excluse cu motiv, erori, reîncercări.
- **Contabilitatea cardului:** total pe card = copiate + deja existente + duplicate + excluse. Dacă suma nu se închide, raportul e roșu.
- **Corecții de timp:** camera, offsetul aplicat și sursa lui.
- **Integritate:** algoritmul de hash, referința la manifestul MHL, rezultatul fiecărui nivel de verificare.
- **Timpi:** start, final, viteză medie pe fiecare drive.
- **Narațiunea lui Claude:** rezumatul scris din jurnalul structurat, nu inventat — ce a decis și de ce, ce a mers prost, ce a reparat.

**Notificări:** notificare de sistem și sunet la final, la eroare și la „Safe to format”. Un banner persistent arată fișierele care există într-o singură copie. Istoricul tuturor sesiunilor e căutabil.

## Claude, CLI și comenzi vocale

UI-ul și CLI-ul vorbesc cu același motor, deci nu există două surse de adevăr și nicio cursă între ele. Claude folosește CLI-ul, cu output JSON.

| Comandă | Ce face |
| --- | --- |
| `dit status` | Surse, destinații, joburi, fișiere cu o singură copie |
| `dit scan` | Identifică sursele și citește metadatele |
| `dit plan --project …` | Construiește planul (dry-run) |
| `dit approve <plan-id>` | Îngheață planul |
| `dit run <plan-id>` | Execută un plan aprobat |
| `dit verify <drive\|project> [--cold]` | Reverifică față de manifest |
| `dit sync <project>` | Compară replicile și propune acțiuni |
| `dit report <session>` | Generează sau citește raportul |
| `dit eject <card>` | Eject sigur, doar după verificare |

**Reguli de siguranță**

- **Implicit dry-run:** orice comandă care scrie cere un plan aprobat.
- **Aprobările sunt ale tale:** planurile, ștergerile din carantină, re-plan-ul cu mutări și migrările se aprobă din UI sau prin confirmarea ta explicită în conversație. Skill-ul îi interzice lui Claude să aprobe singur, iar CLI-ul cere hash-ul planului pe care l-ai văzut.
- **Ambiguitate:** „copiază cardul” cu două carduri introduse → Claude întreabă care.
- **Context în limbaj natural:** „am fost în San Francisco, camera era pe ora României” → Claude îl traduce în setări (`America/Los_Angeles`, offset +02:00) și ți le arată înainte de plan.
- **Întrebări:** Claude citește registrul și rapoartele ca să răspundă la „ce carduri pot formata?” sau „ce fișiere au o singură copie?”.

Comenzile vocale depind de interfața Claude pe care o folosești: trebuie să aibă voice mode și acces la shell-ul calculatorului. Aplicația nu are nevoie de nimic special pentru asta.

## Testare: cum demonstrăm că funcționează

Fiecare caz din documentul ăsta devine un test automat, iar aplicația nu se folosește pe footage real până nu trece protocolul pe hardware de mai jos.

**Teste automate**

- **Carduri simulate:** fișiere-imagine FAT32/exFAT cu media reale de la camerele tale, montate automat (macOS `hdiutil`, Windows VHD). Testele se repetă fără hardware.
- **Fault injection:** eroare I/O la mijlocul fișierului (card scos), disc plin, un bit inversat intenționat în fișierul scris (verificarea trebuie să-l prindă), drive lent, procesul omorât la mijloc și reluat, cititor care returnează date diferite.
- **Timp:** ceas greșit, video în UTC vs local, schimbarea orei, clip peste miezul nopții, chapter-uri.
- **Nume:** NFD/NFC, nume rezervate Windows, căi lungi, coliziuni, două corpuri de același model, fișiere peste 4 GB spre FAT32.
- **CI pe macOS și Windows** la fiecare modificare, inclusiv benchmark-ul de viteză față de copierea nativă (criteriile din secțiunea Performanță).

**Invarianți verificați după fiecare test**

- Cardul are același hash înainte și după (nimic scris pe sursă).
- Niciun fișier cu nume final nu e neverificat.
- Registrul nu declară nimic ce nu s-a întâmplat.
- Contabilitatea cardului se închide.

**Protocol pe hardware real, înainte de prima folosire serioasă**

- [ ] Card de test copiat pe SSD + HDD, raport verde
- [ ] Card scos la mijlocul copierii, apoi reluat
- [ ] HDD deconectat în timpul scrierii duble
- [ ] Card reformatat în cameră și reintrodus
- [ ] Același card citit din alt slot și alt cititor
- [ ] Manifestul MHL verificat cu un tool consacrat (Offload sau Hedge)
- [ ] Sync după modificări pe SSD (fișier nou, mutat, șters)

Până trece protocolul, cardurile rămân neformatate după fiecare ingest.

## Decizii rămase

Aceste răspunsuri intră direct în promptul pentru Claude Code.

| # | Decizie | Propunere |
| --- | --- | --- |
| 1 | Ora de tăiere a zilei | 04:00 |
| 2 | Footage dinaintea startului proiectului | `Day 00 - <data>` |
| 3 | Audio ca a treia categorie | Da, doar dacă există fișiere audio |
| 4 | Proxy-uri (Sony SUB, GoPro LRV, DJI LRF) | Sărite |
| 5 | JPEG când există RAW-ul pereche | Copiat |
| 6 | Copii necesare pentru „Safe to format” | 2, pe drive-uri fizice diferite |
| 7 | Retenția carantinei | 30 de zile |
| 8 | Sistemul de fișiere al drive-urilor tale | exFAT, dacă le folosești pe Mac și Windows |

**Ce am nevoie de la tine:** lista camerelor pe care le folosești și câteva fișiere-mostră de la fiecare (un RAW și un clip video). Din ele construim profilurile de timp și testele automate.
