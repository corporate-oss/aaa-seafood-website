// Cloudflare Pages Function — relays the site's contact form to the
// Google Form backend that stores AAA International Seafood's inquiries.
//
// Why this exists: Google Forms silently discards a submission that is
// missing a few hidden anti-abuse fields (fbzx, pageHistory, fvv,
// partialResponse) — it still returns an HTTP 200, so a plain client-side
// POST *looks* successful even though nothing gets recorded. Those fields
// are generated fresh by Google on every load of the live form, and a
// different origin (this site) can't read them out of an embedded Google
// page due to the browser's same-origin policy. So this function runs the
// hand-off server-side: it fetches a fresh copy of the public form,
// harvests the current tokens, then forwards the visitor's answers to
// Google's formResponse endpoint along with them — exactly as if a
// visitor had loaded and submitted the real Google Form, just without
// ever showing them Google's UI.
//
// Responses still land in the same Google Form / linked spreadsheet as
// before. Nothing about the destination changed — only how the hand-off
// to it happens.
//
// Before any of that, submissions are screened for spam (links, spam words,
// forms filled in too fast) — see "Spam screening" below — and the email
// address is checked (typos, throwaway services, domains that can't receive
// mail) — see "Email address checks".
//
// After a successful hand-off, it also sends two emails via Resend: a
// branded confirmation to the visitor (buildConfirmationEmailHtml /
// sendConfirmationEmail, with a separate copy to CONFIRMATION_COPY_TO that also
// shows the visitor's email address) and a copy of the inquiry to the sales team
// (INQUIRY_NOTIFY_TO, sendInquiryNotification). Both run in the background
// via context.waitUntil so a slow or failed email never turns an otherwise
// successful submission into an error for the visitor — their message is
// already safely recorded in the Sheet by that point regardless.

import DISPOSABLE_LIST from './_disposable-domains.js';

const FORM_VIEW_URL =
  'https://docs.google.com/forms/d/e/1FAIpQLSdGEXpdngnj7pHR-G4XFNNNykZAT51z7D9NHcWAVgKb9fn9jQ/viewform';
const FORM_SUBMIT_URL =
  'https://docs.google.com/forms/d/e/1FAIpQLSdGEXpdngnj7pHR-G4XFNNNykZAT51z7D9NHcWAVgKb9fn9jQ/formResponse';

// This is AAA International Seafood's actual production "Contact Form" —
// the one with 144+ real responses already linked to their Google Sheet.
// (An earlier version of this relay pointed at a different, unrelated
// Google Form that happened to share a similar structure; submissions
// were landing there instead of the sheet the business actually checks.)
const FIELD_MAP = {
  name: 'entry.1662757913',
  business: 'entry.825130784',
  city: 'entry.1974016327',
  phone: 'entry.1801123652',
  email: 'entry.1435231468',
  language: 'entry.1526857845',
  message: 'entry.615314997',
  interest: 'entry.2092425535', // "Interested In" (short answer, added Sep 2026)
};

// Choices offered on the site's "Interested In" dropdown.
const INTEREST_OPTIONS = ['Frozen products', 'Fresh products', 'Wholesale', 'Pallet orders', 'Other'];

// The "Preferred Contact Language" question renders as a native dropdown,
// and Google Forms pairs every dropdown/multiple-choice question with a
// hidden "<entry>_sentinel" field (present in the page with no value —
// it's just a marker). Omitting it makes Google silently reject the
// submission: formResponse still returns HTTP 200, but the confirmation
// page never appears and nothing gets recorded. So it has to be sent
// alongside the real answer, even though its value is always empty.
const SENTINEL_FIELDS = ['entry.1526857845_sentinel'];

