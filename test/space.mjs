// スペースでページめくり専用の検証
import { chromium } from "playwright-core";
import { resolve } from "node:path";
let failures = 0;
const check = (name, ok, extra="") => { console.log(`${ok?"PASS":"FAIL"} ${name} ${extra}`); if(!ok) failures++; };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args: ["--no-sandbox"] });
const page = await browser.newPage({ viewport: { width: 1000, height: 1200 } });
const errors = [];
page.on("pageerror", e => errors.push(String(e)));
page.on("dialog", async d => { await d.dismiss(); });
await page.goto("file://" + resolve("pdf-redact.html"));
await page.waitForFunction(() => window.__redactTest, null, { timeout: 30000 });
const state = () => page.evaluate(() => window.__redactTest.state());
await page.setInputFiles("#file", resolve("test/work/sample.pdf"));
await page.waitForFunction(() => window.__redactTest.state().loaded);
check("読み込み直後は1ページ目", (await state()).pageIndex === 0);

await page.keyboard.press("Space");
check("スペースで次ページ", (await state()).pageIndex === 1, `=${(await state()).pageIndex}`);
await page.keyboard.press("Space");
check("スペースでもう1ページ", (await state()).pageIndex === 2);
await page.keyboard.press("Space");
check("最終ページで止まる", (await state()).pageIndex === 2);
await page.keyboard.press("Shift+Space");
check("Shift+スペースで前ページ", (await state()).pageIndex === 1, `=${(await state()).pageIndex}`);

// ボタンにフォーカスが残った状態: 「次のページ」をクリックした直後にスペース
await page.click("#next"); // -> pageIndex 2, #next にフォーカスが残る
check("ボタンクリックで次ページ", (await state()).pageIndex === 2);
await page.keyboard.press("Shift+Space"); // 前へ戻るはず。ボタン実行（次へ）になれば失敗
check("ボタンにフォーカス時もShift+スペースは前ページ", (await state()).pageIndex === 1, `=${(await state()).pageIndex}`);
await page.keyboard.press("Space");
check("ボタンにフォーカス時もスペースは1ページだけ進む（二重実行なし）", (await state()).pageIndex === 2, `=${(await state()).pageIndex}`);

// 「保存」ボタンにフォーカスがある状態でスペースを押しても保存が走らないこと
await page.evaluate(() => document.getElementById("save").focus());
await page.keyboard.press("Shift+Space");
check("保存ボタンにフォーカス時もスペースはページ移動のみ", (await state()).pageIndex === 1, `=${(await state()).pageIndex}`);

// 角度スライダーにフォーカスがあるときはスペースでページを動かさない
// （スライダー自体の操作を邪魔しない既存ルールの確認。矩形未選択では disabled のため、
//   矩形を作って選択してからフォーカスする）
{
  const s = await state();
  const box = await page.locator("#stage").boundingBox();
  const X = (x) => box.x + (x - s.bounds[0]) * s.scale;
  const Y = (y) => box.y + (y - s.bounds[1]) * s.scale;
  await page.mouse.move(X(40), Y(140)); await page.mouse.down();
  await page.mouse.move(X(300), Y(200), { steps: 5 }); await page.mouse.up();
  await page.mouse.click(X(150), Y(170));
  const angleEnabled = await page.evaluate(() => !document.getElementById("angle").disabled);
  check("矩形選択で角度スライダーが有効", angleEnabled);
  await page.evaluate(() => document.getElementById("angle").focus());
  const focused = await page.evaluate(() => document.activeElement.id);
  await page.keyboard.press("Space");
  check("入力欄フォーカス時はスペースでページ移動しない", (await state()).pageIndex === 1, `=${(await state()).pageIndex} focus=${focused}`);
}

check("ページエラーなし", errors.length === 0, errors.join(" | "));
await browser.close();
process.exit(failures ? 1 : 0);
