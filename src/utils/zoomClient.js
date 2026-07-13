import axios from 'axios';

const ACCOUNT_ID = process.env.ZOOM_ACCOUNT_ID;
const CLIENT_ID = process.env.ZOOM_CLIENT_ID;
const CLIENT_SECRET = process.env.ZOOM_CLIENT_SECRET;
const HOST = process.env.ZOOM_HOST_USER || 'me';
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
  tokenExpiresAt = Date.now() + ((data.expires_in || 3600) - 60) * 1000;
  return cachedToken;
}

const authHeaders = async () => ({
  Authorization: `Bearer ${await getToken()}`,
  'Content-Type': 'application/json',
});

function toZoomLocal(startTime) {
  const s = typeof startTime === 'string' ? startTime : new Date(startTime).toISOString();
  return s.replace(/\.\d{3}/, '').replace(/Z$/i, '').slice(0, 19);
}

export async function createZoomMeeting({ topic, startTime, durationMinutes, timezone } = {}) {
  if (!isZoomConfigured()) return null;
  const body = {
    topic: (topic || 'Chesa Dental — Zoom Meeting').slice(0, 200),
    type: 2,
    start_time: toZoomLocal(startTime),
    duration: Number(durationMinutes) || DEFAULT_DURATION,
    timezone: timezone || TIMEZONE,
    settings: {
      join_before_host: true,
      waiting_room: false,
      approval_type: 2,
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

export async function updateZoomMeeting(meetingId, { startTime, durationMinutes, topic } = {}) {
  if (!isZoomConfigured() || !meetingId) return;
  const patch = {};
  if (startTime) patch.start_time = toZoomLocal(startTime);
  if (durationMinutes) patch.duration = Number(durationMinutes);
  if (topic) patch.topic = topic;
  if (!Object.keys(patch).length) return;
  await axios.patch(`${API}/meetings/${meetingId}`, patch, { headers: await authHeaders(), timeout: 15000 });
}

export async function deleteZoomMeeting(meetingId) {
  if (!isZoomConfigured() || !meetingId) return;
  await axios.delete(`${API}/meetings/${meetingId}`, { headers: await authHeaders(), timeout: 15000 });
}
