// Zoom Server-to-Server OAuth client — creates a real Zoom meeting for the
// designer-led zoom-meeting flow and returns the join link.
//
// Auth: account_credentials grant (no per-user login). Access token cached for
// its lifetime. Host is the S2S account owner via the `me` context (override
// with ZOOM_HOST_USER). Degrades gracefully: if ZOOM_* env is missing,
// createZoomMeeting() returns null so the booking still succeeds (no link).
import axios from 'axios';

const ACCOUNT_ID = process.env.ZOOM_ACCOUNT_ID;
const CLIENT_ID = process.env.ZOOM_CLIENT_ID;
const CLIENT_SECRET = process.env.ZOOM_CLIENT_SECRET;
const HOST = process.env.ZOOM_HOST_USER || 'me'; // 'me' = the S2S account owner
const TIMEZONE = process.env.ZOOM_TIMEZONE || 'Asia/Kolkata';
const DEFAULT_DURATION = Number(process.env.ZOOM_DEFAULT_DURATION) || 40;

const OAUTH_URL = 'https://zoom.us/oauth/token';
const API = 'https://api.zoom.us/v2';

export const isZoomConfigured = () => Boolean(ACCOUNT_ID && CLIENT_ID && CLIENT_SECRET);

let cachedToken = null;
let tokenExpiresAt = 0;

async function getToken() {
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;
  const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
  const { data } = await axios.post(OAUTH_URL, null, {
    params: { grant_type: 'account_credentials', account_id: ACCOUNT_ID },
    headers: { Authorization: `Basic ${basic}` },
    timeout: 15000,
  });
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + ((data.expires_in || 3600) - 60) * 1000; // refresh 1 min early
  return cachedToken;
}

const authHeaders = async () => ({
  Authorization: `Bearer ${await getToken()}`,
  'Content-Type': 'application/json',
});

// Zoom honours a local-naive 'YYYY-MM-DDTHH:MM:SS' paired with `timezone`, so
// the time the rep entered is used as-is (in Asia/Kolkata) rather than shifted.
function toZoomLocal(startTime) {
  const s = typeof startTime === 'string' ? startTime : new Date(startTime).toISOString();
  return s.replace(/\.\d{3}/, '').replace(/Z$/i, '').slice(0, 19);
}

/**
 * Create a scheduled Zoom meeting.
 * @returns {Promise<{id, joinUrl, startUrl, passcode, hostEmail}|null>} — null if Zoom isn't configured.
 * Throws if configured but the API call fails (callers treat it as non-blocking).
 */
export async function createZoomMeeting({ topic, startTime, durationMinutes, timezone } = {}) {
  if (!isZoomConfigured()) return null;
  const body = {
    topic: (topic || 'Chesa Dental — Zoom Meeting').slice(0, 200),
    type: 2, // scheduled
    start_time: toZoomLocal(startTime),
    duration: Number(durationMinutes) || DEFAULT_DURATION,
    timezone: timezone || TIMEZONE,
    settings: {
      join_before_host: true,
      waiting_room: false,
      approval_type: 2, // no registration required
      audio: 'both',
      auto_recording: 'none',
    },
  };
  const { data } = await axios.post(
    `${API}/users/${encodeURIComponent(HOST)}/meetings`,
    body,
    { headers: await authHeaders(), timeout: 20000 },
  );
  return {
    id: data.id,
    joinUrl: data.join_url,
    startUrl: data.start_url,
    passcode: data.password || null,
    hostEmail: data.host_email || null,
  };
}

// Reschedule (used when a meeting time changes — phase 2 wiring).
export async function updateZoomMeeting(meetingId, { startTime, durationMinutes, topic } = {}) {
  if (!isZoomConfigured() || !meetingId) return;
  const patch = {};
  if (startTime) patch.start_time = toZoomLocal(startTime);
  if (durationMinutes) patch.duration = Number(durationMinutes);
  if (topic) patch.topic = topic;
  if (!Object.keys(patch).length) return;
  await axios.patch(`${API}/meetings/${meetingId}`, patch, { headers: await authHeaders(), timeout: 15000 });
}

// Cancel the Zoom meeting (used on lead lost/cancelled — phase 2 wiring).
export async function deleteZoomMeeting(meetingId) {
  if (!isZoomConfigured() || !meetingId) return;
  await axios.delete(`${API}/meetings/${meetingId}`, { headers: await authHeaders(), timeout: 15000 });
}
