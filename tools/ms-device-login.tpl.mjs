// Device-code login for MSA (personal Microsoft account).
// Inputs are injected by tools/ms-device-batch.ps1:
//   __USER_CODE__ __EMAIL__ __PASSWORD__
// Prints machine-readable markers the batch runner parses:
//   RESULT=APPROVED | NEED_VERIFICATION | BAD_PASSWORD | ERROR
//   RECOVERY=<masked recovery address, when Microsoft asks for a code>
const USER_CODE = "__USER_CODE__";
const EMAIL = "__EMAIL__";
const PASSWORD = "__PASSWORD__";

const task = await taskSpace("ms device login");
const page = task.page("p1");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const VIS = `const visible = (n) => {
  const r = n.getBoundingClientRect();
  if (r.width < 8 || r.height < 8) return false;
  const s = getComputedStyle(n);
  return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity || 1) > 0.1;
};`;

const PRESS = [
  "使用密码", "Use your password",
  "允许访问", "Allow access",
  "下一步", "Next",
  "登录", "Sign in",
  "继续", "Continue",
  "是", "Yes",
  "允许", "Allow", "接受", "Accept",
  "完成", "Done",
];

async function tagClickable(tag, texts) {
  return await page.evaluate(`(() => {
    ${VIS}
    const wanted = ${JSON.stringify(texts)};
    const nodes = [...document.querySelectorAll('button, [role="button"], a, input[type="submit"], input[type="button"], div[role="link"]')].filter(visible);
    for (const w of wanted) {
      const hit = nodes.find(n => ((n.innerText || n.value || "") + "").trim().toLowerCase() === w.toLowerCase());
      if (hit) { hit.setAttribute("data-ego", "${tag}"); return { ok: true, exact: ((hit.innerText || hit.value) + "").trim() }; }
    }
    for (const w of wanted) {
      const hit = nodes.find(n => ((n.innerText || n.value || "") + "").trim().toLowerCase().indexOf(w.toLowerCase()) !== -1);
      if (hit) { hit.setAttribute("data-ego", "${tag}"); return { ok: true, fuzzy: ((hit.innerText || hit.value) + "").trim().slice(0, 30) }; }
    }
    return { ok: false };
  })()`);
}

async function press() {
  const r = await tagClickable("go", PRESS);
  if (r.ok) {
    try {
      await page.click('[data-ego="go"]', { force: true, timeout: 8000, label: "go" });
    } catch {
      /* ignore */
    }
  }
  return r;
}

async function fillSelector(sels, tag, text) {
  const sel = await page.evaluate(`(() => {
    ${VIS}
    for (const s of ${JSON.stringify(sels)}) {
      const n = [...document.querySelectorAll(s)].filter(visible)[0];
      if (n) { n.setAttribute("data-ego", "${tag}"); return s; }
    }
    return null;
  })()`);
  if (!sel) return null;
  await page.click(`[data-ego="${tag}"]`, { force: true, timeout: 10000, label: "focus " + tag });
  await page.keyboard.press("Control+A", { delay: 20 });
  await page.keyboard.press("Delete", { delay: 20 });
  await page.keyboard.type(text, { delay: 25 });
  await sleep(600);
  return await page.evaluate(`document.querySelector('[data-ego="${tag}"]').value`);
}

let result = "ERROR";

try {
  await page.goto("https://www.microsoft.com/link", { timeout: 60000 });
} catch {
  /* navigation warnings are normal on slow pages */
}
await sleep(7000);

for (let step = 0; step < 12; step++) {
  const s = await page.evaluate(`(() => ({
    url: String(location.href),
    text: (document.body.innerText || "").split("\\n").join(" ").slice(0, 400),
    hasPass: [...document.querySelectorAll("input[type=password]")].length > 0,
    hasOtc: !!document.querySelector('input[name="otc"]'),
  }))()`);

  if (/all set|已全部设置|You're signed in|you can close/i.test(s.text)) {
    result = "APPROVED";
    break;
  }

  // Risk challenge: Microsoft wants a code sent elsewhere. No way through here.
  if (/protect your account|identity\/confirm|unusual about this sign-in/i.test(s.text + " " + s.url)) {
    const m = /to\s+([a-z0-9.*_-]+@[a-z0-9.-]+)/i.exec(s.text) || /([a-z0-9]\*+@[a-z0-9.-]+)/i.exec(s.text);
    console.log("CHALLENGE_TEXT " + s.text);
    if (m) console.log("RECOVERY=" + m[1]);
    result = "NEED_VERIFICATION";
    break;
  }

  // Wrong password — keep the actual sentence so a false positive is obvious
  if (/password is incorrect|密码不正确|account or password|该用户名可能不正确|not a valid password/i.test(s.text)) {
    const m = /[^.]*(?:password is incorrect|密码不正确|account or password|该用户名可能不正确|not a valid password)[^.]*/i.exec(s.text);
    console.log("ERRTEXT " + (m ? m[0].trim().slice(0, 160) : s.text.slice(0, 160)));
    result = "BAD_PASSWORD";
    break;
  }

  const usePw = await tagClickable("usew", ["使用密码", "Use your password"]);
  if (usePw.ok) {
    await page.click('[data-ego="usew"]', { force: true, timeout: 8000, label: "use password" });
    await sleep(6000);
    continue;
  }

  if (s.hasOtc || /Enter code/i.test(s.text)) {
    await fillSelector(['input[name="otc"]', 'input[type="text"]'], "otc", USER_CODE);
    await press();
    await sleep(5000);
    continue;
  }

  if (s.hasPass) {
    await fillSelector(['input[type="password"]'], "pw", PASSWORD);
    await press();
    await sleep(7000);
    continue;
  }

  if (/Sign in|登录|Enter your email/i.test(s.text)) {
    await fillSelector(['input[type="email"]', 'input[name="loginfmt"]', 'input[type="text"]'], "mail", EMAIL);
    await press();
    await sleep(6000);
    continue;
  }

  const r = await press();
  if (!r.ok) {
    if (/verify|验证|code|代码/i.test(s.text)) result = "NEED_VERIFICATION";
    break;
  }
  await sleep(5000);
}

console.log("RESULT=" + result);
