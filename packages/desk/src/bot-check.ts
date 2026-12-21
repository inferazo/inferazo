/**
 * CAPTCHAs and "are you human" checks. A bot's computer never solves or works around them: the agent loop stops,
 * asks its person to take over and do it, and goes on after Give back. Detected from the page (deskctl's screenshot
 * text and its login.captcha flag, which also looks for reCAPTCHA, hCaptcha and Turnstile frames).
 */
// Phrases of a challenge (not a mention: "protected by reCAPTCHA" under a contact form is no challenge).
const PHRASES = [
  /i'?m not a robot/i,
  /are you (a )?(human|robot)\?/i,
  /verify (that )?you(?:'| a)re (a )?human/i,
  /verifying you are human/i,
  /confirm (that )?you(?:'| a)re (a )?human/i,
  /prove you(?:'| a)re (a )?human/i,
  /checking (if the site connection is secure|your browser before accessing)/i,
  /unusual traffic from your (computer|network)/i,
  /press (and|&) hold( the button)?( to confirm)?/i,
  /(complete|solve) the (captcha|security check|puzzle)/i,
  /(type|enter) the (characters|letters|text) (you see|in the image)/i,
  /select all (images|squares) with/i,
  /we believe you are using automation tools/i,
];

/** Does this page show a CAPTCHA or a bot check? The matching phrase, or null. */
export function botCheckOf(text: string, challenge = false): string | null {
  // deskctl's login.challenge: a challenge widget's frame is on the page (reCAPTCHA checkbox, hCaptcha, Turnstile,
  // DataDome, PerimeterX, Arkose)
  if (challenge) return "a CAPTCHA";
  const t = text.slice(0, 8000);
  for (const p of PHRASES) {
    const m = p.exec(t);
    if (m) return `a bot check ("${m[0]}")`;
  }
  return null;
}
