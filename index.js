import puppeteer from "puppeteer";
import crypto from "crypto";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** ---------------------------
 *  ENV
 *  ---------------------------
 *  Required:
 *   - GROUP_URLS
 *   - COOKIES_JSON
 *   - GOOGLE_CREDENTIALS  (service account JSON string)
 *   - GOOGLE_SHEET_ID
 *
 *  Optional:
 *   - GOOGLE_SHEET_NAME   (default: "ชีต1")
 *   - MAX_POSTS_PER_GROUP (default: 10)
 */

function parseGroupUrls(raw) {
  if (!raw) return [];
  const s = String(raw).trim();

  // JSON array
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const arr = JSON.parse(s);
      return Array.isArray(arr) ? arr.filter(Boolean) : [];
    } catch {}
  }

  // newline separated
  if (s.includes("\n")) {
    return s
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
  }

  // comma separated
  if (s.includes(",")) {
    return s
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  }

  return [s];
}

function normalizeFbUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname === "www.facebook.com" || u.hostname === "facebook.com") {
      u.hostname = "m.facebook.com";
    } else if (u.hostname.endsWith("facebook.com") && u.hostname !== "m.facebook.com") {
      u.hostname = "m.facebook.com";
    }
    return u.toString();
  } catch {
    return String(url)
      .replace("www.facebook.com", "m.facebook.com")
      .replace("facebook.com", "m.facebook.com");
  }
}

async function applyCookies(page) {
  const raw = process.env.COOKIES_JSON;
  if (!raw) {
    console.log("⚠️ COOKIES_JSON not set");
    return false;
  }

  try {
    const cookies = JSON.parse(raw);
    if (!Array.isArray(cookies) || cookies.length === 0) {
      console.log("⚠️ COOKIES_JSON empty / not array");
      return false;
    }

    await page.goto("https://m.facebook.com/", { waitUntil: "domcontentloaded", timeout: 90000 });
    await page.setCookie(...cookies);
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 });

    console.log(`🍪 Cookies applied (${cookies.length})`);
    return true;
  } catch (e) {
    console.log("❌ Cookie parse/apply error:", e?.message || e);
    return false;
  }
}

async function isLoginOrCheckpoint(page) {
  const url = page.url();
  if (url.includes("/login") || url.includes("checkpoint") || url.includes("recover")) return true;

  const text = await page.evaluate(() => (document.body?.innerText || "").toLowerCase()).catch(() => "");
  return (
    text.includes("log in") ||
    text.includes("login") ||
    text.includes("เข้าสู่ระบบ") ||
    text.includes("checkpoint")
  );
}

async function autoScroll(page, rounds = 7) {
  for (let i = 0; i < rounds; i++) {
    console.log(`↕️ Scrolling ${i + 1}/${rounds}`);
    await page.evaluate(() => window.scrollBy(0, 1400));
    await sleep(1200);
  }
}

