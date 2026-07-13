import nodemailer from 'nodemailer';

const MAIL_USER = process.env.MEETING_MAIL_USER || 'manojkumarp@chesadentalcare.com';
const MAIL_PASS = process.env.MEETING_MAIL_PASS;

const createTransporter = () =>
  nodemailer.createTransport({
    host: 'smtp.office365.com',
    port: 587,
    secure: false,
    auth: {
      user: MAIL_USER,
      pass: MAIL_PASS,
    },
    tls: { ciphers: 'SSLv3' },
  });

function buildMeetingEmailHtml({
  meetingType,
  meetingAt,
  customerName,
  telecallerName,
  equipment,
  budgetRange,
  location,
  notes,
  stage,
  zoomJoinUrl,
}) {
  const typeLabel   = meetingType === 'zoom' ? 'Zoom Meeting' : 'Physical Meeting';
  const typeColor   = meetingType === 'zoom' ? '#6366f1' : '#16a34a';
  const dateStr     = new Date(meetingAt).toLocaleString('en-IN', {
    weekday: 'long', year: 'numeric', month: 'long',
    day: 'numeric', hour: '2-digit', minute: '2-digit',
  });

  const rows = [
    ['Meeting Type',   typeLabel],
    ['Date & Time',    dateStr],
    ['Customer',       customerName || '—'],
    ['Equipment',      equipment    || '—'],
    ['Budget Range',   budgetRange  || '—'],
    ['Telecaller',     telecallerName || '—'],
    ...(location ? [['Location', location]] : []),
    ...(stage    ? [['Lead Stage', stage]]  : []),
    ...(notes    ? [['Notes', notes]]       : []),
  ];

  const rowsHtml = rows.map(([label, value]) => `
    <tr>
      <td style="padding:8px 12px;font-weight:600;color:#374151;background:#f9fafb;
                 border-bottom:1px solid #e5e7eb;white-space:nowrap;">${label}</td>
      <td style="padding:8px 12px;color:#111827;border-bottom:1px solid #e5e7eb;">${value}</td>
    </tr>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:Arial,sans-serif;">
  <div style="max-width:600px;margin:32px auto;background:#ffffff;border-radius:8px;
              box-shadow:0 2px 8px rgba(0,0,0,.08);overflow:hidden;">

    <!-- Header -->
    <div style="background:${typeColor};padding:24px 28px;">
      <h1 style="margin:0;color:#fff;font-size:20px;">
        📅 ${typeLabel} Scheduled
      </h1>
      <p style="margin:6px 0 0;color:rgba(255,255,255,.85);font-size:14px;">
        Chesa Dental Care — TeleCRM
      </p>
    </div>

    <!-- Body -->
    <div style="padding:24px 28px;">
      <p style="margin:0 0 18px;font-size:15px;color:#374151;">
        Hello, a <strong>${typeLabel}</strong> has been scheduled. Here are the details:
      </p>

      <table style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;border-radius:6px;overflow:hidden;font-size:14px;">
        ${rowsHtml}
      </table>
      ${meetingType === 'zoom' && zoomJoinUrl ? `
      <div style="text-align:center;margin:24px 0 4px;">
        <a href="${zoomJoinUrl}" style="display:inline-block;background:${typeColor};color:#ffffff;
           text-decoration:none;padding:13px 32px;border-radius:6px;font-size:15px;font-weight:600;">
          ▶ Join Zoom Meeting
        </a>
        <p style="margin:10px 0 0;font-size:12px;color:#6b7280;word-break:break-all;">
          Or open: <a href="${zoomJoinUrl}" style="color:${typeColor};">${zoomJoinUrl}</a>
        </p>
      </div>` : ''}

      <p style="margin:20px 0 0;font-size:13px;color:#6b7280;">
        For any questions, contact us at
        <a href="tel:+917338186333" style="color:${typeColor};">+91 73381 86333</a>
      </p>
    </div>

    <!-- Footer -->
    <div style="background:#f9fafb;padding:14px 28px;border-top:1px solid #e5e7eb;">
      <p style="margin:0;font-size:12px;color:#9ca3af;text-align:center;">
        © Chesa Dental Care. All Rights Reserved.
      </p>
    </div>
  </div>
</body>
</html>`;
}

export async function sendMeetingEmail({
  meetingType, meetingAt,
  customerName, customerEmail,
  telecallerName, telecallerEmail,
  extraEmails = [],
  equipment, budgetRange, location, notes, stage, zoomJoinUrl,
}) {
  if (!MAIL_PASS) {
    console.warn('[meeting-email] MEETING_MAIL_PASS not set — skipping email');
    return;
  }

  const to = [customerEmail, ...extraEmails].filter(Boolean);
  if (!to.length && !telecallerEmail) {
    console.warn('[meeting-email] No recipients — skipping email');
    return;
  }

  const subject = `Meeting Scheduled: ${
    meetingType === 'zoom' ? 'Zoom' : 'Physical'
  } Meeting — ${customerName || 'Lead'} | Chesa Dental Care`;

  const html = buildMeetingEmailHtml({
    meetingType, meetingAt, customerName, telecallerName,
    equipment, budgetRange, location, notes, stage, zoomJoinUrl,
  });

  try {
    const transporter = createTransporter();
    await transporter.sendMail({
      from: `"Chesa Dental Care" <${MAIL_USER}>`,
      to: to.join(', ') || telecallerEmail,
      cc: telecallerEmail && to.length ? telecallerEmail : undefined,
      subject,
      html,
    });
    console.log(`[meeting-email] Sent ${meetingType} meeting email to ${[...to, telecallerEmail].filter(Boolean).join(', ')}`);
  } catch (err) {
    console.error('[meeting-email] Failed to send:', err.message);
  }
}
