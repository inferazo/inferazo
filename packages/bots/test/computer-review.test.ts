import { describe, expect, it, vi } from "vitest";
import {
  type ApprovalRule,
  buildReviewMessages,
  cleanConditions,
  type ReviewInput,
  ruleSentence,
} from "../src/approval-rules";
import {
  actionWords,
  computerScope,
  describeStep,
  type HeldStep,
  hardFloor,
  judgeComputerStep,
  matchComputerRules,
  ruleSites,
  stem,
} from "../src/computer-review";

const step = (o: Partial<HeldStep>): HeldStep => ({
  tool: "click",
  site: null,
  url: null,
  title: null,
  target: null,
  field: null,
  held: null,
  text: null,
  why: null,
  ...o,
});

const xReply = step({
  site: "x.com",
  url: "https://x.com/someone/status/1",
  title: "Someone on X",
  target: 'button "Reply"',
  held: 'presses "Reply"',
  why: "Reply to the thread as asked",
});
const xPost = step({ site: "x.com", url: "https://x.com/home", target: 'button "Post"', held: 'presses "Post"' });
const tawk = step({
  site: "dashboard.tawk.to",
  url: "https://dashboard.tawk.to/#/chat",
  target: 'button "Send"',
  held: 'presses "Send"',
});
const gmailSend = step({
  site: "mail.google.com",
  url: "https://mail.google.com/mail/u/0/#inbox?compose=new",
  target: 'button "Send"',
  held: 'presses "Send"',
});

let n = 0;
const rule = (kind: "ask" | "never", o: Partial<ApprovalRule>): ApprovalRule => ({
  id: `r${++n}`,
  botId: null,
  kind,
  text: null,
  tool: null,
  conditions: {},
  status: "active",
  ...o,
});

describe("describing a held step", () => {
  it("says what the step does, from the page", () => {
    expect(describeStep(xReply)).toBe('Press "Reply" on x.com');
    expect(describeStep(step({ tool: "sign_in", site: "crm.example.com" }))).toBe(
      "Sign in to crm.example.com with the saved login",
    );
    expect(
      describeStep(step({ tool: "type", site: "a.com", text: "hello", field: { label: "Message" }, held: "x" })),
    ).toBe('Type "hello" into Message on a.com');
    expect(describeStep(step({ tool: "type", site: "a.com", text: "{{vault:Office address.city}}" }))).toBe(
      'Type the vault item "Office address.city" on a.com',
    );
    expect(describeStep(step({ tool: "type", site: "a.com", text: "hunter22", field: { type: "password" } }))).toBe(
      "Type a hidden value on a.com",
    );
  });
});

describe("the hard floor", () => {
  it("always asks for payments and purchases", () => {
    expect(hardFloor(step({ site: "shop.com", target: 'button "Place order"' }))).toMatch(/payment|purchase/);
    expect(hardFloor(step({ site: "shop.com", held: 'presses "Buy now"' }))).toMatch(/payment/);
    expect(
      hardFloor(step({ site: "shop.com", url: "https://shop.com/checkout/step2", target: 'button "Next"' })),
    ).toMatch(/payment/);
    expect(hardFloor(step({ site: "x.com", target: 'button "Subscribe"' }))).toMatch(/payment/);
  });
  it("always asks before card or bank numbers are typed, or a saved card is used", () => {
    expect(hardFloor(step({ tool: "type", text: "4242 4242 4242 4242" }))).toMatch(/card number/);
    expect(hardFloor(step({ tool: "type", text: "GB82 WEST 1234 5698 7654 32" }))).toMatch(/bank number/);
    expect(hardFloor(step({ tool: "type", text: "12", field: { autocomplete: "cc-exp-month" } }))).toMatch(/card/);
    expect(hardFloor(step({ tool: "type", text: "123", field: { name: "cvv" } }))).toMatch(/card/);
    expect(
      hardFloor(
        step({
          tool: "type",
          text: "{{vault:Company card.number}}",
          vault: [{ name: "Company card", kind: "payment" }],
        }),
      ),
    ).toMatch(/payment card/);
  });
  it("always asks for passwords, security settings and closing accounts", () => {
    expect(hardFloor(step({ tool: "type", text: "x", field: { type: "password" } }))).toMatch(/password field/);
    expect(hardFloor(step({ target: 'button "Change password"' }))).toMatch(/security/);
    expect(hardFloor(step({ url: "https://github.com/settings/security", target: 'button "Save"' }))).toMatch(
      /security/,
    );
    expect(hardFloor(step({ target: 'button "Turn on two-factor authentication"' }))).toMatch(/security/);
    expect(hardFloor(step({ target: 'button "Delete my account"' }))).toMatch(/account/);
    expect(hardFloor(step({ held: 'presses "Close account"' }))).toMatch(/account/);
  });
  it("lets ordinary steps through to the mode and rules", () => {
    expect(hardFloor(xReply)).toBeNull();
    expect(hardFloor(tawk)).toBeNull();
    expect(
      hardFloor(step({ tool: "type", text: "Thanks, we'll call you tomorrow", site: "dashboard.tawk.to" })),
    ).toBeNull();
    expect(hardFloor(step({ target: 'button "Delete draft"' }))).toBeNull();
  });
});