function extractHidden(html, name) {
  const tagMatch = html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`));
  if (!tagMatch) return null;
  const valueMatch = tagMatch[0].match(/value="([^"]*)"/);
  if (!valueMatch) return null;
  // Google HTML-encodes the value attribute (e.g. &quot; inside JSON blobs).
  return valueMatch[1]
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// --- Confirmation email (sent via Resend) ----------------------------------

const RESEND_API_URL = 'https://api.resend.com/emails';
const EMAIL_FROM = 'AAA International Seafood <no-reply@aaainternationalseafood.com>';
const EMAIL_SUBJECT = "We've received your message — AAA International Seafood";
// Brian gets his own copy of every confirmation the visitor receives, so he
// sees exactly what the customer was sent. It's sent as a separate email
// (not a blind copy) because his copy also lists the customer's email
// address, which the customer's own confirmation leaves out.
const CONFIRMATION_COPY_TO = 'corporate@aaainternationalseafood.com';

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Renders the branded "dockside ledger" confirmation email design the user
// approved as a static mockup, populated with the visitor's own submitted
// values, including the visitor's full message. (In Nov 2026 the message was
// briefly left out because spammers were typing strangers' email addresses
// into the form so our confirmation would carry their ad and links to those
// people. Brian asked for it back; the spam screening in onRequestPost now
// refuses links and drops spam before any email is sent, so the message
// can't carry a link.) Matches the site's design system (dark green header,
// cream recap box, red contact strip) and stacks the contact strip to one
// column under 600px for phone-width inboxes. Pass `email` only for the
// company's copy: it adds an Email row the customer's version doesn't have.
function buildConfirmationEmailHtml({ business, city, phone, language, interest, message, email }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(EMAIL_SUBJECT)}</title>
<style>
  body {
    margin: 0;
    padding: 32px 16px;
    background: #ddd4bf;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
  }
  table { border-collapse: collapse; }
  .email-shell {
    max-width: 600px;
    margin: 0 auto;
    background: #ffffff;
    border: 1px solid #cfc3a3;
    border-radius: 3px;
    box-shadow: 0 12px 30px rgba(18,24,26,0.12);
    overflow: hidden;
  }
  .header-bar { background: #1f332a; padding: 26px 32px; }
  .brand-name { font-family: Georgia, 'Times New Roman', serif; color: #f3efe4; font-size: 1.2rem; font-weight: 700; letter-spacing: 0.3px; }
  .brand-sub { font-family: 'Space Grotesk', -apple-system, sans-serif; color: #9ca69d; font-size: 0.62rem; letter-spacing: 1px; text-transform: uppercase; margin-top: 3px; }

  .body-pad { padding: 34px 32px 8px; }
  .eyebrow { font-family: Georgia, 'Times New Roman', serif; font-style: italic; color: #b9964a; font-size: 0.95rem; margin: 0 0 6px; }
  h1.title { font-family: Georgia, 'Times New Roman', serif; font-weight: 400; font-size: 1.5rem; color: #12181a; margin: 0 0 18px; line-height: 1.25; }
  p.lead { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; font-size: 0.98rem; line-height: 1.6; color: #33362f; margin: 0 0 18px; }

  .recap {
    margin: 4px 0 26px;
    border: 1px solid #dcd2b8;
    border-radius: 3px;
    background: #f6f1e7;
  }
  .recap-head {
    padding: 12px 18px;
    font-family: 'Space Grotesk', -apple-system, sans-serif;
    font-weight: 600;
    font-size: 0.7rem;
    letter-spacing: 0.6px;
    text-transform: uppercase;
    color: #5c6259;
    border-bottom: 1px solid #dcd2b8;
  }
  .recap-row { padding: 12px 18px; border-bottom: 1px solid #e9e1cd; }
  .recap-row:last-child { border-bottom: none; }
  .recap-label { font-family: 'Space Grotesk', -apple-system, sans-serif; font-weight: 600; font-size: 0.66rem; letter-spacing: 0.5px; text-transform: uppercase; color: #8a8578; display: block; margin-bottom: 2px; }
  .recap-value { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; font-size: 0.92rem; color: #12181a; }

  .contact-strip { background: #c1392b; padding: 20px 32px; }
  .contact-strip table td { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; color: #ffffff; font-size: 0.86rem; line-height: 1.5; vertical-align: top; }
  .contact-strip .label { display: block; font-family: 'Space Grotesk', sans-serif; font-weight: 600; font-size: 0.62rem; letter-spacing: 0.5px; text-transform: uppercase; color: #fbe3dd; margin-bottom: 2px; }

  .footer { padding: 20px 32px 26px; }
  .footer p { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; font-size: 0.76rem; color: #8a8578; line-height: 1.6; margin: 0; }

  /* Phone-width inboxes (Apple Mail, Gmail, Outlook.com all honor @media
     in HTML email; Outlook desktop ignores it and keeps the desktop
     layout, which still reads fine at 600px). */
  @media screen and (max-width: 600px) {
    body { padding: 16px 0; }
    .email-shell { max-width: 100% !important; margin: 0 8px; border-radius: 0; }
    .header-bar { padding: 20px 20px !important; }
    .brand-name { font-size: 1.05rem !important; }
    .body-pad { padding: 24px 20px 4px !important; }
    h1.title { font-size: 1.22rem !important; }
    p.lead { font-size: 0.9rem !important; }
    .recap-head, .recap-row { padding: 10px 14px !important; }
    .recap-value { font-size: 0.88rem !important; }
    .contact-strip { padding: 18px 20px !important; }

    /* Stack the address/phone columns on narrow screens */
    .contact-strip table, .contact-strip tr, .contact-strip .cs-cell {
      display: block !important;
      width: 100% !important;
    }
    .contact-strip .cs-cell { padding: 0 0 12px !important; }
    .contact-strip .cs-cell:last-child { padding-bottom: 0 !important; }

    .footer { padding: 16px 20px 22px !important; }
  }
</style>
</head>
<body>
  <div class="email-shell">
    <table role="presentation" width="100%">
      <tr><td class="header-bar">
        <div class="brand-name">AAA INTERNATIONAL SEAFOOD</div>
        <div class="brand-sub">Wholesale Seafood Distributor</div>
      </td></tr>

      <tr><td class="body-pad">
        <p class="eyebrow">Thank you</p>
        <h1 class="title">We've received your message.</h1>
        <p class="lead">
          Thanks for reaching out to AAA International Seafood. This confirms we received your
          submission below — a member of our team will follow up shortly, usually within 48
          business hours.
        </p>

        <div class="recap">
          <div class="recap-head">What you sent us</div>
          <div class="recap-row">
            <span class="recap-label">Restaurant / Business</span>
            <span class="recap-value">${escapeHtml(business)}</span>
          </div>
          <div class="recap-row">
            <span class="recap-label">City</span>
            <span class="recap-value">${escapeHtml(city)}</span>
          </div>
          <div class="recap-row">
            <span class="recap-label">Phone</span>
            <span class="recap-value">${escapeHtml(phone)}</span>
          </div>${email ? `
          <div class="recap-row">
            <span class="recap-label">Email</span>
            <span class="recap-value"><a href="mailto:${escapeHtml(email)}" style="color:#c1392b;">${escapeHtml(email)}</a></span>
          </div>` : ''}
          <div class="recap-row">
            <span class="recap-label">Preferred Contact Language</span>
            <span class="recap-value">${escapeHtml(language)}</span>
          </div>
          <div class="recap-row">
            <span class="recap-label">Interested In</span>
            <span class="recap-value">${interest ? escapeHtml(interest) : '&mdash;'}</span>
          </div>
          <div class="recap-row">
            <span class="recap-label">Message</span>
            <span class="recap-value">${message ? escapeHtml(message).replace(/\r\n|\r|\n/g, '<br>') : '&mdash;'}</span>
          </div>
        </div>
      </td></tr>

      <tr><td class="contact-strip">
        <table role="presentation" width="100%">
          <tr>
            <td class="cs-cell">
              <span class="label">Address</span>
              2535 E 28th Street,<br>Vernon, CA 90058
            </td>
            <td class="cs-cell">
              <span class="label">Phone</span>
              323-582-8003
            </td>
          </tr>
        </table>
      </td></tr>

      <tr><td class="footer">
        <p>
          This is an automated confirmation sent because a message was submitted through the
          contact form at aaainternationalseafood.com. If you didn't submit this, you can
          safely ignore this email.
        </p>
      </td></tr>
    </table>
  </div>
</body>
</html>`;
}