// Robust post extraction for m.facebook group feeds
async function extractPosts(page, limit = 10) {
  return page.evaluate((LIMIT) => {
    const clean = (t) =>
      (t || "")
        .replace(/\u00a0/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    const isNoise = (t) => {
      const s = t.toLowerCase();
      if (t.length < 80) return true;
      if (s.includes("create new account")) return true;
      if (s.includes("sign up")) return true;
      if (s.includes("cookie")) return true;
      if (s.includes("privacy")) return true;
      if (s.includes("settings")) return true;
      if (s.includes("เข้าสู่ระบบ")) return true;
      if (s.includes("สร้างบัญชีใหม่")) return true;
      return false;
    };

    const feed =
      document.querySelector('[role="feed"]') ||
      document.querySelector('div[data-pagelet*="Feed"]') ||
      document.querySelector('div[data-sigil*="m-feed"]');

    const candidates = [];

    if (feed) {
      candidates.push(
        ...feed.querySelectorAll("article"),
        ...feed.querySelectorAll('div[role="article"]'),
        ...feed.querySelectorAll('div[data-ft]'),
        ...feed.querySelectorAll('div[data-ad-preview="message"]')
      );
    } else {
      candidates.push(
        ...document.querySelectorAll("article"),
        ...document.querySelectorAll('div[role="article"]'),
        ...document.querySelectorAll('div[data-ft]'),
        ...document.querySelectorAll('div[data-ad-preview="message"]')
      );
    }

    if (candidates.length === 0) candidates.push(...document.querySelectorAll("div"));

    const seen = new Set();
    const out = [];

    for (const el of candidates) {
      const text = clean(el?.innerText || "");
      if (!text) continue;
      if (isNoise(text)) continue;

      const hasTimeHint =
        /(\bmin\b|\bmins\b|\bhr\b|\bhrs\b|\bhour\b|\bhours\b|\bday\b|\bdays\b)/i.test(text) ||
        /(นาที|ชั่วโมง|วัน|เมื่อวาน)/.test(text);

      const hasSocialHint =
        /(ถูกใจ|แสดงความคิดเห็น|แชร์|Like|Comment|Share)/i.test(text) || hasTimeHint;

      if (!hasSocialHint) continue;

      const key = text.slice(0, 140);
      if (seen.has(key)) continue;
      seen.add(key);

      out.push(text);
      if (out.length >= LIMIT) break;
    }

    return out;
  }, limit);
}

/** ---------------------------
 *  Parse a post text into columns
 *  ---------------------------
 *  We keep it safe/simple:
 *   - author = first non-empty line
 *   - content = entire text (trim)
 *   - likes/comments = try regex; if not found leave blank
 */
function parsePostToRow({ groupUrl, groupName, postText, scrapedAtISO }) {
  const lines = String(postText || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const author = lines[0] || "";
  const content = String(postText || "").trim();

  // loose extraction (optional)
  const likeMatch =
    content.match(/(\d[\d,\.]*)\s*(ถูกใจ|likes|like)/i) ||
    content.match(/ถูกใจ\s*(\d[\d,\.]*)/i);
  const commentMatch =
    content.match(/(\d[\d,\.]*)\s*(ความคิดเห็น|comments|comment)/i) ||
    content.match(/ความคิดเห็น\s*(\d[\d,\.]*)/i);

  const likes = likeMatch ? (likeMatch[1] || "").toString() : "";
  const comments = commentMatch ? (commentMatch[1] || "").toString() : "";

  const updatedAtISO = scrapedAtISO;

  // Columns must match your sheet:
  // A groupUrl | B group name | C auther | D Content | E likes | F comments | G scraped_at | H updated_at
  return [groupUrl, groupName, author, content, likes, comments, scrapedAtISO, updatedAtISO];
}

/** ---------------------------
 *  Google Sheets: JWT -> Access Token (no extra libs)
 *  --------------------------- */
function base64url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function getGoogleAccessTokenFromServiceAccount(sa, scopes) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claimSet = {
    iss: sa.client_email,
    scope: scopes.join(" "),
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };

  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claimSet))}`;

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(sa.private_key);
  const jwt = `${unsigned}.${base64url(signature)}`;

  const body = new URLSearchParams();
  body.set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
  body.set("assertion", jwt);

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`Google token error: ${res.status} ${t}`);
  }

  const json = await res.json();
  return json.access_token;
}

async function appendToSheet({ spreadsheetId, sheetName, accessToken, rows }) {
  const range = `${sheetName}!A:H`; // matches your header columns
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}` +
    `/values/${encodeURIComponent(range)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ values: rows }),
  });

  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`Sheets append error: ${res.status} ${t}`);
  }

  return res.json();
}

/** ---------------------------
 *  Main scrape per group
 *  --------------------------- */
async function scrapeGroup(page, rawUrl, maxPosts) {
  const groupUrl = normalizeFbUrl(rawUrl);
  console.log("🔎 Scraping:", groupUrl);

  await page.goto(groupUrl, { waitUntil: "domcontentloaded", timeout: 90000 });
  await sleep(2000);

  if (await isLoginOrCheckpoint(page)) {
    console.log("⛔ Login/Checkpoint detected:", page.url());
    return { ok: false, reason: "login_or_checkpoint", groupUrl, groupName: "", posts: [] };
  }

  const title = await page.title().catch(() => "");
  const groupName = title ? title.replace(" | Facebook", "").trim() : "";

  const pageTextHead = await page
    .evaluate(() => (document.body?.innerText || "").slice(0, 1200))
    .catch(() => "");
  if (/เข้าร่วม|ขอเข้าร่วม|request to join|join group|คุณต้องเข้าร่วมกลุ่ม/i.test(pageTextHead)) {
    console.log("⛔ Looks like not a member / join required.");
    return { ok: false, reason: "not_member_or_join_required", groupUrl, groupName, posts: [] };
  }

  await autoScroll(page, 7);

  let posts = await extractPosts(page, maxPosts);

  // second pass
  if (!posts.length) {
    await sleep(2000);
    await autoScroll(page, 5);
    posts = await extractPosts(page, maxPosts);
  }

  console.log("📦 Posts found:", posts.length);
  return { ok: posts.length > 0, reason: posts.length ? "ok" : "no_posts_matched_selector", groupUrl, groupName, posts };
}

/** ---------------------------
 *  Run
 *  --------------------------- */
async function run() {
  const GROUP_URLS = parseGroupUrls(process.env.GROUP_URLS);
  if (!GROUP_URLS.length) {
    console.log("❌ GROUP_URLS empty");
    process.exit(1);
  }

  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = process.env.GOOGLE_SHEET_NAME || "ชีต1";
  const maxPosts = Number(process.env.MAX_POSTS_PER_GROUP || 10);

  if (!spreadsheetId) {
    console.log("❌ GOOGLE_SHEET_ID not set");
    process.exit(1);
  }
  if (!process.env.GOOGLE_CREDENTIALS) {
    console.log("❌ GOOGLE_CREDENTIALS not set");
    process.exit(1);
  }

  // parse service account
  let sa;
  try {
    sa = JSON.parse(process.env.GOOGLE_CREDENTIALS);
  } catch (e) {
    console.log("❌ GOOGLE_CREDENTIALS must be valid JSON string");
    throw e;
  }

  console.log("🔐 Getting Google access token...");
  const accessToken = await getGoogleAccessTokenFromServiceAccount(sa, [
    "https://www.googleapis.com/auth/spreadsheets",
  ]);
  console.log("✅ Google token OK");

  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });

  const page = await browser.newPage();
  await page.setUserAgent(
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"
  );
  await page.setViewport({ width: 390, height: 844 });

  await applyCookies(page);

  const scrapedAtISO = new Date().toISOString();
  const allRows = [];

  for (const url of GROUP_URLS) {
    try {
      const result = await scrapeGroup(page, url, maxPosts);

      console.log("=================================");
      console.log("URL:", url);
      console.log("STATUS:", result.ok ? "✅ OK" : `❌ ${result.reason}`);
      console.log("Group:", result.groupName || "(unknown)");
      console.log("Posts:", result.posts.length);
      console.log("=================================");

      for (const postText of result.posts) {
        allRows.push(
          parsePostToRow({
            groupUrl: url,
            groupName: result.groupName || "",
            postText,
            scrapedAtISO,
          })
        );
      }
    } catch (e) {
      console.log("💥 Error scraping:", url, "|", e?.message || e);
    }
  }

  await browser.close();

  if (!allRows.length) {
    console.log("⚠️ No rows to append (no posts found).");
    return;
  }

  console.log(`🧾 Appending ${allRows.length} rows to Google Sheet...`);
  const resp = await appendToSheet({
    spreadsheetId,
    sheetName,
    accessToken,
    rows: allRows,
  });

  console.log("✅ Appended to Sheet:", JSON.stringify(resp.updates || resp, null, 2));
}

run().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
