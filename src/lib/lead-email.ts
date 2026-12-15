import "server-only";

/**
 * Delivers form submissions by email through Resend. Nothing is stored on the site.
 * Server-side env vars:
 *   RESEND_API_KEY    -> Resend API key
 *   LEAD_NOTIFY_FROM  -> sender on a Resend-verified domain, e.g. "CEYNX Website <noreply@ceynx.com>"
 *   LEAD_NOTIFY_TO    -> recipients, comma-separated; defaults to the site contact email
 */
import { site } from "@/lib/site";

type Field = [label: string, value: string | undefined];

function recipients() {
  return (process.env.LEAD_NOTIFY_TO || site.contact.email)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function emailConfigured() {
  return Boolean(process.env.RESEND_API_KEY && process.env.LEAD_NOTIFY_FROM && recipients().length > 0);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function renderHtml(heading: string, fields: [string, string][]) {
  const rows = fields
    .map(
      ([k, v]) =>
        `<tr><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#6b7280;vertical-align:top;white-space:nowrap">${esc(k)}</td>` +
        `<td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#111827">${esc(v).replace(/\n/g, "<br>")}</td></tr>`,
    )
    .join("");
  return (
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;max-width:640px">` +
    `<h2 style="font-size:18px;color:#111827;margin:0 0 16px">${esc(heading)}</h2>` +
    `<table style="border-collapse:collapse;width:100%">${rows}</table>` +
    `<p style="color:#9ca3af;font-size:12px;margin-top:16px">Sent by the contact form on ${esc(site.url)} at ${new Date().toISOString()}</p>` +
    `</div>`
  );
}

/**
 * Emails one submission to LEAD_NOTIFY_TO. Throws if the email can't be sent, so the caller can tell
 * the visitor instead of losing the enquiry. In development without Resend configured, it logs instead.
 */
export async function sendLeadEmail(subject: string, fields: Field[], replyTo?: string) {
  const filled = fields.filter((f): f is [string, string] => Boolean(f[1]));
  const cleanSubject = subject.replace(/[\r\n]+/g, " ").slice(0, 200);

  if (!emailConfigured()) {
    if (process.env.NODE_ENV !== "production") {
      console.info(`[dev] Email not configured. Would send "${cleanSubject}":`, Object.fromEntries(filled));
      return;
    }
    throw new Error("Lead email is not configured: set RESEND_API_KEY and LEAD_NOTIFY_FROM");
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.LEAD_NOTIFY_FROM,
      to: recipients(),
      subject: cleanSubject,
      html: renderHtml(cleanSubject, filled),
      text: filled.map(([k, v]) => `${k}:\n${v}`).join("\n\n"),
      ...(replyTo ? { reply_to: replyTo } : {}),
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Resend send failed: ${res.status} ${await res.text()}`);
}

/** Best-effort, per-instance rate limit. Use a shared store (e.g. Redis) for strict limits. */
const hits = new Map<string, number[]>();
export function rateLimited(key: string, limit = 5, windowMs = 10 * 60 * 1000) {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > limit;
}