// Best-effort — errors are caught and logged by the caller (via
// context.waitUntil below) rather than propagated, since a confirmation
// email failing should never make an already-successful form submission
// look like it failed.
async function sendConfirmationEmail(env, { business, city, phone, email, language, interest, message }) {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    console.error('RESEND_API_KEY is not configured — skipping confirmation email.');
    return;
  }

  const fields = { business, city, phone, language, interest, message };
  const send = async (to, html, which) => {
    const resp = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from: EMAIL_FROM, to, subject: EMAIL_SUBJECT, html }),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      console.error(`Resend API error on ${which} (${resp.status}): ${errText}`);
    }
  };

  // The customer's confirmation (no email row), then the company's copy (with
  // the customer's email). Sent separately so one failing never stops the other.
  await Promise.all([
    send(email, buildConfirmationEmailHtml(fields), 'confirmation').catch((err) =>
      console.error('Failed to send confirmation:', err)),
    send(CONFIRMATION_COPY_TO, buildConfirmationEmailHtml({ ...fields, email }), 'company copy').catch((err) =>
      console.error('Failed to send company copy of confirmation:', err)),
  ]);
}

// --- Inquiry copy for the sales team (sent via Resend) -----------------------
//
// Every recorded submission is also emailed to the team so nobody has to
// watch the Sheet. Sent from the same no-reply address as the confirmation;
// the customer's email is a clickable link in the body for replying.
const INQUIRY_NOTIFY_TO = 'hitomifukui@aaainternationalseafood.com';

