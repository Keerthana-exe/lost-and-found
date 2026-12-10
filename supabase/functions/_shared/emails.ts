// Responsive, earthy-toned HTML & plain-text email templates for LOST & FOUND.
// Palette: warm ivory (#F5F1E8 / #FCF9F2), charcoal (#292923), muted olive (#455744 / #858B62), terracotta (#BB775B).

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export interface MetaRow {
  label: string;
  value: string;
}

const escHtml = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]!));

const safeUrl = (url?: string | null): string => {
  if (!url || typeof url !== "string") return "";
  const trimmed = url.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : "";
};

export function formatEmailDate(isoOrDate?: string | null): string {
  const d = isoOrDate ? new Date(isoOrDate) : new Date();
  if (Number.isNaN(d.getTime())) return String(isoOrDate ?? "");
  return d.toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

interface LayoutOptions {
  subject: string;
  eyebrow: string;
  heading: string;
  paragraphs: string[];
  meta?: MetaRow[];
  buttonLabel?: string;
  buttonUrl?: string;
  highlightLabel?: string;
  highlightValue?: string;
  note?: string;
  footer: string;
}

function renderLayout(opts: LayoutOptions): RenderedEmail {
  const ctaUrl = safeUrl(opts.buttonUrl);
  const metaRows = (opts.meta ?? []).filter((r) => r.value && r.value.trim().length > 0);

  const metaHtml = metaRows.length
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#F0EAE0;border:1px solid #E2DAC8;border-radius:12px;margin:20px 0 24px 0;">
        <tr>
          <td style="padding:14px 18px;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
              ${metaRows.map((r, i) => `
              <tr>
                <td style="padding:${i === 0 ? "0" : "8px"} 12px ${i === metaRows.length - 1 ? "0" : "8px"} 0;font-size:13px;color:#77766B;vertical-align:top;width:42%;${i < metaRows.length - 1 ? "border-bottom:1px solid #E2DAC8;" : ""}">${escHtml(r.label)}</td>
                <td align="right" style="padding:${i === 0 ? "0" : "8px"} 0 ${i === metaRows.length - 1 ? "0" : "8px"} 0;font-size:13.5px;font-weight:600;color:#292923;vertical-align:top;${i < metaRows.length - 1 ? "border-bottom:1px solid #E2DAC8;" : ""}">${escHtml(r.value)}</td>
              </tr>`).join("")}
            </table>
          </td>
        </tr>
      </table>`
    : "";

  const highlightHtml = opts.highlightValue
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#F0EAE0;border:1px solid #E2DAC8;border-radius:12px;margin:18px 0;">
        <tr>
          <td style="padding:14px 18px;">
            ${opts.highlightLabel ? `<div style="font-size:11.5px;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;color:#77766B;margin-bottom:6px;">${escHtml(opts.highlightLabel)}</div>` : ""}
            <div style="font-size:24px;font-weight:700;letter-spacing:0.26em;color:#292923;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;">${escHtml(opts.highlightValue)}</div>
          </td>
        </tr>
      </table>`
    : "";

  const buttonHtml = ctaUrl && opts.buttonLabel
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 8px 0;">
        <tr>
          <td align="center" style="border-radius:12px;background-color:#455744;">
            <a href="${escHtml(ctaUrl)}" class="lf-btn" style="display:inline-block;padding:13px 24px;font-size:13.5px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#FCF9F2;text-decoration:none;border-radius:12px;background-color:#455744;">
              ${escHtml(opts.buttonLabel)}
            </a>
          </td>
        </tr>
      </table>`
    : "";

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${escHtml(opts.subject)}</title>
<style>
  @media only screen and (max-width: 600px) {
    .lf-wrap { padding: 20px 12px !important; }
    .lf-card { padding: 26px 20px !important; border-radius: 16px !important; }
    .lf-btn { display: block !important; width: 100% !important; box-sizing: border-box !important; text-align: center !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background-color:#F5F1E8;color:#292923;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Inter,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#F5F1E8;">
    <tr>
      <td align="center" class="lf-wrap" style="padding:36px 16px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:540px;">
          <tr>
            <td style="padding:0 4px 16px 4px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                <tr>
                  <td style="font-size:13px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#292923;">
                    <span style="display:inline-block;width:9px;height:9px;border-radius:50%;background-color:#BB775B;margin-right:8px;vertical-align:middle;"></span>LOST <span style="color:#BB775B;">&amp;</span> FOUND
                  </td>
                  <td align="right" style="font-size:12px;color:#77766B;">
                    ${escHtml(opts.eyebrow)}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="lf-card" style="background-color:#FCF9F2;border:1px solid #E5DEC9;border-radius:20px;padding:34px 32px;box-shadow:0 8px 24px rgba(41,41,35,0.06);">
              <div style="width:36px;height:3px;border-radius:3px;background-color:#858B62;margin-bottom:18px;"></div>
              <h1 style="margin:0 0 14px 0;font-family:Georgia,'Times New Roman',serif;font-size:24px;font-weight:500;line-height:1.24;letter-spacing:-0.02em;color:#292923;">
                ${escHtml(opts.heading)}
              </h1>
              ${opts.paragraphs.map((p, idx) => `<p style="margin:0 0 ${idx === opts.paragraphs.length - 1 ? "4px" : "10px"} 0;font-size:15.5px;line-height:1.6;color:#47463D;">${escHtml(p)}</p>`).join("")}
              ${metaHtml}
              ${highlightHtml}
              ${buttonHtml}
              ${opts.note ? `<p style="margin:18px 0 0 0;font-size:12.5px;line-height:1.55;color:#77766B;">${escHtml(opts.note)}</p>` : ""}
            </td>
          </tr>
          <tr>
            <td style="padding:18px 8px 0 8px;text-align:center;">
              <p style="margin:0 0 6px 0;font-size:13px;color:#5F5E54;font-weight:500;">
                ${escHtml(opts.footer)}
              </p>
              <p style="margin:0;font-size:12px;color:#8D8B7E;">
                LOST &amp; FOUND · Private item recovery
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const textLines: string[] = [
    "LOST & FOUND",
    "============",
    "",
    opts.heading,
    "",
    ...opts.paragraphs,
  ];
  if (metaRows.length) {
    textLines.push("", ...metaRows.map((r) => `${r.label}: ${r.value}`));
  }
  if (opts.highlightValue) {
    textLines.push("", `${opts.highlightLabel ?? "Code"}: ${opts.highlightValue}`);
  }
  if (ctaUrl && opts.buttonLabel) {
    textLines.push("", `${opts.buttonLabel}: ${ctaUrl}`);
  }
  if (opts.note) {
    textLines.push("", opts.note);
  }
  textLines.push("", "---", opts.footer);

  return {
    subject: opts.subject,
    html,
    text: textLines.join("\n"),
  };
}

// A. Registration / Email Verification
export function emailVerificationTemplate(params: {
  confirmationUrl: string;
  otpCode?: string;
  expiryMinutes?: number;
}): RenderedEmail {
  const mins = params.expiryMinutes ?? 60;
  return renderLayout({
    subject: "Confirm your email — LOST & FOUND",
    eyebrow: "Email verification",
    heading: "Welcome aboard.",
    paragraphs: [
      "Just one small step before you get started.",
      "Confirm your email address to access LOST & FOUND.",
    ],
    buttonLabel: "CONFIRM EMAIL",
    buttonUrl: params.confirmationUrl,
    highlightLabel: params.otpCode ? "Or enter this 6-digit code" : undefined,
    highlightValue: params.otpCode,
    note: `This link${params.otpCode ? " and verification code" : ""} expires in ${mins} minutes. If you didn't request this email, you can safely ignore it.`,
    footer: "Helping lost belongings find their way home.",
  });
}