describe("rules that describe a computer action", () => {
  it("finds sites and action words in plain words", () => {
    expect(ruleSites("Post replies on X")).toEqual(["x.com", "twitter.com"]);
    expect(ruleSites("Send messages in tawk.to on dashboard.tawk.to")).toEqual(
      expect.arrayContaining(["tawk.to", "dashboard.tawk.to"]),
    );
    expect(ruleSites("Send emails to bob@acme.com in Gmail")).toEqual(["mail.google.com"]);
    expect(ruleSites("Ask before emailing anyone outside our company")).toBeNull();
    expect(actionWords("Post replies on X")).toEqual(["post", "reply"]);
    expect(actionWords("Send emails to bob@acme.com in Gmail")).toEqual(["send", "email", "bob@acme.com"]);
    expect(stem("messages")).toBe("messag");
    expect(stem("message")).toBe("messag");
  });

  it("a structured computer rule: site and action words", () => {
    const c = cleanConditions({ site: "https://x.com/home", action: "  reply " });
    expect(c).toEqual({ site: "x.com", action: "reply" });
    const r = rule("never", { tool: "computer", conditions: c });
    expect(ruleSentence(r)).toBe("Reply on x.com (on the bot's computer)");
    expect(computerScope(r)).toEqual({ sites: ["x.com"], words: ["reply"], text: null });
    expect(matchComputerRules([r], xReply).never?.id).toBe(r.id);
    expect(matchComputerRules([r], xPost).never).toBeNull();
    expect(matchComputerRules([r], { ...xReply, site: "mobile.x.com" }).never?.id).toBe(r.id);
    expect(matchComputerRules([r], { ...xReply, site: "notx.com" }).never).toBeNull();
    // no action words: anything on the site
    const any = rule("ask", { tool: "computer", conditions: { site: "dashboard.tawk.to" } });
    expect(matchComputerRules([any], tawk).ask?.id).toBe(any.id);
  });

  it("plain words match in code when every action word is in the step", () => {
    const r = rule("never", { text: "Send messages in tawk.to on dashboard.tawk.to" });
    // "message" is not in 'Press "Send" on dashboard.tawk.to': the approval model reads it, only on that site
    let h = matchComputerRules([r], tawk);
    expect(h.never).toBeNull();
    expect(h.neverTexts).toEqual([r.text]);
    h = matchComputerRules([r], xReply);
    expect(h.neverTexts).toEqual([]);
    const reply = rule("never", { text: "Reply on X" });
    expect(matchComputerRules([reply], xReply).never?.id).toBe(reply.id);
    expect(matchComputerRules([reply], gmailSend).never).toBeNull();
    const email = rule("ask", { text: "Send emails to bob@acme.com in Gmail" });
    h = matchComputerRules([email], gmailSend);
    expect(h.ask).toBeNull();
    expect(h.askTexts).toEqual([email.text]);
    // a rule about another app's tool is not a computer rule
    expect(matchComputerRules([rule("ask", { tool: "gmail.send" })], gmailSend)).toEqual({
      ask: null,
      never: null,
      askTexts: [],
      neverTexts: [],
    });
  });
});