function oneLine(str, max) {
  const flat = String(str).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

function receivedAt() {
  try {
    return new Date().toLocaleString('en-US', {
      timeZone: 'America/Los_Angeles',
      weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    });
  } catch (err) {
    return new Date().toISOString();
  }
}

function buildInquiryEmail({ name, business, city, phone, email, language, interest, message, received }) {
  const telHref = 'tel:' + String(phone).replace(/[^0-9+]/g, '');
  const cell = 'padding:10px 14px;border-bottom:1px solid #e9e1cd;vertical-align:top;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Helvetica,Arial,sans-serif;';
  const label = cell + 'width:150px;font-size:12px;font-weight:600;letter-spacing:0.4px;text-transform:uppercase;color:#5c6259;';
  const value = cell + 'font-size:15px;line-height:1.5;color:#12181a;';
  const link = 'color:#c1392b;text-decoration:underline;';
  const rows = [
    ['Name', escapeHtml(name)],
    ['Restaurant / Business', escapeHtml(business)],
    ['City', escapeHtml(city)],
    ['Phone', `<a href="${escapeHtml(telHref)}" style="${link}">${escapeHtml(phone)}</a>`],
    ['Email', `<a href="mailto:${escapeHtml(email)}" style="${link}">${escapeHtml(email)}</a>`],
    ['Preferred Language', escapeHtml(language)],
    ['Interested In', interest ? escapeHtml(interest) : '&mdash;'],
    ['Message', message ? escapeHtml(message).replace(/\r\n|\r|\n/g, '<br>') : '&mdash;'],
    ['Received', escapeHtml(received)],
  ].map(([k, v]) => `<tr><td style="${label}">${k}</td><td style="${value}">${v}</td></tr>`).join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>New website inquiry</title></head>
<body style="margin:0;padding:24px 12px;background:#f6f1e7;">
  <table role="presentation" width="100%" style="max-width:640px;margin:0 auto;border-collapse:collapse;background:#ffffff;border:1px solid #dcd2b8;">
    <tr><td style="background:#1f332a;padding:18px 20px;font-family:Georgia,'Times New Roman',serif;color:#f3efe4;font-size:18px;">New website inquiry</td></tr>
    <tr><td style="padding:16px 20px 6px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#33362f;">
      Someone just sent a message through the contact form on the website. It's also saved in the contact form Google Sheet.
    </td></tr>
    <tr><td style="padding:10px 20px 18px;">
      <table role="presentation" width="100%" style="border-collapse:collapse;border:1px solid #dcd2b8;background:#fbf8f1;">
${rows}
      </table>
    </td></tr>
    <tr><td style="padding:0 20px 20px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:12px;line-height:1.5;color:#8a8578;">
      To answer, email or call the customer using the details above &mdash; replying to this email won't reach them.
    </td></tr>
  </table>
</body>
</html>`;

  const text = [
    'New website inquiry',
    '',
    `Name: ${name}`,
    `Restaurant / Business: ${business}`,
    `City: ${city}`,
    `Phone: ${phone}`,
    `Email: ${email}`,
    `Preferred Language: ${language}`,
    `Interested In: ${interest || '-'}`,
    `Message: ${message || '-'}`,
    `Received: ${received}`,
    '',
    "Also saved in the contact form Google Sheet. To answer, email or call the customer using the details above - replying to this email won't reach them.",
  ].join('\n');

  return { html, text };
}

// Best-effort, like the confirmation email: failures are logged, never shown
// to the visitor.
async function sendInquiryNotification(env, fields) {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    console.error('RESEND_API_KEY is not configured — skipping inquiry notification.');
    return;
  }

  const { html, text } = buildInquiryEmail({ ...fields, received: receivedAt() });
  const subject = `New website inquiry: ${oneLine(fields.business, 80)} (${oneLine(fields.city, 40)})` +
    (fields.interest ? ` — ${fields.interest}` : '');

  const resp = await fetch(RESEND_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: EMAIL_FROM,
      to: INQUIRY_NOTIFY_TO,
      subject,
      html,
      text,
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    console.error(`Resend API error on inquiry notification (${resp.status}): ${errText}`);
  }
}

// --- Email format check ------------------------------------------------------
//
// The browser's type="email" check lets through addresses with no domain
// ending (e.g. "name@gmail") and can be bypassed entirely by scripts, so the
// server checks too. Deliberately permissive on the part before the @ (plus
// signs, dots, etc. are all fine) — it only insists on a real-looking domain
// with a dot and an ending like .com, so typos that would make the
// confirmation email bounce get caught while every normal address passes.
const EMAIL_PATTERN =
  /^[^\s@<>()[\]\\,;:"]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{1,59})$/;

function isValidEmail(email) {
  return email.length <= 254 && EMAIL_PATTERN.test(email);
}

// --- Email address checks ----------------------------------------------------
//
// Beyond the format check above, every inquiry's email address is checked so
// the team always gets an address they can actually reply to:
//   1. common misspellings of big email providers (gmial.com, yaho.com …) —
//      the visitor is told the email isn't valid and the message wasn't sent
//      (Brian preferred this to suggesting a corrected address);
//   2. throwaway ("disposable") email services, such as the ones the Nov 2026
//      spam bot used — turned away with a request for a real address;
//   3. whether the part after the @ can receive email at all (a DNS lookup
//      for its mail servers) — made-up domains are turned away.
// All three show the visitor a plain message they can fix. If the DNS lookup
// itself fails or is slow, the inquiry goes through (we never lose a real
// customer to a hiccup). None of this can prove the address belongs to the
// person typing it; the spam screening below handles abuse of that kind.

const DISPOSABLE_DOMAINS = new Set(DISPOSABLE_LIST.split('\n'));

function isDisposableDomain(domain) {
  // Also catches subdomains, e.g. anything.mailinator.com.
  const parts = domain.split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    if (DISPOSABLE_DOMAINS.has(parts.slice(i).join('.'))) return true;
  }
  return false;
}

const DOMAIN_TYPOS = {
  'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gmal.com': 'gmail.com', 'gamil.com': 'gmail.com',
  'gnail.com': 'gmail.com', 'gmaill.com': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.con': 'gmail.com',
  'gmail.cm': 'gmail.com', 'gmail.om': 'gmail.com', 'gmail.comm': 'gmail.com', 'gmailcom': 'gmail.com',
  'yaho.com': 'yahoo.com', 'yahooo.com': 'yahoo.com', 'yhoo.com': 'yahoo.com', 'yahoo.co': 'yahoo.com',
  'yahoo.con': 'yahoo.com', 'yahoo.cm': 'yahoo.com',
  'hotmial.com': 'hotmail.com', 'hotmai.com': 'hotmail.com', 'hotmal.com': 'hotmail.com', 'hotmail.co': 'hotmail.com',
  'hotmail.con': 'hotmail.com', 'homail.com': 'hotmail.com',
  'outlok.com': 'outlook.com', 'outloo.com': 'outlook.com', 'outlook.co': 'outlook.com', 'outlook.con': 'outlook.com',
  'iclod.com': 'icloud.com', 'icoud.com': 'icloud.com', 'iclound.com': 'icloud.com', 'icloud.co': 'icloud.com',
  'icloud.con': 'icloud.com',
  'aol.co': 'aol.com', 'aol.con': 'aol.com',
  'comcast.com': 'comcast.net', 'sbcglobal.com': 'sbcglobal.net', 'att.com': 'att.net',
  'naver.co': 'naver.com', 'nave.com': 'naver.com',
};

const EMAIL_TYPO_MESSAGE =
  'The email you entered is not valid, so your message was not sent. Please check it and try again.';
const EMAIL_DISPOSABLE_MESSAGE =
  'Please use your regular business or personal email. Temporary or throwaway addresses can’t be used, because we need to be able to reply to you.';
const EMAIL_NO_MAIL_MESSAGE =
  'We couldn’t find that email address — the part after the @ doesn’t seem to receive email. Please check it for typos.';

// Asks Cloudflare's public DNS whether `domain` has mail servers.
// Returns 'ok', 'no-mail', or 'unknown' (lookup failed — let it through).
async function mailDomainStatus(domain) {
  const lookup = async (type) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 2500);
    try {
      const resp = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`,
        { headers: { accept: 'application/dns-json' }, signal: ctl.signal }
      );
      if (!resp.ok) return null;
      return await resp.json();
    } catch (err) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const mx = await lookup('MX');
  if (!mx) return 'unknown';
  if (mx.Status === 3) return 'no-mail'; // the domain doesn't exist
  if (mx.Status !== 0) return 'unknown';
  const mxRecords = (mx.Answer || []).filter((a) => a.type === 15);
  if (mxRecords.length) {
    // A "null MX" (0 .) means the domain says it accepts no email.
    return mxRecords.some((a) => !/^\s*0\s+\.\s*$/.test(String(a.data))) ? 'ok' : 'no-mail';
  }
  // No mail servers listed: email falls back to the domain's own address.
  for (const [type, code] of [['A', 1], ['AAAA', 28]]) {
    const r = await lookup(type);
    if (!r) return 'unknown';
    if (r.Status === 0 && (r.Answer || []).some((a) => a.type === code)) return 'ok';
  }
  return 'no-mail';
}

