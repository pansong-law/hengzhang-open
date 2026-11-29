import { _electron as electron } from "playwright";
import { expect } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { dailyMotto } from "../lib/daily-motto.js";
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "hengzhang-desktop-")),
  dataDir = path.join(workspace, "data"),
  downloads = path.join(workspace, "downloads");
fs.mkdirSync(downloads);
const env = { ...process.env, HZ_DATA_DIR: dataDir };
delete env.ELECTRON_RUN_AS_NODE;
const errors = [],
  external = [];
const APP_VERSION = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url)),
).version;
let application;
const executable = process.env.HZ_APP_EXECUTABLE;
async function launch(expectedMotto = dailyMotto()) {
  application = await electron.launch({
    ...(executable
      ? { executablePath: executable, args: [] }
      : { args: ["--proxy-server=http://127.0.0.1:1", "."] }),
    cwd: process.cwd(),
    env,
    timeout: 60000,
  });
  const page = await application.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    if (
      !r.url().startsWith("http://127.0.0.1:") &&
      !r.url().startsWith("blob:http://127.0.0.1:")
    )
      external.push(r.url());
  });
  await expect(
    page.locator(".daily-note").filter({ hasText: expectedMotto }),
  ).toBeVisible();
  await application.evaluate(({ BrowserWindow }, dir) => {
    globalThis.testDownloads = [];
    BrowserWindow.getAllWindows()[0].webContents.session.on(
      "will-download",
      (_event, item) => {
        const filename = dir + "/" + item.getFilename().replaceAll("/", "_");
        item.setSavePath(filename);
        item.once("done", (_e, state) =>
          globalThis.testDownloads.push({ filename, state }),
        );
      },
    );
  }, downloads);
  return page;
}
async function closeApplication() {
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    application?.process().kill("SIGTERM");
  }, 15000);
  try {
    await application.close();
    if (timedOut) throw Error("App 退出超时");
  } finally {
    clearTimeout(timer);
  }
}
async function downloadCount() {
  return application.evaluate(() => globalThis.testDownloads.length);
}
async function waitDownload(before) {
  await expect.poll(downloadCount, { timeout: 30000 }).toBeGreaterThan(before);
  const results = await application.evaluate(() => globalThis.testDownloads);
  const result = results.at(-1);
  assert.equal(result.state, "completed");
  return result.filename;
}
async function request(page, route, method = "GET", body) {
  return page.evaluate(
    async ({ route, method, body }) => {
      const r = await fetch("/api/" + route, {
        method,
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, ...(await r.json()) };
    },
    { route, method, body },
  );
}
try {
  let page = await launch();
  assert.equal(
    await application.evaluate(({ app }) => app.getPath("userData")),
    dataDir,
  );
  assert.equal(await page.locator("input[type=password]").count(), 0);
  await expect(page.locator('[data-nav="stats"]')).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "按业务类型" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "按承办律师" })).toHaveCount(
    0,
  );
  await expect(page.locator("body")).not.toContainText("离线使用 · 无须登录");
  await expect(page.locator("body")).not.toContainText("件案件与项目");
  // Recreate a suspended renderer holding yesterday's note; keep the Mac clock untouched.
  const prefs = (await request(page, "preferences")).preferences;
  await page.route("**/api/workspace", async route => {
    const res = await route.fetch(), payload = await res.json();
    payload.preferences = {...prefs, motto_date: "2000-01-01", dashboard_motto: "昨日测试短句"};
    await route.fulfill({json:payload});
  });
  await page.reload();
  await expect(page.locator(".daily-note")).toHaveText("昨日测试短句");
  await application.evaluate(({powerMonitor}) => powerMonitor.emit("resume"));
  await expect(page.locator(".daily-note")).toHaveText(prefs.dashboard_motto);
  await expect(page.locator(".welcome-strip time")).toHaveAttribute("datetime",prefs.motto_date);
  await page.unroute("**/api/workspace");
  const security = await application.evaluate(({ BrowserWindow }) => {
    const p =
      BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
    return {
      nodeIntegration: p.nodeIntegration,
      contextIsolation: p.contextIsolation,
      sandbox: p.sandbox,
    };
  });
  assert.deepEqual(security, {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
  });
  await page.getByRole("button", { name: "＋ 新建案件", exact: true }).click();
  await page.locator("[name=case_no]").fill("MAC-001");
  await page.locator("[name=client]").fill("桌面测试客户");
  await page.locator("[name=client_contact]").fill("张女士 13800000000");
  await page.locator("[name=plaintiff]").fill("桌面测试客户");
  await page.locator("[name=defendant]").fill("乙公司");
  await page.locator("[name=case_type]").fill("买卖合同纠纷");
  const subject = page.locator("[name=subject_amount]");
  await subject.pressSequentially("12345.67");
  await expect(subject).toHaveValue("12345.67");
  await page.locator("[name=lawyer]").fill("外部律师");
  await page.locator("[name=contract_amount]").fill("10000.50");


  await page.locator("[name=invoiced_unpaid]").fill("4500.75");
  await page.locator("[name=fee_note]").fill("签约支付，余款结案后支付");
  await page.getByRole("button", { name: "保存案件", exact: true }).click();
  await expect(page.getByRole("heading", { name: "案件详情" })).toBeVisible();
  await expect(page.locator("#modal-body")).toContainText("客户联系人");
  await expect(page.locator("#modal-body")).toContainText("12,345.67");
  await expect(page.locator("#modal-body")).toContainText("案件进展");
  await expect(page.locator("#modal-body")).not.toContainText("收款流水");
  await expect(page.locator("#modal-body")).not.toContainText("费用说明");
  await expect(page.getByRole("button", { name: "登记到账", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(page.locator(".dashboard-invoiced-unpaid")).toContainText("MAC-001");
  await expect(page.locator(".dashboard-invoiced-unpaid")).toContainText("4,500.75");
  await page.getByRole("button", { name: "案件台账", exact: true }).click();
  await expect(page.locator("#case-table")).toContainText("MAC-001");
  await expect(page.locator("#case-table")).toContainText("张女士 13800000000");
  await expect(page.locator("#module-motto")).toHaveText(dailyMotto());
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(800, 720));
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(800);
  await application.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(640);
  await expect(page.getByRole("region", {name:"案件台账"})).toBeVisible();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await application.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  const region = page.getByRole("region", {name:"案件台账"});
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(800);
  await application.evaluate(({app,BrowserWindow})=>{app.focus({steal:true});BrowserWindow.getAllWindows()[0].focus()});
  await page.bringToFront();
  await region.focus();
  await expect(region).toBeFocused();
  await expect.poll(()=>region.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeGreaterThan(0);
  await region.press("ArrowRight");
  await expect.poll(() => region.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log("Mac 窄窗像素倍率:", await page.evaluate(() => devicePixelRatio));
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1380, 900));
  await page.locator("#filter-q").fill("不存在的案号");
  await page.getByRole("button", {name:"清除筛选"}).press("Enter");
  const initialActions = await page.locator("#case-table tbody tr")
    .filter({ hasText: "MAC-001" })
    .locator(".table-actions [data-action]")
    .evaluateAll((buttons) => buttons.map((button) => button.dataset.action));
  assert.deepEqual(initialActions.slice(0, 4), ["edit", "collection", "payable", "progress"]);
  await expect(page.locator("#case-table")).toContainText("4,500.75");
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await expect(subject).toHaveValue("12345.67");
  await subject.fill("0．08");
  await page.locator("[name=invoice_amount]").fill("5000");
  await expect(page.locator("[name=invoiced_unpaid]")).toHaveValue("4500.75");
  await page.locator("[name=invoiced_unpaid]").fill("3250.05");
  await page.getByRole("button", { name: "保存案件", exact: true }).click();
  await expect(page.locator("#modal")).not.toBeVisible();
  await expect(page.locator("#case-table")).toContainText("3,250.05");
  await page.getByRole("button", { name: "到账", exact: true }).click();
  await page.locator("[name=amount]").fill("1000");
  await page.locator("[name=note]").fill("本次到账");
  await page.getByRole("button", { name: "登记到账", exact: true }).click();
  await expect(page.locator("#modal")).not.toBeVisible();
  await page.getByRole("button", { name: "到账", exact: true }).click();
  await page.locator("[name=amount]").fill("2000.25");
  await page.locator("[name=note]").fill("本次到账");
  await page.getByRole("button", { name: "登记到账", exact: true }).click();
  await expect(page.locator("#modal")).not.toBeVisible();
  await expect(page.locator("#case-table")).toContainText("3,000.25");
  await page.getByRole("button", { name: "进展", exact: true }).click();
  await page.locator("[name=text]").fill("已完成材料整理，等待开庭。");
  await page.getByRole("button", { name: "保存进展", exact: true }).click();
  await expect(page.locator("#modal")).toBeVisible();
  await expect(page.locator("#modal-body")).toContainText("已完成材料整理，等待开庭。");
  const firstProgress = page.locator("[data-progress-entry]").first();
  await firstProgress.getByRole("button", { name: "修改", exact: true }).click();
  await firstProgress.locator("textarea").fill("进展已修改：等待开庭。");
  await firstProgress.getByRole("button", { name: "保存修改", exact: true }).click();
  await expect(page.locator("#modal-body")).toContainText("进展已修改：等待开庭。");
  await page.locator("#progress-create-form textarea").fill("待删除的测试进展");
  await page.getByRole("button", { name: "保存进展", exact: true }).click();
  await expect(page.locator("#modal-body")).toContainText("待删除的测试进展");
  page.once("dialog", (dialog) => dialog.accept());
  await page.locator("[data-progress-entry]").filter({ hasText: "待删除的测试进展" })
    .getByRole("button", { name: "删除", exact: true }).click();
  await expect(page.locator("#modal-body")).not.toContainText("待删除的测试进展");
  await page.getByRole("button", { name: "关闭", exact: true }).last().click();
  const savedProgress = (await request(page, "workspace")).cases.find(
    (c) => c.case_no === "MAC-001",
  );
  assert.equal(
    savedProgress.progress.at(-1).text,
    "进展已修改：等待开庭。",
  );
  await expect(page.locator("#case-table")).toContainText(
    new Date(savedProgress.progress.at(-1).at).toLocaleDateString("zh-CN"),
  );
  await expect(page.locator("#case-table")).toContainText("进展已修改：等待开庭。");
  await page.getByRole("button", { name: "待开票", exact: true }).click();
  await page.locator("[name=amount]").fill("5000");
  await page.locator("[name=note]").fill("第二期费用待开票");
  await page.getByRole("button", { name: "标记待开票", exact: true }).click();
  await expect(page.locator("#modal")).not.toBeVisible();
  await page.locator("[data-stage]").selectOption("一审");
  await expect(page.locator("[data-stage]")).toBeEnabled();
  await page.getByRole("button", { name: "＋ 新建案件", exact: true }).click();
  await page.locator("[name=track]").selectOption("advisory");
  await page.locator("[name=case_no]").fill("AD-001");
  await page.locator("[name=client]").fill("顾问测试客户");
  await page.locator("[name=service_start]").fill("2026-01-01");
  await page.locator("[name=service_end]").fill("2026-12-31");
  await page.locator("[name=contract_amount]").fill("12000");
  await page.getByRole("button", { name: "保存案件", exact: true }).click();
  await expect(page.locator("#modal")).not.toBeVisible();
  await page.getByRole("button", { name: "续签", exact: true }).click();
  await expect(page.locator("[name=service_start]")).toHaveValue("2027-01-01");
  await expect(page.locator("[name=service_end]")).toHaveValue("2027-12-31");
  await page.getByRole("button", { name: "创建续签案件", exact: true }).click();
  await expect(page.locator("#modal")).not.toBeVisible();
  await expect(page.locator("#case-table")).toContainText("AD-001-续签");
  // Drive the shipped template, XLSX writer, file chooser, preview and import path.
  await page.getByRole("button", { name: "导入台账", exact: true }).click();
  let before = await downloadCount();
  await page.locator("[data-action=template][data-track=project]").click();
  const template = await waitDownload(before);
  assert(template.endsWith(".xlsx"));
  const readHeaders = async (filename) =>
    page.evaluate(
      (bytes) => {
        const wb = XLSX.read(new Uint8Array(bytes), { type: "array" });
        return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {
          header: 1,
        })[0];
      },
      Array.from(fs.readFileSync(filename)),
    );
  assert((await readHeaders(template)).includes("开票未付金额"));
  for (const track of ["advisory", "litigation"]) {
    const count = await downloadCount();
    await page
      .locator("[data-action=template][data-track=" + track + "]")
      .click();
    const filename = await waitDownload(count);
    assert((await readHeaders(filename)).includes("开票未付金额"));
  }
  const importPath = path.join(workspace, "sample.xlsx");
  const binary = await page.evaluate(() => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        [
          "类型",
          "内部案号",
          "项目名称",
          "客户",
          "对方当事人",
          "签约律师费",
          "收款金额",
        ],
        [
          "专项",
          "PROJECT-1",
          "专项测试项目",
          "专项客户",
          "对方公司",
          3000,
          500,
        ],
      ]),
      "专项案件",
    );
    return Array.from(
      new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" })),
    );
  });
  fs.writeFileSync(importPath, Buffer.from(binary));
  // Programmatic file selection exercises the same input used by the native chooser.
  const chooserPromise = page.waitForEvent("filechooser");
  await page.locator("[data-action=choose-import][data-track=project]").click();
  const chooser = await chooserPromise;
  await chooser.setFiles(importPath);
  await expect(
    page.getByRole("button", { name: "确认导入", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "确认导入", exact: true }).click();
  await expect(page.locator("#case-table")).toContainText("PROJECT-1");
  await page.locator("#filter-q").fill("MAC-001");
  before = await downloadCount();
  await page.getByRole("button", { name: "导出当前筛选", exact: true }).click();
  const exportPath = await waitDownload(before);
  const exported = await page.evaluate(
    (bytes) => {
      const wb = XLSX.read(new Uint8Array(bytes), { type: "array" });
      return wb.SheetNames.flatMap((n) =>
        XLSX.utils.sheet_to_json(wb.Sheets[n]),
      );
    },
    Array.from(fs.readFileSync(exportPath)),
  );
  assert.equal(exported.length, 1);
  assert.equal(exported[0]["未付金额"], 7000.25);
  assert.equal(exported[0]["内部案号"], "MAC-001");
  assert.equal(exported[0]["开票未付金额"], 3250.05);
  assert.equal(exported[0]["开票未付金额计算方式"], "手填");
  const macCase = (await request(page, "workspace")).cases.find((c) => c.case_no === "MAC-001");
  assert.equal(macCase.subject_amount, 0.08);
  const reimportLedger = async (filename) => {
    // Import intentionally reads only the first sheet. Put the exported data
    // sheet first, preserving its cells and the new calculation-mode columns.
    const reordered = await page.evaluate((bytes) => {
      const wb = XLSX.read(new Uint8Array(bytes), { type: "array" });
      wb.SheetNames.sort((a, b) =>
        XLSX.utils.sheet_to_json(wb.Sheets[b]).length - XLSX.utils.sheet_to_json(wb.Sheets[a]).length);
      return Array.from(new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" })));
    }, Array.from(fs.readFileSync(filename)));
    const inputPath = path.join(workspace, "roundtrip.xlsx");
    fs.writeFileSync(inputPath, Buffer.from(reordered));
    await page.getByRole("button", { name: "导入台账", exact: true }).click();
    const selection = page.waitForEvent("filechooser");
    await page.locator("[data-action=choose-import][data-track=litigation]").click();
    await (await selection).setFiles(inputPath);
    await page.getByRole("button", { name: "确认导入", exact: true }).click();
    await expect(page.locator("#modal")).not.toBeVisible();
    assert.equal((await request(page, "workspace")).cases.length, 4);
    return (await request(page, "cases/" + macCase.id)).case;
  };
  assert.equal((await reimportLedger(exportPath)).invoiced_unpaid, 3250.05);
  assert.equal((await request(page, "cases/" + macCase.id, "PUT", { invoiced_unpaid: "" })).status, 200);
  await page.locator("#filter-q").fill("MAC-001");
  before = await downloadCount();
  await page.getByRole("button", { name: "导出当前筛选", exact: true }).click();
  const automaticExport = await waitDownload(before);
  const automaticCase = await reimportLedger(automaticExport);
  assert.equal(automaticCase.invoiced_unpaid, null);
  assert.equal((await request(page, "cases/" + macCase.id + "/collections", "POST", {
    amount: 50, date: "2026-10-31",
  })).status, 200);
  const afterReceipt = (await request(page, "cases/" + macCase.id)).case;
  assert.equal(afterReceipt.fee_summary.invoiced_unpaid,
    Math.max(0, Math.round((automaticCase.fee_summary.invoiced_unpaid - 50) * 100) / 100));
  assert.equal((await request(page,
    "cases/" + macCase.id + "/collections/" + afterReceipt.collections.at(-1).id, "DELETE", {})).status, 200);
  assert.equal((await request(page, "cases/" + macCase.id, "PUT", { invoiced_unpaid: 3250.05 })).status, 200);
  await page.getByRole("button", { name: "重置", exact: true }).click();
  await page.screenshot({
    path: path.join(workspace, "案件台账.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "工作台", exact: true }).click();
  await expect(page.getByRole("heading", { name: "按业务类型" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "承办律师费用统计" })).toBeVisible();
  await expect(page.locator("#lawyer-fee-stats .fa-dir-strip")).toBeVisible();
  await page.locator("#lawyer-fee-stats").getByRole("button", { name: "分配律师费", exact: true }).click();
  await expect(page.getByRole("heading", { name: "分配律师费" })).toBeVisible();
  await page.locator("#fa-case-options label").filter({hasText:"MAC-001"}).locator("input").check();
  await page.locator("[data-fa-name]").fill("合作律师甲");
  await page.locator("[data-fa-value]").fill("30");
  await page.getByRole("button", { name: "预览分配", exact: true }).click();
  await expect(page.locator("#fa-preview")).toContainText("本次分配预览");
  await expect(page.locator("#fa-preview")).toContainText("分出");
  await page.getByRole("button", { name: "保存分配", exact: true }).click();
  await expect(page.locator("#modal")).not.toBeVisible();
  await expect(page.locator("#lawyer-fee-stats")).toContainText("合作律师甲");
  await page.locator("#lawyer-fee-stats").getByRole("button", { name: "分配律师费", exact: true }).click();
  await page.locator('input[name="fa_direction"][value="inbound"]').check();
  await page.locator("#fa-case-options label").filter({hasText:"MAC-001"}).locator("input").check();
  await page.locator('input[name="fa_from_lawyer"]').fill("来源律师乙");
  await page.locator('select[name="fa_in_kind"]').selectOption("rate");
  await page.locator('input[name="fa_in_value"]').fill("20");
  await page.getByRole("button", { name: "预览分配", exact: true }).click();
  await expect(page.locator("#fa-preview")).toContainText("分入");
  await page.getByRole("button", { name: "保存分配", exact: true }).click();
  await expect(page.locator("#modal")).not.toBeVisible();
  await expect(page.locator("#lawyer-fee-stats")).toContainText("来源律师乙");
  await page.locator("#lawyer-fee-stats").getByRole("button", { name: "分配记录", exact: true }).click();
  await expect(page.locator("#fa-history-tbody")).toContainText("合作律师甲");
  await expect(page.locator("#fa-history-tbody")).toContainText("来源律师乙");
  await page.locator('[data-fa-dir="inbound"]').click();
  await expect(page.locator("#fa-history-tbody")).toContainText("来源律师乙");
  await expect(page.locator("#fa-history-tbody")).not.toContainText("合作律师甲");
  await page.locator('[data-fa-dir=""]').click();
  const beforeAllocExport = await downloadCount();
  await page.locator("#fa-history-export").click();
  const allocationFile = await waitDownload(beforeAllocExport);
  const allocationRows = await page.evaluate(bytes => {
    const wb = XLSX.read(new Uint8Array(bytes));
    return XLSX.utils.sheet_to_json(wb.Sheets["分配记录"]);
  }, Array.from(fs.readFileSync(allocationFile)));
  assert.deepEqual(Object.fromEntries(allocationRows.map(r => [r["方向"],r["分配金额（元）"]])), {分入:400.05,分出:600.08});
  await expect(page.locator('.fa-dir-card[data-dir=""] strong')).toContainText("-200.03");
  await page.locator("#close-modal").click();
  await expect(page.locator("#modal")).not.toBeVisible();
  await page.screenshot({
    path: path.join(workspace, "费用统计.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "设置与备份", exact: true }).click();
  await expect(page.locator("#software-updates")).toContainText("每 48 小时自动检查新版本");
  await expect(page.locator("body")).toContainText("每 48 小时自动备份一次");
  await expect(page.locator("body")).toContainText("本机备份合计保留最近 5 份");
  const backupPolicy = await request(page, "backups");
  assert.equal(backupPolicy.retention, 5);
  assert.equal(backupPolicy.automatic_interval_hours, 48);
  assert(backupPolicy.backups.length <= 5);
  await expect(page.getByText("私有版本访问", { exact: true })).toHaveCount(0);
  await expect(page.locator("[data-update=access], [data-update=clear-access]")).toHaveCount(0);
  await expect(page.locator("[name=dashboard_motto]")).toHaveValue("");
  await expect(page.locator("[name=dashboard_motto]")).toHaveAttribute("placeholder", dailyMotto());
  assert.equal((await request(page, "workspace")).preferences.custom_motto, "");
  assert.deepEqual(await page.evaluate(() => ({
    setAccess: typeof window.hengzhang.setUpdateAccess,
    clearAccess: typeof window.hengzhang.clearUpdateAccess,
  })), { setAccess: "undefined", clearAccess: "undefined" });
  await page.locator("[name=dashboard_motto]").fill("以法为业，守护公正。");
  await page.getByRole("button", { name: "保存格言", exact: true }).click();
  await page.getByRole("button", { name: "工作台", exact: true }).click();
  await expect(
    page.locator(".daily-note").filter({ hasText: "以法为业，守护公正。" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "设置与备份", exact: true }).click();
  await expect(page.locator("[data-homepage]")).toHaveAttribute(
    "href",
    "https://aifalv.vip/",
  );
  await expect(page.locator("#content")).toContainText(APP_VERSION);
  await application.evaluate(({ shell }) => {
    globalThis.realOpenExternal = shell.openExternal;
    globalThis.homepageCalls = [];
    shell.openExternal = async (url) => {
      globalThis.homepageCalls.push(url);
    };
  });
  await page.getByRole("link", { name: "潘松律师", exact: true }).click();
  await expect
    .poll(() => application.evaluate(() => globalThis.homepageCalls))
    .toEqual(["https://aifalv.vip/"]);
  await application.evaluate(({ shell }) => {
    shell.openExternal = globalThis.realOpenExternal;
  });
  before = await downloadCount();
  await page.getByRole("button", { name: "导出备份", exact: true }).click();
  const backupPath = await waitDownload(before),
    backup = JSON.parse(fs.readFileSync(backupPath, "utf8"));
  assert.equal(backup.data.cases.length, 4);
  const c = backup.data.cases.find((c) => c.case_no === "MAC-001");
  assert.equal(c.collections.length, 2);
  assert.equal(c.progress.length, 1);
  assert.equal(c.collected_amount, 3000.25);
  assert.equal(c.case_stage, "一审");
  assert.equal(c.invoiced_unpaid, 3250.05);
  await request(page, "cases/" + c.id, "DELETE", {});
  await page.locator("#backup-file").setInputFiles(backupPath);
  await expect(
    page.getByRole("button", { name: "确认恢复并替换当前数据", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "确认恢复并替换当前数据", exact: true })
    .click();
  await expect(page.locator("#modal")).not.toBeVisible();
  const restored = await request(page, "workspace");
  assert.equal(restored.cases.length, 4);
  assert.equal(
    restored.cases.find((x) => x.id === c.id).progress[0].text,
    "进展已修改：等待开庭。",
  );
  await page.screenshot({
    path: path.join(workspace, "备份恢复.png"),
    fullPage: true,
  });
  await closeApplication();
  application = null;
  page = await launch("以法为业，守护公正。");
  const restarted = await request(page, "workspace");
  assert.equal(restarted.cases.length, 4);
  assert.equal(
    restarted.cases.find((x) => x.id === c.id).collected_amount,
    3000.25,
  );
  assert.equal(
    restarted.cases.find((x) => x.id === c.id).fee_summary.invoiced_unpaid,
    3250.05,
  );
  await page.getByRole("button", { name: "设置与备份", exact: true }).click();
  await expect(page.locator("[name=dashboard_motto]")).toHaveValue(
    "以法为业，守护公正。",
  );
  await page.getByRole("button", { name: "恢复默认", exact: true }).click();
  await page.getByRole("button", { name: "工作台", exact: true }).click();
  await expect(
    page.locator(".daily-note").filter({ hasText: dailyMotto() }),
  ).toBeVisible();
  // Exercise native IPC and update rendering without creating a fake GitHub release.
  await page.getByRole("button", { name: "设置与备份", exact: true }).click();
  await application.evaluate(({ net, shell }) => {
    const payload = "hengzhang-dmg-9.9.9";
    globalThis.updateRealFetch = net.fetch;
    globalThis.updateRealShell = shell.openExternal;
    globalThis.updateRealOpenPath = shell.openPath;
    globalThis.updateDownloadCalls = [];
    globalThis.updateInstallerPaths = [];
    globalThis.updateRequests = [];
    shell.openExternal = async (url) => {
      globalThis.updateDownloadCalls.push(url);
    };
    shell.openPath = async (targetPath) => {
      if (String(targetPath).endsWith(".dmg")) {
        globalThis.updateInstallerPaths.push(targetPath);
        return "";
      }
      return globalThis.updateRealOpenPath(targetPath);
    };
    net.fetch = async (url, options) => {
      globalThis.updateRequests.push({
        url,
        credentials: options.credentials,
        hasBody: !!options.body,
      });
      if (String(url).endsWith("/Hengzhang-9.9.9-universal.dmg")) {
        return new Response(payload, {
          status: 200,
          headers: { "content-length": String(payload.length) },
        });
      }
      return new Response(
        JSON.stringify({
          tag_name: "v9.9.9",
          draft: false,
          prerelease: false,
          body: "更新提醒测试：<img src=x onerror=alert(1)>",
          published_at: "2026-10-31T03:00:00Z",
          assets: [
            {
              name: "Hengzhang-9.9.9-universal.dmg",
              state: "uploaded",
              size: payload.length,
              digest:
                "sha256:91129bd4172ac8d43c3f1de4628dd9ece170fe0c919c8e7401b7929cc8f415f7",
              browser_download_url:
                "https://github.com/pansong-law/hengzhang-open/releases/download/v9.9.9/Hengzhang-9.9.9-universal.dmg",
            },
          ],
        }),
        { status: 200 },
      );
    };
  });
  await page.locator("[data-update=check]").click();
  await expect(
    page.getByRole("heading", { name: "发现新版本 9.9.9" }),
  ).toBeVisible();
  await expect(page.locator(".update-notes")).toContainText("<img");
  await expect(page.locator(".update-notes img")).toHaveCount(0);
  await page.locator("[data-update=release-page]").click();
  await expect
    .poll(() => application.evaluate(() => globalThis.updateDownloadCalls))
    .toEqual([
      "https://github.com/pansong-law/hengzhang-open/releases/tag/v9.9.9",
    ]);
  await page.locator("[data-update=later]").click();
  await expect(page.locator("#update-banner")).toBeVisible();
  await page.locator("[data-update=dismiss]").click();
  await expect(page.locator("#update-banner")).not.toBeVisible();
  await page.locator("#software-updates [data-update=details]").click();
  await page.locator("#modal [data-update=download]").click();
  await expect(page.locator("#modal [data-update=install]")).toBeVisible();
  await page.locator("#modal [data-update=install]").click();
  await expect
    .poll(() => application.evaluate(() => globalThis.updateInstallerPaths.length))
    .toBe(1);
  await page.locator("[data-update=later]").click();
  await page.locator("#automatic-updates").uncheck();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.hengzhang.updateStatus().then((s) => s.automatic),
      ),
    )
    .toBe(false);
  await page.getByRole("button", { name: "案件台账", exact: true }).click();
  await page.getByRole("button", { name: "＋ 新建案件", exact: true }).click();
  await expect(page.locator("#contract-ai-pick")).toBeVisible();
  await expect(page.locator("#contract-ai-text-toggle")).toBeVisible();
  await page.locator("#contract-ai-text-toggle").click();
  await expect(page.locator("#contract-ai-text")).toBeVisible();
  await expect(page.locator("#contract-ai-parse-text")).toBeVisible();
  await page.locator("[name=client]").fill("未保存的输入");
  await page.evaluate(() => window.hengzhang.checkUpdates());
  await application.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.send("hengzhang:show-updates"),
  );
  await expect(page.locator("[name=client]")).toHaveValue("未保存的输入");
  await expect(
    page.getByRole("heading", { name: "新建案件", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await request(page,"ai/config","PUT",{provider:"siliconflow",model:"Qwen/Qwen3-8B",api_key:"synthetic-test-key-only"});
  await page.reload();
  await page.getByRole("button", { name:"案件台账", exact:true }).click();
  await page.getByRole("button", { name:"＋ 新建案件", exact:true }).click();
  await page.locator('[name=track]').selectOption('litigation');
  await page.locator('[name=client]').fill('人工填写客户');
  const extraction = '**/api/cases/extract-contract';
  await page.route(extraction, route=>route.fulfill({json:{extracted:{track:'litigation',client:'虚构客户甲',subject_amount:12345.67,case_stage:'一审',contract_amount:5000,evidence:{client:'委托方：虚构客户甲',subject_amount:'诉讼标的额：12345.67元',contract_amount:'固定律师费5000元'}},document:{format:'text'}}}));
  await page.locator('#contract-ai-text-toggle').click();
  await page.locator('#contract-ai-text').fill('委托方：虚构客户甲。诉讼标的额：12345.67元。固定律师费5000元。');
  await page.locator('#contract-ai-parse-text').click();
  await expect(page.locator('#contract-ai-review')).toContainText('原文：诉讼标的额：12345.67元');
  await expect(page.locator('[name=subject_amount]')).toHaveValue('');
  await page.locator('[data-ai-apply]').click();
  await expect(page.locator('[name=client]')).toHaveValue('人工填写客户');
  await expect(page.locator('[name=subject_amount]')).toHaveValue('12345.67');
  await expect(page.locator('[name=contract_amount]')).toHaveValue('5000');
  await expect(page.locator('[name=case_stage]')).toHaveValue('');
  await page.unroute(extraction);
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await application.evaluate(({ net }) => {
    net.fetch = async () => {
      throw Error("offline");
    };
  });
  await page.evaluate(() => window.hengzhang.checkUpdates());
  assert.equal(
    (await page.evaluate(() => window.hengzhang.updateStatus())).status,
    "error",
  );
  assert.equal((await request(page, "workspace")).cases.length, 4);
  await page.getByRole("button", { name: "设置与备份", exact: true }).click();
  await expect(page.locator("#ai-settings-panel")).toBeVisible();
  await page.locator("#ai-settings-panel [data-ai-primary-key-link]").click();
  await expect
    .poll(() => application.evaluate(() => globalThis.updateDownloadCalls))
    .toContain("https://cloud.siliconflow.cn/account/ak");
  // Verify in-app Quick Links panel: 6 public presets, add custom URL, drag reorder, and openExternal
  await page.keyboard.press("Meta+k");
  await expect(page.locator("#quick-links-backdrop")).toBeVisible();
  await expect(page.locator(".ql-card")).toHaveCount(6);
  await page.locator("#ql-open-add").click();
  await page.locator("#ql-form-title").fill("桌面测试常用网");
  await page.locator("#ql-form-url").fill("https://law.example.org/");
  const savedLink = page.waitForResponse((r) => r.url().endsWith("/api/quick-links") && r.request().method() === "POST");
  await page.locator("#ql-form-submit").click();
  assert.equal((await savedLink).status(), 200);
  await expect(page.locator(".ql-card")).toHaveCount(7);
  const qlBox0 = await page.locator(".ql-card").nth(0).boundingBox();
  const qlBox2 = await page.locator(".ql-card").nth(2).boundingBox();
  const qlId2 = await page.locator(".ql-card").nth(2).getAttribute("data-ql-id");
  await page.mouse.move(qlBox2.x + qlBox2.width / 2, qlBox2.y + qlBox2.height / 2);
  await page.mouse.down();
  await page.mouse.move(qlBox2.x + qlBox2.width / 2 - 20, qlBox2.y + qlBox2.height / 2 - 20, { steps: 4 });
  await page.mouse.move(qlBox0.x + qlBox0.width / 2, qlBox0.y + qlBox0.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(page.locator(".ql-card").nth(0)).toHaveAttribute("data-ql-id", qlId2);
  await expect(page.locator("#ql-reset-order")).toBeVisible();
  await page.locator(".ql-card").nth(0).click();
  await expect(page.locator("#quick-links-backdrop")).not.toBeVisible();
  await expect
    .poll(() => application.evaluate(() => globalThis.updateDownloadCalls))
    .toContain("https://rmfyalk.court.gov.cn/");
  // Verify in-app Legal Calc overlay (10 built-ins incl. VAT, liquidated damages, limitation, AI-first editor, isolated sandbox under strict CSP)
  const cspErrors = [];
  page.on("console", (m) => {
    if (m.type() === "error") cspErrors.push(m.text());
  });
  await page.keyboard.press("Meta+Shift+k");
  await expect(page.locator("#legal-calc-backdrop")).toBeVisible();
  await expect(page.locator(".lc-card")).toHaveCount(10);
  await page.locator('.lc-card[data-tool="vat"]').click();
  await page.locator('.lc-form input[name="gross"]').fill("106000");
  await expect(page.locator(".lc-result")).toContainText("100,000.00 元");
  await page.locator('.lc-form input[name="withSur"]').check();
  await expect(page.locator(".lc-result")).toContainText("720.00 元");
  await page.locator('label:has(input[name="vmode"][value="fromNet"])').click();
  await page.locator('.lc-form select[name="ratePreset"]').selectOption("13");
  await page.locator('.lc-form input[name="net"]').fill("100000");
  await expect(page.locator(".lc-result")).toContainText("113,000.00 元");
  await page.locator('label:has(input[name="vmode"][value="payable"])').click();
  await page.locator('.lc-form input[name="outAmt"]').fill("1060000");
  await page.locator('.lc-form input[name="inAmt"]').fill("113000");
  await expect(page.locator(".lc-result")).toContainText("47,000.00 元");
  await page.route("**/api/legal-calc/ai-generate", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        model: "mock-local-ai",
        tool: {
          title: "AI股权个税速算",
          desc: "由单机版 AI 生成的股权转让个税测算",
          scope_note: "20% 财产转让所得",
          icon: "tax",
          accent: "emerald",
          mode: "formula",
          schema: {
            fields: [
              { key: "income", label: "转让收入", type: "number", unit: "元", default: "1000000" },
              { key: "cost", label: "股权原值", type: "number", unit: "元", default: "400000" },
            ],
            outputs: [
              { key: "tax", label: "应纳个税", expr: "max(0, income - cost) * 0.2", format: "money", headline: true, strong: true },
            ],
            notes: ["个人所得税法"],
          },
        },
      }),
    });
  });
  await page.locator("#lc-new-btn").click();
  await expect(page.locator("#ed-vis")).toHaveCount(0);
  assert.equal(await page.locator("#ed-advanced-details").evaluate((el) => el.open), false);
  await page.locator(".lc-ai-chip").nth(1).click();
  await page.locator("#ed-ai-gen-btn").click();
  await expect(page.locator("#ed-ai-meta")).toBeVisible();
  await expect(page.locator("#ed-prev-res")).toContainText("120,000.00 元");
  await page.locator("#ed-save-btn").click();
  await expect(page.locator(".lc-scope-banner")).toBeVisible();
  // Verify isolated sandbox iframe loads and calculates cleanly under strict CSP
  await page.locator("#lc-new-btn").click();
  await page.locator("#ed-title").fill("单机沙盒测算");
  await page.locator("#ed-advanced-details > summary").click();
  await page.locator('input[name="ed_mode"][value="sandbox"]').check({ force: true });
  await page.locator("#ed-save-btn").click();
  const lcFrameEl = page.locator("iframe.lc-sandbox-frame");
  await expect(lcFrameEl).toBeVisible();
  assert.equal(await lcFrameEl.getAttribute("sandbox"), "allow-scripts");
  await expect(page.frameLocator("iframe.lc-sandbox-frame").locator("#out")).toContainText("1,020,000.00 元");
  await page.unroute("**/api/legal-calc/ai-generate");
  await page.locator("#lc-close").click();
  await expect(page.locator("#legal-calc-backdrop")).not.toBeVisible();
  assert.deepEqual(cspErrors, []);
  // Verify combined ledger template download and mixed-track combined import via UI
  await page.getByRole("button", { name: "案件台账", exact: true }).click();
  await page.getByRole("button", { name: "导入台账", exact: true }).click();
  const beforeCombined = await downloadCount();
  await page.locator("[data-action=download-combined]").click();
  const combinedFile = await waitDownload(beforeCombined);
  const combinedHeaders = await readHeaders(combinedFile);
  assert.equal(combinedHeaders.length, 26);
  assert(combinedHeaders.includes("服务期限（仅顾问）"));
  assert(combinedHeaders.includes("服务阶段（仅诉讼）"));
  assert(combinedHeaders.includes("开票未付金额"));
  const combinedImportPath = path.join(workspace, "combined-import.xlsx");
  const combinedBin = await page.evaluate(() => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ["类型", "内部案号", "客户", "服务期限（仅顾问）", "原告（仅诉讼）", "被告（仅诉讼）", "案由（仅诉讼）", "服务阶段（仅诉讼）", "签约律师费"],
        ["顾问", "COMB-UI-1", "综合顾问甲", "2026-01-01 至 2026-12-31", "", "", "", "", 36000],
        ["诉讼", "COMB-UI-2", "综合原告乙", "", "综合原告乙", "综合被告丙", "合同纠纷", "一审,二审", 50000],
      ]),
      "综合案件",
    );
    return Array.from(new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" })));
  });
  fs.writeFileSync(combinedImportPath, Buffer.from(combinedBin));
  const combinedChooser = page.waitForEvent("filechooser");
  await page.locator("[data-action=choose-import][data-track=combined]").click();
  await (await combinedChooser).setFiles(combinedImportPath);
  await expect(page.locator("#modal-body")).toContainText("涉及业务线");
  await page.getByRole("button", { name: "确认导入", exact: true }).click();
  await expect(page.locator("#case-table")).toContainText("COMB-UI-1");
  await expect(page.locator("#case-table")).toContainText("COMB-UI-2");
  await page.screenshot({
    path: path.join(workspace, "软件更新.png"),
    fullPage: true,
  });
  const updateRequests = await application.evaluate(
    () => globalThis.updateRequests,
  );
  assert(updateRequests.length > 0);
  assert(
    updateRequests.every(
      (r) =>
        (r.url.startsWith(
          "https://api.github.com/repos/pansong-law/hengzhang-open/",
        ) ||
          r.url.startsWith(
            "https://github.com/pansong-law/hengzhang-open/releases/download/",
          )) &&
        r.credentials === "omit" &&
        !r.hasBody,
    ),
  );
  await application.evaluate(({ net, shell }) => {
    net.fetch = globalThis.updateRealFetch;
    shell.openExternal = globalThis.updateRealShell;
    shell.openPath = globalThis.updateRealOpenPath;
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: executable ? "packaged" : "development",
        cases: 4,
        downloads: fs.readdirSync(downloads),
        screenshots: workspace,
        security,
        external_requests: external,
        page_errors: errors,
      },
      null,
      2,
    ),
  );
} finally {
  if (application) await closeApplication();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