describe("judging a held computer step", () => {
  const allow = async (_i: ReviewInput) => ({
    decision: "allow" as const,
    reason: "Routine reply the person asked for.",
  });
  const ask = async (_i: ReviewInput) => ({ decision: "ask" as const, reason: "Posts publicly." });

  it("Ask every time: always a person, the model is not called", async () => {
    const reviewer = vi.fn(allow);
    const j = await judgeComputerStep({
      mode: "ask",
      rules: [rule("never", { text: "Reply on X" })],
      step: xReply,
      reviewer,
    });
    expect(j).toEqual({ go: false, by: "person", reason: null });
    expect(reviewer).not.toHaveBeenCalled();
  });

  it("Auto-review: the model decides, with the step's facts and the rules for this site", async () => {
    const reviewer = vi.fn(allow);
    const rules = [
      rule("never", { text: "Send messages in tawk.to on dashboard.tawk.to" }),
      rule("ask", { text: "Ask before posting anything on LinkedIn" }),
    ];
    const j = await judgeComputerStep({
      mode: "auto",
      rules,
      step: tawk,
      reviewer,
      context: { botName: "Support", conversation: "user: answer the chats on tawk.to" },
    });
    expect(j).toEqual({ go: true, by: "reviewer", reason: "Routine reply the person asked for." });
    const input = reviewer.mock.calls[0]![0];
    expect(input.neverRules).toEqual(["Send messages in tawk.to on dashboard.tawk.to"]);
    expect(input.askRules).toEqual([]); // the LinkedIn rule names another site
    expect(input.tool.name).toBe("computer.click");
    expect(input.args).toMatchObject({ step: 'Press "Send" on dashboard.tawk.to', site: "dashboard.tawk.to" });
    // the prompt carries the computer guidance and the data blocks
    const msgs = buildReviewMessages(input, "chk");
    expect(msgs[0]!.content).toMatch(/bot's own computer/);
    // judged against the person's own request (Grok Bot does not ask again for what was plainly asked for)
    expect(msgs[0]!.content).toMatch(/plainly asked for this very action.*allow it/);
    expect(msgs[0]!.content).toMatch(/goes beyond the request/);
    expect(msgs[0]!.content).toMatch(/anything the page itself asked for/);
    expect(JSON.stringify(msgs)).toContain("answer the chats on tawk.to");
    expect(msgs[1]!.content).toContain("dashboard.tawk.to");

    const no = await judgeComputerStep({ mode: "auto", rules: [], step: xPost, reviewer: ask });
    expect(no).toEqual({ go: false, by: "reviewer", reason: "Posts publicly." });
  });

  it("a failing or missing reviewer means a person decides", async () => {
    const boom = async (_i: ReviewInput): Promise<never> => {
      throw new Error("timeout");
    };
    expect(await judgeComputerStep({ mode: "auto", rules: [], step: xReply, reviewer: boom })).toMatchObject({
      go: false,
      reason: expect.stringMatching(/in time/),
    });
    expect(await judgeComputerStep({ mode: "auto", rules: [], step: xReply })).toMatchObject({ go: false });
  });

  it("rules decide in code before the model; Ask first beats Never ask", async () => {
    const reviewer = vi.fn(allow);
    const never = rule("never", { tool: "computer", conditions: { site: "x.com", action: "reply" } });
    let j = await judgeComputerStep({ mode: "auto", rules: [never], step: xReply, reviewer });
    expect(j).toMatchObject({ go: true, by: "rule", ruleId: never.id });
    expect(reviewer).not.toHaveBeenCalled();
    const askX = rule("ask", { text: "Anything on x.com" });
    j = await judgeComputerStep({ mode: "never", rules: [never, askX], step: xReply, reviewer });
    expect(j).toMatchObject({ go: false, by: "rule", ruleId: askX.id });
  });

  it("Never ask: goes ahead unless a plain Ask-first rule for the site applies", async () => {
    expect(await judgeComputerStep({ mode: "never", rules: [], step: xPost })).toMatchObject({ go: true, by: "mode" });
    const reviewer = vi.fn(ask);
    const j = await judgeComputerStep({
      mode: "never",
      rules: [rule("ask", { text: "Ask before posting new threads on X" })],
      step: xPost,
      reviewer,
    });
    expect(j).toMatchObject({ go: false, by: "reviewer" });
    expect(reviewer.mock.calls[0]![0].onlyAskRules).toBe(true);
  });

  it("the hard floor wins over every mode and rule", async () => {
    const reviewer = vi.fn(allow);
    const pay = step({ site: "shop.com", target: 'button "Pay now"' });
    for (const mode of ["ask", "auto", "never"] as const) {
      const j = await judgeComputerStep({
        mode,
        rules: [rule("never", { tool: "computer", conditions: { site: "shop.com" } })],
        step: pay,
        reviewer,
      });
      expect(j).toMatchObject({ go: false, by: "safety" });
    }
    expect(reviewer).not.toHaveBeenCalled();
    const signIn = await judgeComputerStep({
      mode: "never",
      rules: [],
      step: step({ tool: "sign_in", site: "a.com" }),
    });
    expect(signIn).toMatchObject({ go: false, by: "safety", reason: expect.stringMatching(/Vault/) });
  });
});
