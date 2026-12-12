// README用のスクリーンショットとデモGIFのコマを、実物の pdf-redact.html を
// ヘッドレスChromiumで実際に操作して撮る。合成画面は作らない。
// 前提: make_sample.py で作業ディレクトリに sample.pdf と rects.json があること。
//   CHROMIUM=/path/to/chrome-headless-shell node docs/demo/capture.mjs <workdir>
// そのあと build_gif.py がコマにカーソルを描いてGIFにする
// （ヘッドレスのスクリーンショットにはOSのカーソルが写らないため）。
import { chromium } from "playwright-core";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const work = resolve(process.argv[2] || ".");
const rects = JSON.parse(readFileSync(`${work}/rects.json`, "utf8"));
mkdirSync(`${work}/frames`, { recursive: true });

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
  args: ["--no-sandbox"],
});

async function openApp(deviceScaleFactor) {
  const page = await browser.newPage({
    viewport: { width: 920, height: 1020 }, deviceScaleFactor,
  });
  await page.goto("file://" + resolve("pdf-redact.html"));
  await page.waitForFunction(() => window.__redactTest, null, { timeout: 30000 });
  await page.setInputFiles("#file", `${work}/sample.pdf`);
  await page.waitForFunction(() => window.__redactTest.state().loaded);
  await page.waitForTimeout(400);
  const s = await page.evaluate(() => window.__redactTest.state());
  const box = await page.locator("#stage").boundingBox();
  const at = (x, y) => [box.x + (x - s.bounds[0]) * s.scale,
                        box.y + (y - s.bounds[1]) * s.scale];
  return { page, at };
}

// --- スクリーンショット: 印影・口座・連絡先の3か所 ---
{
  const { page, at } = await openApp(2);
  for (const r of [rects.seal, rects.account, rects.contact]) {
    await page.mouse.move(...at(r[0], r[1]));
    await page.mouse.down();
    await page.mouse.move(...at(r[2], r[3]), { steps: 10 });
    await page.mouse.up();
  }
  await page.mouse.click(...at(500, 780));  // 選択枠を外す
  await page.mouse.move(880, 990);
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve("docs/screenshot.png") });
  await page.close();
}

// --- GIFのコマ: 1コマ100ms。口座と連絡先をドラッグして、保存ボタンへ ---
const { page, at } = await openApp(1);
const frames = [];
let shotNo = 0, mouse = [700, 300];
async function shot(hold = 1) {
  const name = `f${String(shotNo++).padStart(3, "0")}.png`;
  await page.screenshot({ path: `${work}/frames/${name}` });
  for (let i = 0; i < hold; i++) frames.push({ name, mouse: [...mouse] });
}
const ease = (t) => t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
async function moveTo([x, y], steps) {
  const [x0, y0] = mouse;
  for (let i = 1; i <= steps; i++) {
    const t = ease(i / steps);
    mouse = [x0 + (x - x0) * t, y0 + (y - y0) * t];
    await page.mouse.move(...mouse);
    await shot();
  }
}
async function drag(r, steps) {
  await moveTo(at(r[0], r[1]), 8);
  await shot(3);
  await page.mouse.down();
  await moveTo(at(r[2], r[3]), steps);
  await page.mouse.up();
  await shot(7);
}

await page.mouse.move(...mouse);
await shot(12);                       // 開いた文書を見せる
await drag(rects.account, 12);        // 口座番号
await drag(rects.contact, 14);        // 担当者の携帯
const save = await page.locator("#save").boundingBox();
await moveTo([save.x + save.width / 2, save.y + save.height / 2], 10);
await shot(14);                       // 保存ボタンで止める（ダイアログは出さない）

writeFileSync(`${work}/frames.json`, JSON.stringify(frames));
console.log(`${frames.length} コマ = ${(frames.length / 10).toFixed(1)} 秒`);
await browser.close();
