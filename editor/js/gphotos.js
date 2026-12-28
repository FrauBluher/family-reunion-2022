// Choosing photos and videos from Google Photos, with Google's Picker API.
// The sign-in happens in the browser and the access lasts an hour; nothing is stored in the repository.
// Needs an OAuth client ID (Settings) whose "Authorized JavaScript origins" include this page's address.

const API = 'https://photospicker.googleapis.com/v1';
const SCOPE = 'https://www.googleapis.com/auth/photospicker.mediaitems.readonly';

let token = null;        // { value, expires }

function loadGoogle() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.onload = resolve;
    s.onerror = () => reject(new Error('Could not load Google sign-in. Check the connection.'));
    document.head.append(s);
  });
}

// Must be called from a tap or click, since Google opens a sign-in window.
export async function signIn(clientId) {
  if (token && token.expires > Date.now() + 60_000) return token.value;
  if (!clientId) throw new Error('Add a Google OAuth client ID in Settings first.');
  await loadGoogle();
  return new Promise((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (res) => {
        if (res.error) return reject(new Error(`Google sign-in failed: ${res.error_description || res.error}`));
        token = { value: res.access_token, expires: Date.now() + Number(res.expires_in || 3600) * 1000 };
        resolve(token.value);
      },
      error_callback: (err) => reject(new Error(err.type === 'popup_closed' ? 'The Google sign-in window was closed.' : `Google sign-in failed: ${err.message || err.type}`)),
    });
    client.requestAccessToken();
  });
}

async function call(path, opts = {}) {
  const res = await fetch(`${API}${path}`, { ...opts, headers: { Authorization: `Bearer ${token.value}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) } });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).error?.message || ''; } catch { /* not JSON */ }
    throw new Error(`Google Photos said ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  return res.status === 204 ? null : res.json();
}

const seconds = (s, fallback) => (s ? parseFloat(s) : fallback);

// Starts a picking session. Open session.pickerUri for the person to choose in Google Photos.
export async function startSession() {
  const session = await call('/sessions', { method: 'POST', body: '{}' });
  return { id: session.id, pickerUri: `${session.pickerUri}/autoclose`, poll: seconds(session.pollingConfig?.pollInterval, 3), timeout: seconds(session.pollingConfig?.timeoutIn, 1800) };
}

// Waits until the person has finished choosing. signal.aborted stops the wait.
export async function waitForPick(session, signal) {
  const deadline = Date.now() + session.timeout * 1000;
  let every = session.poll;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.max(1, every) * 1000));
    if (signal?.aborted) return false;
    const now = await call(`/sessions/${session.id}`);
    if (now.mediaItemsSet) return true;
    every = seconds(now.pollingConfig?.pollInterval, every);
  }
  throw new Error('Google Photos stopped waiting for a selection. Start again.');
}

export async function listPicked(session) {
  const items = [];
  let page = '';
  do {
    const res = await call(`/mediaItems?sessionId=${encodeURIComponent(session.id)}&pageSize=100${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`);
    items.push(...(res.mediaItems || []));
    page = res.nextPageToken || '';
  } while (page);
  return items;
}

export const endSession = (session) => call(`/sessions/${session.id}`, { method: 'DELETE' }).catch(() => {});

// Downloads one picked item. Photos come as JPEG up to 4096 px; videos as MP4.
// useProxy: the editor is running from serve.js, which can fetch what a web page may not.
export async function download(item, useProxy) {
  const file = item.mediaFile;
  const video = item.type === 'VIDEO';
  if (video && file.mediaFileMetadata?.videoMetadata?.processingStatus && file.mediaFileMetadata.videoMetadata.processingStatus !== 'READY') {
    throw new Error(`${file.filename} is still being processed by Google Photos.`);
  }
  const url = `${file.baseUrl}=${video ? 'dv' : 'w4096-h4096'}`;
  const headers = { Authorization: `Bearer ${token.value}` };
  let res;
  try {
    res = await fetch(url, { headers });
  } catch {
    if (!useProxy) {
      const err = new Error('Google Photos would not hand the file to this page.');
      err.blocked = true;
      throw err;
    }
    res = await fetch(`/api/gphoto?url=${encodeURIComponent(url)}`, { headers });
  }
  if (!res.ok) throw new Error(`Could not download ${file.filename} (${res.status}).`);
  const blob = await res.blob();
  const type = video ? 'video/mp4' : blob.type && blob.type.startsWith('image/') ? blob.type : 'image/jpeg';
  return { blob: new Blob([blob], { type }), name: file.filename || (video ? 'video.mp4' : 'photo.jpg') };
}
