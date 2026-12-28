# Letter editor

A page for writing the new year's letters and preparing their pictures, from a phone or a laptop.
It is plain static files: GitHub Pages serves it next to the site, at `/editor/`.

## What it does

- Shows a letter exactly as the site draws it (same `letters.css`). Tap text to write; tap a photo to change it.
- Adds photos and videos from the device. A photo is shrunk to at most 1600 × 1200 and saved as a JPEG,
  which also strips the camera's metadata (location included). A video is trimmed to the seconds you
  choose, cropped, and saved as a looping GIF 500 pixels wide, like the earlier letters.
- Crops photos, and sets which part of a photo shows in its frame ("Reframe").
- **Save** writes the page, its pictures and (when you tick it under ⋯) the home-page link as one commit
  to the repository. The site updates about a minute later.
- Unsaved work is kept in the browser, so a reload or a lost connection does not lose it.

The letter's HTML file is the only saved form of a letter. Old letters open too.

## Signing in

Nothing secret is stored in this repository. Each browser is told two things under ⋯ → Settings,
kept for the tab's session unless you tick "Remember on this device":

1. **GitHub token** (needed to save). Create a fine-grained personal access token at
   <https://github.com/settings/personal-access-tokens/new>: repository access "Only select repositories" →
   this repository; permissions → Contents: Read and write.
2. **Google client ID** (optional, for the "Google Photos" button). In Google Cloud Console: create a project,
   enable "Google Photos Picker API", create an OAuth client of type "Web application", and list the site's
   address (and `http://localhost:8026` if you run it locally) under "Authorized JavaScript origins".
   While the consent screen is in "Testing", add your Google accounts as test users.

On an Android phone the Google step is not needed: "From this device" opens the phone's photo picker,
which already shows the Google Photos library.

## Turning the editor off and on

GitHub Pages does not publish folders whose names start with an underscore.

    git mv editor _editor     # off
    git mv _editor editor     # on

Without a token the page can read the (already public) site and change nothing.

## Running it from a checkout

    node editor/serve.js          # http://localhost:8026/editor/
    node editor/serve.js --lan    # also reachable from a phone on the same network

Saves then go to the files in the checkout instead of GitHub; commit and push as usual.
This is also the way to work on the editor itself. `node editor/test/gif.test.mjs` checks the GIF writer (needs ffmpeg).

## Files

- `index.html`, `editor.css`: the editor's frame. `canvas.css`: selection marks inside the letter preview.
- `js/letter.js`: reads a letter's HTML into blocks and writes it back.
- `js/store.js`: saving through GitHub's API, or through `serve.js`.
- `js/media.js`, `js/cropper.js`, `js/gif.js`: photo and video preparation.
- `js/gphotos.js`: the Google Photos picker.
- `js/app.js`: everything on screen.
- `config.js`: which repository to save to.