// B. Lost Report Confirmation
export function lostReportConfirmationTemplate(params: {
  reportCode: string;
  categoryLabel: string;
  submittedAt: string;
  statusLabel: string;
  reportUrl: string;
}): RenderedEmail {
  return renderLayout({
    subject: "Your lost-item report is registered",
    eyebrow: "Lost report",
    heading: "Your report is in.",
    paragraphs: [
      "We've saved your details and started looking for possible matches.",
    ],
    meta: [
      { label: "Report ID", value: params.reportCode },
      { label: "Item category", value: params.categoryLabel },
      { label: "Submission date", value: formatEmailDate(params.submittedAt) },
      { label: "Current status", value: params.statusLabel },
    ],
    buttonLabel: "VIEW MY REPORT",
    buttonUrl: params.reportUrl,
    note: "Your photos, documents and exact location stay private.",
    footer: "We'll let you know when something looks promising.",
  });
}

// C. Found Report Confirmation
export function foundReportConfirmationTemplate(params: {
  reportCode: string;
  categoryLabel: string;
  submittedAt: string;
  statusLabel: string;
  reportUrl: string;
}): RenderedEmail {
  return renderLayout({
    subject: "Thanks for reporting a found item",
    eyebrow: "Found report",
    heading: "Someone might be looking for exactly what you've found.",
    paragraphs: [
      "Your report has been saved, and we're checking for potential matches.",
    ],
    meta: [
      { label: "Report ID", value: params.reportCode },
      { label: "Item category", value: params.categoryLabel },
      { label: "Submission date", value: formatEmailDate(params.submittedAt) },
      { label: "Current status", value: params.statusLabel },
    ],
    buttonLabel: "VIEW MY REPORT",
    buttonUrl: params.reportUrl,
    note: "Photos and private check details are never shown to claimants.",
    footer: "One small discovery can make someone's day.",
  });
}