// --- Spam screening ----------------------------------------------------------
//
// In Nov 2026 a bot started sending escort-ad messages with tinyurl links,
// each time typing a different stranger's email address so our confirmation
// email would carry the ad to them. Real customers asking about seafood have
// no reason to paste web links into the form, so:
//   - any web link (http://, www., or a bare address like example.com) gets a
//     visible "please remove the link" message, so a real person can fix it
//     and resend; email addresses inside the message are fine;
//   - obvious adult/gambling/pharma spam words are dropped quietly;
//   - a form filled in faster than a person could type is dropped quietly.
// "Dropped quietly" means the sender sees the normal success message (so a bot
// learns nothing) but nothing is saved to the Sheet and no email goes out.

const LINK_PATTERNS = [
  /https?:\/\//i,
  /\bwww\./i,
  // A bare web address such as tinyurl.com/abc or decentgears.com. The
  // look-behind skips the domain part of an email address (name@gmail.com).
  /(?<![@\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|info|biz|io|co|me|ly|gl|gd|li|link|site|online|shop|store|app|xyz|top|club|live|click|vip|win|bid|work|ru|cn|tk|ml|ga|cf|gq|cc|ws|pw|to|su|us|uk|ca|de|fr|in|jp|kr)(?![\w@-])/i,
];

const SPAM_WORDS =
  /\b(?:escorts?|porn\w*|nudes?|onlyfans|hook-?ups?|xxx|casinos?|viagra|cialis|sex)\b/i;

// The page records how long the visitor had the form open (script.js). Seven
// fields can't honestly be filled in under this.
const MIN_FILL_MS = 3000;

const LINK_MESSAGE =
  "Please remove any web links from your message — our form can't accept them. You can describe what you need in words, or call us at 323-582-8003.";
const RELOAD_MESSAGE =
  'Please refresh this page and send your message again. If it still won’t go through, call us at 323-582-8003.';

function containsLink(text) {
  return LINK_PATTERNS.some((re) => re.test(text));
}

// --- Submission rate limits -------------------------------------------------
//
// Stops a script (or someone hammering the button) from flooding the Sheet.
// Counts are kept in memory on each Cloudflare server, so they're a
// best-effort guard rather than a global counter — but a flood from one
// place keeps landing on the same server, which is exactly what this is for.
// Real customers are nowhere near these numbers.
const TEN_MINUTES = 10 * 60 * 1000;
const ONE_DAY = 24 * 60 * 60 * 1000;
const LIMITS = {
  perIpTenMinutes: 3,   // submissions from one address within 10 minutes
  perIpDay: 10,         // submissions from one address within 24 hours
  serverTenMinutes: 20, // recorded submissions per server within 10 minutes
};
const RATE_LIMITED_MESSAGE =
  "You've sent several messages in a short time. Please wait a few minutes and try again, or call us at 323-582-8003.";

const hitsByIp = new Map(); // ip -> timestamps (ms) within the last day
let recordedHits = [];      // timestamps of submissions forwarded to the Sheet

function countSince(list, since) {
  let n = 0;
  for (const t of list) if (t > since) n++;
  return n;
}

// Returns true (and counts the attempt) if this address is still under its
// limits; false if it should be turned away.
function allowIp(ip, now) {
  const recent = (hitsByIp.get(ip) || []).filter((t) => t > now - ONE_DAY);
  if (recent.length >= LIMITS.perIpDay || countSince(recent, now - TEN_MINUTES) >= LIMITS.perIpTenMinutes) {
    hitsByIp.set(ip, recent);
    return false;
  }
  recent.push(now);
  hitsByIp.set(ip, recent);
  // Keep memory bounded: occasionally drop addresses with no recent activity.
  if (hitsByIp.size > 2000) {
    for (const [key, times] of hitsByIp) {
      if (!times.length || times[times.length - 1] <= now - ONE_DAY) hitsByIp.delete(key);
    }
  }
  return true;
}

function allowRecorded(now) {
  recordedHits = recordedHits.filter((t) => t > now - TEN_MINUTES);
  if (recordedHits.length >= LIMITS.serverTenMinutes) return false;
  recordedHits.push(now);
  return true;
}

export async function onRequestPost(context) {
  let form;
  try {
    form = await context.request.formData();
  } catch (err) {
    return json({ ok: false, error: 'Could not read the submitted form.' }, 400);
  }

  const name = (form.get('name') || '').toString().trim();
  const business = (form.get('business') || '').toString().trim();
  const city = (form.get('city') || '').toString().trim();
  const phone = (form.get('phone') || '').toString().trim();
  const email = (form.get('email') || '').toString().trim();
  const language = (form.get('language') || '').toString().trim();
  const message = (form.get('message') || '').toString().trim();
  // Optional on the server (older copies of the page don't send it); any
  // unexpected value is kept, but flattened to one short line.
  const interestRaw = (form.get('interest') || '').toString().trim();
  const interest = INTEREST_OPTIONS.includes(interestRaw) ? interestRaw : oneLine(interestRaw, 60);

  if (!name || !business || !city || !phone || !email || !language) {
    return json({ ok: false, error: 'Please fill in name, business, city, phone, email, and preferred language.' }, 400);
  }

  if (!isValidEmail(email)) {
    return json({ ok: false, error: 'Please check your email address — it should look like name@example.com — so we can send your confirmation.' }, 400);
  }

  // Email address checks that need no lookup (see "Email address checks").
  const emailDomain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  if (DOMAIN_TYPOS[emailDomain]) {
    return json({ ok: false, error: EMAIL_TYPO_MESSAGE }, 400);
  }
  if (isDisposableDomain(emailDomain)) {
    console.log('Turned away contact form submission from a throwaway email service.');
    return json({ ok: false, error: EMAIL_DISPOSABLE_MESSAGE }, 400);
  }

  // Rate limits. Every complete submission counts against the sender's
  // address (including ones caught by the honeypot below, so a bot gets
  // cut off either way); invalid ones above don't, so a visitor fixing a
  // typo is never penalized.
  const now = Date.now();
  const ip = context.request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!allowIp(ip, now)) {
    return json({ ok: false, error: RATE_LIMITED_MESSAGE }, 429);
  }

  // Honeypot: a hidden field real visitors never fill in.
  const honeypot = (form.get('company_website') || '').toString().trim();
  if (honeypot) {
    // Pretend success so bots don't learn anything, but never forward it.
    return json({ ok: true }, 200);
  }

  // Spam screening (see LINK_PATTERNS / SPAM_WORDS above).
  const typed = [name, business, city, phone, message, interestRaw].join('\n');
  if (SPAM_WORDS.test(typed)) {
    console.log('Dropped contact form spam (spam words).');
    return json({ ok: true }, 200);
  }
  if (containsLink(typed)) {
    console.log('Turned away contact form submission containing a link.');
    return json({ ok: false, error: LINK_MESSAGE }, 400);
  }
  const elapsedRaw = form.get('form_elapsed');
  if (elapsedRaw === null) {
    // Sent without our page's script: a bot posting directly, or a page
    // that was open from before this check existed.
    console.log('Turned away contact form submission without form_elapsed.');
    return json({ ok: false, error: RELOAD_MESSAGE }, 400);
  }
  const elapsed = Number(elapsedRaw);
  if (!Number.isFinite(elapsed) || elapsed < MIN_FILL_MS) {
    console.log(`Dropped contact form spam (filled in ${elapsedRaw} ms).`);
    return json({ ok: true }, 200);
  }

  // Can the email address's domain receive email at all? (Done after the
  // spam screening so bots never cost us a lookup.)
  if ((await mailDomainStatus(emailDomain)) === 'no-mail') {
    console.log('Turned away contact form submission: email domain receives no mail.');
    return json({ ok: false, error: EMAIL_NO_MAIL_MESSAGE }, 400);
  }

  // Server-wide ceiling on what actually gets written to the Sheet, as a
  // backstop against a flood spread across many addresses.
  if (!allowRecorded(now)) {
    return json({ ok: false, error: RATE_LIMITED_MESSAGE }, 429);
  }

  let viewHtml;
  try {
    const viewResp = await fetch(FORM_VIEW_URL, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AAASeafoodContactRelay/1.0)' },
    });
    viewHtml = await viewResp.text();
  } catch (err) {
    return json(
      { ok: false, error: 'Could not reach the form backend right now. Please try again shortly or call us directly.' },
      502
    );
  }

  const fbzx = extractHidden(viewHtml, 'fbzx');
  const pageHistory = extractHidden(viewHtml, 'pageHistory') || '0';
  const fvv = extractHidden(viewHtml, 'fvv') || '1';
  const partialResponse = extractHidden(viewHtml, 'partialResponse') || '';

  if (!fbzx) {
    return json(
      { ok: false, error: 'The form backend did not respond as expected. Please try again shortly or call us directly.' },
      502
    );
  }

  const params = new URLSearchParams();
  params.set(FIELD_MAP.name, name);
  params.set(FIELD_MAP.business, business);
  params.set(FIELD_MAP.city, city);
  params.set(FIELD_MAP.phone, phone);
  params.set(FIELD_MAP.email, email);
  params.set(FIELD_MAP.language, language);
  params.set(FIELD_MAP.message, message);
  if (interest) params.set(FIELD_MAP.interest, interest);
  for (const sentinel of SENTINEL_FIELDS) params.set(sentinel, '');
  params.set('fvv', fvv);
  if (partialResponse) params.set('partialResponse', partialResponse);
  params.set('pageHistory', pageHistory);
  params.set('fbzx', fbzx);
  params.set('submissionTimestamp', '-1');

  let submitResp;
  let submitHtml;
  try {
    submitResp = await fetch(FORM_SUBMIT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'Mozilla/5.0 (compatible; AAASeafoodContactRelay/1.0)',
      },
      body: params.toString(),
    });
    submitHtml = await submitResp.text();
  } catch (err) {
    return json(
      { ok: false, error: 'Could not deliver your message right now. Please try again shortly or call us directly.' },
      502
    );
  }

  // Google's confirmation page doesn't reliably include the literal
  // "Your response has been recorded" text — Forms' own rendering has
  // changed over time, and testing against the real production form
  // showed responses being recorded correctly even without that exact
  // phrase in the returned HTML. A genuinely rejected submission, though,
  // reliably re-shows the form with a "This is a required question"
  // validation error. So: trust a successful HTTP response unless that
  // specific rejection marker is present — this mirrors how a real
  // browser behaves too, since it never parses Google's confirmation
  // copy, it just follows the submission through.
  const lowerHtml = submitHtml.toLowerCase();
  const hasRequiredFieldError = lowerHtml.includes('this is a required question');
  const recorded = submitResp.ok && !hasRequiredFieldError;

  if (!recorded) {
    return json(
      { ok: false, error: 'The form backend did not confirm your message was received. Please try again or call us directly.' },
      502
    );
  }

  // Send the visitor's confirmation email in the background so it can
  // never delay or fail the response below — their message is already
  // safely recorded in the Sheet at this point regardless of what happens
  // to the email.
  context.waitUntil(
    sendConfirmationEmail(context.env, { business, city, phone, email, language, interest, message }).catch((err) => {
      console.error('Failed to send confirmation email:', err);
    })
  );

  // Copy of the inquiry for the sales team, also in the background.
  context.waitUntil(
    sendInquiryNotification(context.env, { name, business, city, phone, email, language, interest, message }).catch((err) => {
      console.error('Failed to send inquiry notification:', err);
    })
  );

  return json({ ok: true }, 200);
}

export async function onRequestGet() {
  return json({ ok: false, error: 'This endpoint only accepts form submissions.' }, 405);
}
