import nodemailer from "nodemailer";

const NAMES = { tabletop: "NáMor Tabletop", wall: "NáMor Wall" };
const NOTE = "This free pre-order records your preference. We will confirm final pricing and availability before any purchase. Stock and shipping dates are not guaranteed.";

const setting = (name) => {
  const value = process.env[name]?.trim() ?? "";
  return value.startsWith("replace-with") ? "" : value;
};

// False while .env still holds the placeholders. Pre-orders are saved either way.
export function mailReady() {
  return Boolean(setting("HOSTINGER_EMAIL") && setting("HOSTINGER_EMAIL_PASSWORD"));
}

export function buildMessage({ ref, email, model, finish }) {
  const from = setting("HOSTINGER_EMAIL");
  const details = [NAMES[model], finish, "Pricing coming soon", "Free reservation"];
  return {
    from: { name: setting("PREORDER_FROM_NAME") || "NOYELA", address: from },
    to: email,
    subject: `Your NáMor pre-order · ${ref}`,
    // The same id on a retry lets mail apps recognize a repeat.
    messageId: `<${ref.toLowerCase()}@${from.split("@")[1] || "noyela.com"}>`,
    text: ["NOYELA", "", "Your pre-order is saved.", "", `Confirmation code: ${ref}`, "", ...details, "", NOTE, "", "If you did not request this, no action is needed."].join("\n"),
    html: `<!doctype html><html lang="en"><body style="margin:0;background:#f1efeb;padding:24px 12px">
<div style="max-width:520px;margin:auto;padding:36px;background:#fcfbf8;border-radius:18px;font:16px/1.6 -apple-system,'Helvetica Neue',Arial,sans-serif;color:#1c1920">
<b style="letter-spacing:6px;font-weight:500">NOYELA</b>
<h1 style="font-size:30px;line-height:1.15;letter-spacing:-.03em;font-weight:600;margin:28px 0 20px">Your pre-order is saved.</h1>
<div style="color:#655f66">Confirmation code</div>
<div style="color:#4e37b2;font-size:20px;font-weight:600;letter-spacing:.04em;margin:2px 0 22px">${ref}</div>
<div style="border-top:1px solid #dedbd8;padding-top:18px">${details.join("<br>")}</div>
<p style="color:#49464b">${NOTE}</p>
<p style="color:#655f66;font-size:13px;margin-bottom:0">If you did not request this, no action is needed.</p>
</div></body></html>`,
  };
}

let transport;
function getTransport() {
  if (!transport) {
    const port = Number(setting("HOSTINGER_SMTP_PORT")) || 465;
    transport = nodemailer.createTransport({
      host: setting("HOSTINGER_SMTP_HOST") || "smtp.hostinger.com",
      port,
      secure: port === 465,
      requireTLS: port !== 465,
      auth: { user: setting("HOSTINGER_EMAIL"), pass: setting("HOSTINGER_EMAIL_PASSWORD") },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
  }
  return transport;
}

// Resolves with the message id only when Hostinger has accepted the message.
export async function sendConfirmation(order) {
  const result = await getTransport().sendMail(buildMessage(order));
  if (!result.accepted?.length) throw new Error("The mail server did not accept the recipient.");
  return result.messageId;
}
