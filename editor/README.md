# Letter editor

A page for writing the new year's letters and preparing their pictures, from a phone or a laptop.
It is plain static files: GitHub Pages serves it next to the site, at `/editor/`.

## What it does

- Shows a letter exactly as the site draws it (same `letters.css`). Tap text to write; tap a photo to change it.
- Adds photos and videos from the device. A photo is shrunk to at most 1600 × 1200 and saved as a JPEG,
  which also strips the camera's metadata (location included). A video is trimmed to the seconds you
  choose, cropped, and saved as a silent looping video (or GIF) 500 pixels wide.
- A placed photo or clip can be edited again: select it and press **Edit**, or tap it twice. Photos can be
  cropped, turned, and given a size (800 to 2400 pixels wide) and a JPEG quality. The editor shows the
  result at actual size, with its file size, before you use it.
- A video waiting in "Photos and clips" shows a still from it and its length, so you can tell videos apart
  before clipping them. (The film icon stays if this browser cannot play the video.)
- "Photos and clips" has two sections, photos and videos, each in the order the pictures were taken (from
  the date in the file name or the one the camera wrote into the photo). What is already used stays in
  the list with a mark ("✓ in letter", "✓ clipped"); a clipped video can be clipped again.
- An HEVC phone video (browsers show it as black or as coloured noise, or not at all) is always converted on
  the laptop with ffmpeg the first time it is opened there, and the clip is cut from that copy. Without
  the laptop, or without ffmpeg on it, the editor says so and refuses to save a black clip.
- A clip can play slower or faster than the video it is cut from (¼ speed to 8× faster). The speed is
  part of the saved file; faster clips have fewer frames and are smaller.
- A clip is previewed before it is placed, with its file size. It is saved as a small silent looping video,
  H.264 MP4, which every browser and phone plays; the laptop cuts it from the original with ffmpeg, so the
  result is the same whichever browser asks. GIF (32 to 255 colours) can be chosen instead and is many times
  larger. On the site without the laptop the browser makes the clip: MP4 in Chrome and Safari; Firefox can
  only record WebM, so GIF comes first there.
- Photos and clips are moved by dragging, within a row or to another row (an empty one too); a line shows
  where they will land. With a finger, hold the photo a moment first. Escape puts it back. Undo works.
- Whole photo rows and paragraphs are moved by dragging the grip (⠿) beside them. It shows next to the row
  under the mouse; on a phone, tap the row first.
- Sets which part of a photo shows in its frame ("Reframe"): drag the photo. A photo fills its frame, so at
  first it only moves along the side that overflows. Zoom in (the − and + buttons, two fingers, or the
  mouse wheel) and it moves every way. The file is not changed; the page records the position and zoom.
- The page it writes loads calmly: the text is there at once, every picture has its place and size before
  it arrives (so nothing moves), and each photo shows a tiny blurred stand-in until it has loaded. Photos
  load top to bottom as the reader reaches them. Clips wait until the page and its first photos are in,
  then start one at a time from the top. The stand-ins live in the page itself, about 1 KB a picture.
- Every photo and clip on the page is a link to its own file, as in the earlier letters: a click opens it large.
- The header shows what the letter weighs as it stands ("Page 2.4 MB"): the page, its style sheet and every
  picture and clip placed in it. It changes as you work, before anything is saved. Tap it for the list,
  largest first, and tap an entry to edit it; earlier letters are shown for comparison.
- On the site, **Save** writes the page, its pictures and (when you tick it under ⋯) the home-page link as
  one commit to the repository; the site updates about a minute later. Run from a laptop, everything is
  saved as you go and shared live between everyone using it (see below).
- Work not saved yet is kept in the browser, so a reload or a lost connection does not lose it. Switching
  to another letter and back keeps it too.

The letter's HTML file is the only saved form of a letter. Old letters open too.

## Two ways to work

**Live, from a phone or any browser.** Open `/editor/` on the site and sign in with a GitHub token (below).
Save commits straight to the repository; the site updates about a minute later.

**From a clone, on a laptop.** No token. In a checkout of this repository:

    node editor/serve.js          # then open http://localhost:8026/editor/

There is no Save button here. Every change is written into the folder as it is made: pictures the moment
they are added or edited, the page a moment after each change. The header says "Saving…" and then
"Saved". It stops there: the header shows how many files are waiting, and ⋯ → Publish shows the commands.
You publish by hand:

    git add -A
    git commit -m "2026 letter"
    git push

`node editor/serve.js --lan` also lets phones on the same network use the laptop's copy.

### Dark mode

The editor is light or dark like the device it runs on. To choose yourself: ⋯ → Colours of the editor. The
choice is kept in that browser only. It never touches the letter: visitors always see it on white.

### Several people at once

Everyone who opens the editor from the same laptop works on the same letter, in the same folder:

