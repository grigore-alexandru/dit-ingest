# DIT Ingest

Gets the photos and videos off your camera card onto your drive, **checks that every file arrived intact**, and
sorts them into trip or event folders, day by day.

```
Trip - San Francisco - August 2026/
  Photos/Day 01 - 07.08.2026/20260807_181512_A6400_DSC09365.ARW
  Videos/Day 02 - 08.08.2026/…
```

Everything stays on your computer. The app sends nothing to the internet.

## The most important thing: the AI can do it all for you

You do not have to learn the app. Open **Claude Code**, say what you want in normal words (any language), and it
does the work: finds your card, asks what it needs to know, shows you what will happen, copies, checks, and
tells you the result. The app's screen opens in your browser so you can watch.

> "Copy my card to the SSD. We were in San Francisco, the camera was still on Romanian time."

**It asks before doing anything that matters.** Nothing is copied, renamed, moved or deleted until you have seen
the plan and said yes.

## What you can do

Each item shows what to **say** to Claude and, if you prefer clicking, where it is **on screen**.

### See what is plugged in

Your cards and drives, how many files of each kind (photos, videos, audio), their size, and free space.

- Say: _"What's on the card? How much room is left on my SSD?"_
- On screen: **Ingest** tab.

### Copy a card (or a folder) to one or more drives

Every copy is read back and compared with the original. Files that are already there are not copied twice. Your
card is only read: nothing on it is ever changed.

- Say: _"Copy this card to my SSD as a new trip called Lisbon."_
- On screen: **Ingest** tab → tick the card and the drive → choose the project → **Preview plan** →
  **Approve plan** → **Start copy**. Progress is on the **Live** tab, where you can pause and resume.

Before anything is copied you get a preview: the folders, the days, how many files, which cameras and how much
space is needed.

### Sort by day and fix wrong camera clocks

Files are grouped by the day you shot them, in the local time of the place. Anything shot before 4 a.m. counts
as the previous day. Files get names like `20260807_181512_A6400_DSC09365.ARW` (date, time, camera, original
name).

Forgot to change the camera clock when you travelled? Just say so.

- Say: _"The camera showed Romanian time, but we were in San Francisco."_
- On screen: **Ingest** tab → project settings → **Camera clock offsets**.

### Know when it is safe to erase a card

The app shows **single copy** (the files exist in one place) or **safe to format** (every file on the card is
on at least **two different drives**). Do not erase a card until it says safe to format.

- Say: _"Can I format this card?"_
- On screen: **Registry** tab, which also has the **Eject** button.

### Make a second backup

The simplest way: plug in **both drives before copying** and tick both.

Already copied to one drive and still have the card? Copy it again with both drives ticked; only what is missing
gets copied.

- Say: _"Copy the card to both drives."_

### Keep two drives the same

If a project is already on two drives and one falls behind (for example, you copied a card while the second
drive was at home), **Sync** brings it up to date. It shows every change first.

- Say: _"Sync my Lisbon project to the backup drive."_
- On screen: **Sync** tab → review the list → **Approve sync**.

Sync cannot create the first backup of a project that lives on only one drive.

### Check that your files are still intact

Weeks later, it can re-read everything and tell you if a file is missing or damaged.

- Say: _"Check that my San Francisco files are all OK."_ (ask Claude; there is no button for this)

### Rename files that are already copied

- Say: _"Add the word Golden Gate to the photos from day 3."_ (ask Claude; there is no button for this)

You see the old and new names first.

### See what happened

A report for every copy: what was copied, from where, to where, and whether anything failed.

- Say: _"What did we copy yesterday?"_
- On screen: **Reports** and **History** tabs.

### Choose how folders are organised

Ready-made layouts for a trip, an event or a project, which you can change.

- On screen: **Templates** tab.

## What the AI will not do on its own

- Approve a copy, a sync, a rename or a deletion. You say yes first.
- Delete your files. Deleted items are set aside for 30 days, only when you approve it.
- Format your card. The app has no format button; you do that in the camera.

## What it does not do

- It does not edit, rate or preview your footage.
- It does not upload to the cloud.
- It is a personal project, shared as it is, with no guarantee. Keep your card until you have two copies.

Tested with real cards from a Sony ZV-E10 on a Mac. On Windows it passes the automated tests but has had little
real use. Other cameras should work; check the preview before you approve.

## Install

You need a Mac (macOS 14 or newer) or Windows 10/11.

### The easy way: let Claude Code install it

1. Get [Claude Code](https://claude.com/product/claude-code) (it needs a paid Claude plan). The Claude desktop
   app has it under the **Code** tab.
2. Start a session in any folder and paste:

> Install DIT Ingest from https://github.com/grigore-alexandru/dit-ingest into a folder called dit-ingest in my
> home folder. Follow the Install section of its README, installing anything that is missing (ask me first),
> then start it and open it in my browser.

3. Close that session and start a new one, so Claude picks up what it learned about the app. From now on just
   say what you want: _"offload my card"_.

### By hand

1. Install [Node.js](https://nodejs.org) **24.6 or newer** and [Git](https://git-scm.com/downloads).
2. In Terminal (Mac) or PowerShell (Windows), one line at a time:

```sh
git clone https://github.com/grigore-alexandru/dit-ingest.git
cd dit-ingest
npm install -g pnpm@10
pnpm install
pnpm build
node scripts/install-skill.mjs
```

The last line teaches Claude Code how to use the app.

3. Start it: double-click `scripts/start-mac.command` (Mac) or `scripts\start-win.cmd` (Windows). It opens in
   your browser at http://127.0.0.1:47811.

### Update

In the `dit-ingest` folder, or just ask Claude to _"update DIT Ingest"_:

```sh
node packages/cli/dist/index.js server stop
git pull
pnpm install
pnpm build
node scripts/install-skill.mjs
```

Then start it again.

---

Command line, safety rules in detail and development notes: [docs/DEVELOPERS.md](docs/DEVELOPERS.md).