// D. Potential Match Found — Lost Item Owner
export function potentialMatchLostOwnerTemplate(params: {
  reportCode: string;
  categoryLabel: string;
  confidenceLabel: string;
  matchUrl: string;
}): RenderedEmail {
  return renderLayout({
    subject: "Something might match your lost item",
    eyebrow: "Potential match",
    heading: "Good news.",
    paragraphs: [
      "We've found a report that looks similar to yours.",
      "Take a look and complete the ownership verification process.",
    ],
    meta: [
      { label: "Report ID", value: params.reportCode },
      { label: "Item category", value: params.categoryLabel },
      { label: "Match strength", value: params.confidenceLabel },
    ],
    buttonLabel: "REVIEW POTENTIAL MATCH",
    buttonUrl: params.matchUrl,
    note: "For privacy, identifying details and photos stay hidden until ownership is verified.",
    footer: "Helping lost belongings find their way home.",
  });
}

// E. Potential Match Found — Finder
export function potentialMatchFinderTemplate(params: {
  reportCode: string;
  categoryLabel: string;
  confidenceLabel: string;
  matchUrl: string;
}): RenderedEmail {
  return renderLayout({
    subject: "Someone may be looking for an item like this",
    eyebrow: "Potential match",
    heading: "Your found-item report may have a match.",
    paragraphs: [
      "Someone has reported losing something with similar characteristics.",
      "Please review the potential claim.",
    ],
    meta: [
      { label: "Report ID", value: params.reportCode },
      { label: "Item category", value: params.categoryLabel },
      { label: "Match strength", value: params.confidenceLabel },
    ],
    buttonLabel: "REVIEW MATCH",
    buttonUrl: params.matchUrl,
    note: "The claimant's personal information stays private.",
    footer: "One small discovery can make someone's day.",
  });
}

// F. Ownership Verification (sent to claimant when verification questions are issued)
export function ownershipVerificationTemplate(params: {
  reportCode: string;
  categoryLabel: string;
  matchUrl: string;
}): RenderedEmail {
  return renderLayout({
    subject: "One more step to verify ownership",
    eyebrow: "Verification",
    heading: "One more step to verify ownership.",
    paragraphs: [
      "We need a little more information before this item can be returned.",
      "Please answer the verification questions associated with your potential match.",
    ],
    meta: [
      { label: "Report ID", value: params.reportCode },
      { label: "Item category", value: params.categoryLabel },
    ],
    buttonLabel: "COMPLETE VERIFICATION",
    buttonUrl: params.matchUrl,
    note: "Your answers are used solely to help the finder confirm ownership.",
    footer: "Helping lost belongings find their way home.",
  });
}

// F2. Verification Answers Submitted (notifies finder to review answers)
export function verificationReviewRequestedTemplate(params: {
  reportCode: string;
  categoryLabel: string;
  matchUrl: string;
}): RenderedEmail {
  return renderLayout({
    subject: "A claimant answered your verification questions",
    eyebrow: "Claim review",
    heading: "Please review the verification answers.",
    paragraphs: [
      "Someone believes the item you found is theirs and has submitted answers to your verification questions.",
      "Sign in to compare their answers against your private notes.",
    ],
    meta: [
      { label: "Report ID", value: params.reportCode },
      { label: "Item category", value: params.categoryLabel },
    ],
    buttonLabel: "REVIEW MATCH",
    buttonUrl: params.matchUrl,
    note: "Claimant contact details are never shared without verification.",
    footer: "One small discovery can make someone's day.",
  });
}

// F3. Verification Decision (notifies claimant whether finder approved or declined)
export function verificationDecisionTemplate(params: {
  reportCode: string;
  categoryLabel: string;
  approved: boolean;
  matchUrl: string;
}): RenderedEmail {
  return renderLayout({
    subject: params.approved ? "Ownership verified — next steps for handover" : "Update on your ownership verification",
    eyebrow: "Verification update",
    heading: params.approved ? "Ownership verified." : "Ownership could not be confirmed.",
    paragraphs: params.approved
      ? [
        "The finder confirmed your verification answers.",
        "Open your match page to view handover details and confirm recovery once your item is back.",
      ]
      : [
        "The finder wasn't able to confirm ownership from the answers provided.",
        "Sign in to review any notes on your match page.",
      ],
    meta: [
      { label: "Report ID", value: params.reportCode },
      { label: "Item category", value: params.categoryLabel },
    ],
    buttonLabel: params.approved ? "VIEW RECOVERY DETAILS" : "REVIEW POTENTIAL MATCH",
    buttonUrl: params.matchUrl,
    footer: "Helping lost belongings find their way home.",
  });
}

// G. Item Recovered
export function itemRecoveredTemplate(params: {
  reportCode: string;
  categoryLabel: string;
  recoveredAt: string;
  matchUrl: string;
}): RenderedEmail {
  return renderLayout({
    subject: "Good news — item recovery confirmed!",
    eyebrow: "Item recovered",
    heading: "Your item has been marked as recovered.",
    paragraphs: [
      "Thank you for helping make another successful reunion happen.",
    ],
    meta: [
      { label: "Report ID", value: params.reportCode },
      { label: "Item category", value: params.categoryLabel },
      { label: "Recovered on", value: formatEmailDate(params.recoveredAt) },
    ],
    buttonLabel: "VIEW RECOVERY DETAILS",
    buttonUrl: params.matchUrl,
    footer: "Helping lost belongings find their way home.",
  });
}