- What one person types, adds, crops, moves or deletes shows on everyone else's screen within a second,
  without reloading. A photo added on one phone is in everyone's "Photos and clips" at once.
- Each person sees where the others are working: a frame in their colour with their name, and their text
  cursor. The name is the kind of device ("iPhone", "Laptop") until it is changed under ⋯ → Your name here.
- Two people changing different paragraphs or rows at the same moment both keep their changes. Two people
  adding to the same photo row both keep their photos. If two people change the *same paragraph* at the
  same moment, both versions are kept one after the other, so no words are lost; delete the one not wanted.
- When the editor itself is updated (a `git pull` on the laptop, say), open windows load the new version by
  themselves within half a minute of nobody touching them. A window too old to do that is told to reload,
  and its changes to the letter wait until it does.
- Undo steps back through your own changes. It is emptied whenever someone else's change arrives, so it
  can never take back their work.
- The originals of photos and videos are sent to the laptop too (after the pictures themselves, one at a
  time), so anyone can crop a photo again from the full picture or cut a new clip from a video someone
  else added. They are kept in `editor/.work/`, which git ignores: they are never published.
- If the laptop cannot be reached, the header says "Not saved yet" and the editor keeps trying. The work
  is kept in the browser meanwhile and is sent when the laptop is back, even after a reload.
- Switching to another letter (to look something up in last year's) and back loses nothing.

It needs Node 18 or newer and nothing else. On a new laptop (Ubuntu or macOS) this installs it:

    editor/setup.sh

## Getting a GitHub token (for the live way)

About two minutes, once per device. The sign-in sheet in the editor lists the same steps.

1. Sign in to GitHub as the account that owns this repository and open
   <https://github.com/settings/personal-access-tokens/new>
   (profile picture → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token).
2. **Token name**: anything, such as "Letter editor". **Expiration**: your choice; when it runs out, make a new one the same way.
3. **Resource owner**: the account that owns this repository.
4. **Repository access**: "Only select repositories", then choose this repository.
5. **Permissions → Repository permissions → Contents**: "Read and write". GitHub adds "Metadata: Read-only" by itself.
6. Press **Generate token** and copy it. It starts with `github_pat_` and is shown only once.
7. In the editor, paste it into the sign-in sheet. Tick "Remember on this device" to skip this next time on
   that phone or laptop; leave it unticked on a borrowed one.

The token can change this one repository and nothing else. To cancel it, delete it on the same GitHub page.
A fine-grained token only reaches repositories its own account owns, so someone who is a collaborator
rather than the owner either uses a token the owner made for them, or works from a clone.

Nothing secret is stored in this repository: the token (and the optional Google client ID) live in the
browser, for the tab's session unless "Remember on this device" is ticked.

## Google Photos (optional)

On an Android phone nothing is needed: "From this device" opens the phone's photo picker, which already
shows the Google Photos library. On a laptop, downloading from photos.google.com and using "From this
device" always works.

The "Google Photos" button picks straight from the library. It needs a Google client ID, entered under
⋯ → Settings: in Google Cloud Console create a project, enable "Google Photos Picker API", create an OAuth
client of type "Web application", and list the site's address (and `http://localhost:8026` for a clone)
under "Authorized JavaScript origins". While the consent screen is in "Testing", add your Google accounts
as test users.

## Turning the editor off and on

GitHub Pages does not publish folders whose names start with an underscore.

    git mv editor _editor     # off
    git mv _editor editor     # on

Without a token the page can read the (already public) site and change nothing.

## Working on the editor itself

Run it from a clone as above. `editor/setup.sh --test` installs what the tests need (ffmpeg, Firefox and
its driver); `editor/setup.sh --check` only lists what is missing.

    node editor/test/browser.test.mjs                      # the whole editor, in Firefox
    node editor/test/browser.test.mjs --browser chromium   # the same in Chromium, if it is installed
    node editor/test/gif.test.mjs                          # the GIF writer alone

The browser test works on a throwaway copy of the site: it types a letter, adds a sideways phone photo,
edits it twice, clips videos into a GIF and a small video, saves, and checks the files that land in the
folder. `--show` opens a browser window to watch it, `--phone` uses a phone-sized window, and
`--shots DIR` saves pictures of the editing sheets. Safari is not covered.

## Files

- `index.html`, `editor.css`: the editor's frame. `canvas.css`: selection marks inside the letter preview.
- `js/letter.js`: reads a letter's HTML into blocks and writes it back.
- `js/store.js`: saving through GitHub's API, or through `serve.js`.
- `js/media.js`, `js/cropper.js`, `js/gif.js`: photo and video preparation.
- `js/gphotos.js`: the Google Photos picker.
- `js/app.js`: everything on screen.
- `config.js`: which repository to save to.
- `setup.sh`: installs what a laptop needs. `test/`: the checks above.
