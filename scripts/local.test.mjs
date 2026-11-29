import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createLocalApp } from "../server.js";
import { LocalStore, backupDocument, readBackup, BACKUP_INTERVAL, BACKUP_RETENTION } from "../lib/store.js";
import { prepareCase, caseFinance } from "../lib/case-model.js";
import { advisoryRenewalDraft } from "../lib/advisory-renewal.js";
import { CASE_LEDGER_FIELDS } from "../lib/case-ledger-fields.js";
import { dailyMotto } from "../lib/daily-motto.js";

test("offline daily motto follows local calendar days and matches the public version", () => {
  assert.equal(dailyMotto(new Date(2026, 10, 2)), "日子不必匆忙，热爱自有回声。");
  assert.equal(dailyMotto(new Date(2026, 10, 2, 23, 59)), dailyMotto(new Date(2026, 10, 2, 0, 1)));
  assert.notEqual(dailyMotto(new Date(2026, 10, 3)), dailyMotto(new Date(2026, 10, 2)));
  assert.notEqual(dailyMotto(new Date(2027, 0, 1)), dailyMotto(new Date(2026, 11, 31)));
});

test("daily defaults never become user settings; saved and restored custom mottos win", async (t) => {
  const start = new Date(2026, 10, 2, 23, 59).getTime();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const s = await fixture();
  try {
    const initial = (await s.request("workspace")).preferences;
    assert.equal(initial.dashboard_motto, "日子不必匆忙，热爱自有回声。");
    assert.equal(initial.custom_motto, "");
    const original = fs.readFileSync(s.app.store.file, "utf8");
    t.mock.timers.setTime(new Date(2026, 10, 3, 0, 1).getTime());
    const next = (await s.request("preferences")).preferences;
    assert.notEqual(next.default_motto, initial.default_motto);
    assert.equal(next.motto_date, "2026-11-03");
    assert.equal(fs.readFileSync(s.app.store.file, "utf8"), original);
    for (const custom of ["以法为业，守护公正。", "热爱法律，笃行正义。"]) {
      const saved = await s.request("preferences", "PUT", { dashboard_motto: custom });
      assert.equal(saved.preferences.dashboard_motto, custom);
      assert.equal(saved.preferences.custom_motto, custom);
      t.mock.timers.setTime(Date.now() + 86400000);
      assert.equal((await s.request("preferences")).preferences.dashboard_motto, custom);
      const backup = backupDocument(s.app.store.db);
      await s.restart();
      assert.equal((await s.request("workspace")).preferences.dashboard_motto, custom);
      await s.request("preferences", "PUT", { dashboard_motto: "" });
      assert.equal(s.app.store.db.meta.dashboard_motto, undefined);
      s.app.store.restore(backup);
      assert.equal((await s.request("preferences")).preferences.custom_motto, custom);
    }
    const cleared = await s.request("preferences", "PUT", { dashboard_motto: "   " });
    assert.equal(cleared.preferences.dashboard_motto, dailyMotto());
    assert.equal(cleared.preferences.custom_motto, "");
    assert.equal(s.app.store.db.meta.dashboard_motto, undefined);
  } finally {
    t.mock.timers.reset();
    await s.close();
  }
});

test("midnight refresh keeps forms intact and discards a reply older than a custom save", async () => {
  const source = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const entry = source.slice(source.indexOf("let mottoFlight = null;"), source.indexOf("async function refresh()"));
  const heading = { textContent: "昨天" }, date = { textContent: "" };
  let finish, calls = 0;
  const context = vm.createContext({
    data: { preferences: { motto_date: "2026-11-02" } }, view: "dash",
    document: { visibilityState: "visible" }, today: () => "2026-11-03",
    $: (selector) => selector.endsWith("daily-note") ? heading : date,
    api: () => { calls++; return new Promise((resolve) => { finish = resolve; }); },
  });
  vm.runInContext(entry, context);
  const pending = context.refreshDailyMotto();
  const duplicate = context.refreshDailyMotto();
  assert.equal(calls, 1);
  context.data.preferences = { dashboard_motto: "刚保存的内容", motto_date: "2026-11-03" };
  finish({ preferences: { dashboard_motto: "旧响应", motto_date: "2026-11-03" } });
  await Promise.all([pending, duplicate]);
  assert.equal(context.data.preferences.dashboard_motto, "刚保存的内容");
  assert.equal(heading.textContent, "昨天");
  context.data.preferences.motto_date = "2026-11-02";
  const updated = context.refreshDailyMotto();
  finish({ preferences: { dashboard_motto: "今天", motto_date: "2026-11-03" } });
  await updated;
  assert.equal(heading.textContent, "今天");
  assert.equal(date.textContent, "2026 / 11 / 03");
  context.view = "settings";
  context.data.preferences.motto_date = "2026-11-02";
  let formTouches = 0;
  const compact = {};
  context.$ = (selector) => { if (selector === "#module-motto") return compact; formTouches++; return null; };
  const inSettings = context.refreshDailyMotto();
  finish({ preferences: { dashboard_motto: "设置中的新一天", motto_date: "2026-11-03" } });
  await inSettings;
  assert.equal(context.data.preferences.dashboard_motto, "设置中的新一天");
  assert.equal(heading.textContent, "今天");
  assert.equal(formTouches, 0);
  assert.equal(compact.textContent, "设置中的新一天");
});

for (const operation of ["receipt", "restore"])
  for (const failure of ["open", "fsync", "close"])
    test("post-rename directory " + failure + " failure during " + operation + " pauses writes", async (t) => {
      const s = await fixture();
      try {
        const c = (await s.request("cases", "POST", {
          case_no: "IO-1", collected_amount: 0,
        })).case;
        const restored = structuredClone(s.app.store.db);
        restored.meta.dashboard_motto = "恢复后的格言";
        const document = backupDocument(restored);
        const preview = operation === "restore"
          ? await s.request("backups/preview", "POST", { backup: document })
          : null;
        const original = { open: fs.openSync, fsync: fs.fsyncSync, close: fs.closeSync };
        const directoryInode = fs.statSync(s.dir).ino;
        let injected = false;
        const isDirectory = (fd) => {
          const stat = fs.fstatSync(fd);
          return stat.isDirectory() && stat.ino === directoryInode;
        };
        const ioError = () => Object.assign(new Error("injected I/O failure"), { code: "EIO" });
        if (failure === "open") t.mock.method(fs, "openSync", (file, ...args) => {
          if (!injected && file === s.dir) { injected = true; throw ioError(); }
          return original.open(file, ...args);
        });
        if (failure === "fsync") t.mock.method(fs, "fsyncSync", (fd) => {
          if (!injected && isDirectory(fd)) { injected = true; throw ioError(); }
          return original.fsync(fd);
        });
        if (failure === "close") t.mock.method(fs, "closeSync", (fd) => {
          if (!injected && isDirectory(fd)) {
            injected = true;
            original.close(fd);
            throw ioError();
          }
          return original.close(fd);
        });
        let result;
        try {
          result = operation === "receipt"
            ? await s.request("cases/" + c.id + "/collections", "POST", {
                amount: 100, date: "2026-10-31",
              })
            : await s.request("backups/restore", "POST", {
                backup: document, confirm: preview.checksum,
                current_checksum: preview.current_checksum,
              });
        } finally { t.mock.reset(); }
        assert(injected);
        assert.equal(result.status, 503);
        assert.match(result.error, /已写入文件.*持久性未能确认.*暂停/);
        const disk = JSON.parse(fs.readFileSync(s.app.store.file, "utf8"));
        assert.deepEqual(s.app.store.db, disk);
        if (operation === "receipt") {
          assert.equal(disk.cases[0].collected_amount, 100);
          assert.equal(disk.cases[0].collections.length, 1);
          assert.equal((await s.request("cases/" + c.id)).case.collected_amount, 100);
        } else assert.equal(disk.meta.dashboard_motto, "恢复后的格言");
        assert.equal((await s.request("preferences", "PUT", { dashboard_motto: "不得覆盖" })).status, 503);
        assert.equal((await s.request("cases/" + c.id + "/collections", "POST", {
          amount: 100, date: "2026-10-31",
        })).status, 503);
        assert.throws(() => s.app.store.restore(document), /暂停后续写入/);
        assert.throws(() => s.app.store.snapshot("manual"), /暂停后续写入/);
        assert.deepEqual(JSON.parse(fs.readFileSync(s.app.store.file, "utf8")), disk);
        await s.restart();
        assert.deepEqual(s.app.store.db, disk);
        assert.equal((await s.request("cases/" + c.id + "/collections", "POST", {
          amount: 50, date: "2026-10-31",
        })).status, 200);
        assert.equal((await s.request("cases/" + c.id)).case.collected_amount,
          operation === "receipt" ? 150 : 50);
      } finally { t.mock.reset(); await s.close(); }
    });

test("rename failure preserves old database and permits a later successful save", async (t) => {
  const s = await fixture();
  try {
    const c = (await s.request("cases", "POST", { collected_amount: 0 })).case;
    const before = structuredClone(s.app.store.db);
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from, to) => {
      if (to === s.app.store.file) throw Object.assign(new Error("I/O failure"), { code: "EIO" });
      return rename(from, to);
    });
    const result = await s.request("cases/" + c.id + "/collections", "POST", {
      amount: 100, date: "2026-10-31",
    });
    t.mock.reset();
    assert.equal(result.status, 500);
    assert.deepEqual(s.app.store.db, before);
    assert.deepEqual(JSON.parse(fs.readFileSync(s.app.store.file, "utf8")), before);
    assert(!fs.readdirSync(s.dir).some((n) => n.endsWith(".tmp")));
    assert.equal((await s.request("cases/" + c.id + "/collections", "POST", {
      amount: 100, date: "2026-10-31",
    })).status, 200);
    assert.equal((await s.request("cases/" + c.id)).case.collections.length, 1);
  } finally { t.mock.reset(); await s.close(); }
});

test("real XLSX round trips preserve automatic and manual amount modes for every case type", async () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(new URL("../public/vendor/xlsx.full.min.js", import.meta.url), "utf8"), context);
  const XLSX = context.XLSX;
  const s = await fixture();
  try {
    for (const track of ["litigation", "advisory", "project"]) {
      const ids = [];
      for (const mode of ["auto", "manual", "zero"]) {
        const c = (await s.request("cases", "POST", {
          track, case_no: track + "-" + mode,
          contract_amount: 1200, invoice_amount: 1000, collected_amount: 100,
          ...(mode === "manual" ? { unpaid: 750, invoiced_unpaid: 650 } : {}),
          ...(mode === "zero" ? { unpaid: 0, invoiced_unpaid: 0 } : {}),
        })).case;
        ids.push(c.id);
      }
      const exported = await s.request("cases/export-ledger", "POST", { ids });
      const sheet = exported.sheets.find((sheet) => sheet.track === track);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([sheet.headers, ...sheet.rows]), sheet.name);
      const binary = XLSX.write(wb, { type: "base64", bookType: "xlsx" });
      const read = XLSX.read(binary, { type: "base64" });
      const entries = XLSX.utils.sheet_to_json(read.Sheets[read.SheetNames[0]], { defval: "" });
      const aliases = Object.fromEntries(CASE_LEDGER_FIELDS[track].fields.map((f) => [f.label, f.key]));
      const rows = Array.from(entries, (entry) => Object.fromEntries(
        Object.entries(entry).map(([key, value]) => [aliases[key], value]),
      ));
      // Explicit auto mode also clears an existing manual override on merge.
      await s.request("cases/" + ids[0], "PUT", { unpaid: 10, invoiced_unpaid: 10 });
      const preview = await s.request("cases/import-preview", "POST", { rows });
      assert.equal(preview.status, 200);
      assert.equal((await s.request("cases/import", "POST", { rows, preview_id: preview.preview_id })).status, 200);
      for (const [index, id] of ids.entries()) {
        let c = (await s.request("cases/" + id)).case;
        assert.equal(c.unpaid, [null, 750, 0][index]);
        assert.equal(c.invoiced_unpaid, [null, 650, 0][index]);
        assert.equal((await s.request("cases/" + id + "/collections", "POST", {
          amount: 50, date: "2026-10-31",
        })).status, 200);
        c = (await s.request("cases/" + id)).case;
        assert.equal(c.fee_summary.invoiced_unpaid, [850, 650, 0][index]);
        // Receipt registration intentionally recalculates general unpaid.
        assert.equal(c.fee_summary.unpaid, 1050);
      }
      const newRows = rows.map((row) => ({ ...row, internal_no: row.internal_no + "-new" }));
      const p = await s.request("cases/import-preview", "POST", { rows: newRows });
      assert.equal(p.added, 3);
      assert.equal((await s.request("cases/import", "POST", { rows: newRows, preview_id: p.preview_id })).status, 200);
      for (const [index, row] of newRows.entries()) {
        const c = s.app.store.db.cases.find((c) => c.case_no === row.internal_no);
        assert.equal(c.invoiced_unpaid, [null, 650, 0][index]);
        assert.equal(c.unpaid, [null, 750, 0][index]);
      }
    }
    for (const row of [
      { invoiced_unpaid_mode: "错误", invoiced_unpaid: 100 },
      { invoiced_unpaid_mode: "手填", invoiced_unpaid: "" },
      { unpaid_mode: "手填", unpaid: "" },
    ]) assert.equal((await s.request("cases/import-preview", "POST", {
      rows: [{ track: "专项", internal_no: "INVALID", ...row }],
    })).status, 400);
    const legacy = [{ track: "专项", internal_no: "LEGACY", invoiced_unpaid: 123 }];
    const p = await s.request("cases/import-preview", "POST", { rows: legacy });
    assert.equal((await s.request("cases/import", "POST", { rows: legacy, preview_id: p.preview_id })).status, 200);
    assert.equal(s.app.store.db.cases.find((c) => c.case_no === "LEGACY").invoiced_unpaid, 123);
    await s.restart();
    assert.equal(s.app.store.db.cases.find((c) => c.case_no === "project-auto").invoiced_unpaid, null);
  } finally { await s.close(); }
});
async function fixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hengzhang-test-"));
  let app = createLocalApp({ dataDir: dir, ...options }),
    origin = await app.start();
  let cookie = (await fetch(origin + "/")).headers
    .get("set-cookie")
    .split(";")[0];
  const request = async (p, method = "GET", body, extra = {}) => {
    const r = await fetch(origin + "/api/" + p, {
      method,
      headers: {
        cookie,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...extra,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, ...(await r.json()) };
  };
  return {
    dir,
    request,
    get app() {
      return app;
    },
    get origin() {
      return origin;
    },
    async restart() {
      await app.close();
      app = createLocalApp({ dataDir: dir, ...options });
      origin = await app.start();
      cookie = (await fetch(origin + "/")).headers
        .get("set-cookie")
        .split(";")[0];
    },
    async close() {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
test("progress editing and deletion require the current case revision and survive backups", async () => {
  const s = await fixture();
  try {
    const c = (await s.request("cases", "POST", {
      case_no: "PROGRESS-1",
      client: "进展测试客户",
      client_contact: "张女士 13800000000",
      invoice_amount: 1000,
      collected_amount: 200,
    })).case;
    assert.equal((await s.request("cases/" + c.id + "/progress", "POST", {
      text: "最初进展",
    })).status, 200);
    const afterCreate = (await s.request("cases/" + c.id)).case;
    const progressId = afterCreate.progress[0].id;
    assert.equal((await s.request(
      "cases/" + c.id + "/progress/" + progressId,
      "PUT",
      { text: "缺少版本" },
    )).status, 409);
    assert.equal((await s.request(
      "cases/" + c.id + "/progress/" + progressId,
      "PUT",
      { text: "旧版本修改", revision: c.revision },
    )).status, 409);
    assert.equal((await s.request(
      "cases/" + c.id + "/progress/" + progressId,
      "PUT",
      { text: "已修改进展", revision: afterCreate.revision },
    )).status, 200);
    const afterUpdate = (await s.request("cases/" + c.id)).case;
    assert.equal(afterUpdate.progress[0].text, "已修改进展");
    assert.equal(afterUpdate.progress[0].edited_by, "本机");
    assert(afterUpdate.progress[0].edited_at);
    assert.equal((await s.request(
      "cases/" + c.id + "/progress/" + progressId,
      "DELETE",
      { revision: afterCreate.revision },
    )).status, 409);
    assert.equal((await s.request(
      "cases/" + c.id + "/progress/" + progressId,
      "DELETE",
      { revision: afterUpdate.revision },
    )).status, 200);
    const afterDelete = (await s.request("cases/" + c.id)).case;
    assert.deepEqual(afterDelete.progress, []);
    assert.equal(afterDelete.revision, afterUpdate.revision + 1);
    const events = s.app.store.db.meta.audit_log;
    assert.deepEqual(events.map((event) => event.action), [
      "progress.created",
      "progress.updated",
      "progress.deleted",
    ]);
    assert.equal(events[1].before_text, "最初进展");
    assert.equal(events[1].after_text, "已修改进展");
    assert.equal(events[2].before_text, "已修改进展");
    assert(events.every((event) => event.case_id === c.id && event.actor === "本机"));
    s.app.store.update((db) => { db.meta.dashboard_motto = "离线格言仍在"; });
    const restored = readBackup(backupDocument(s.app.store.db));
    assert.deepEqual(restored.meta.audit_log, events);
    assert.equal(restored.meta.dashboard_motto, "离线格言仍在");
    const oldFormat = structuredClone(s.app.store.db);
    delete oldFormat.meta.audit_log;
    assert.equal(readBackup(backupDocument(oldFormat)).meta.audit_log, undefined);
  } finally {
    await s.close();
  }
});
test("empty offline workspace has no account or bill routes", async () => {
  const s = await fixture();
  try {
    const w = await s.request("workspace");
    assert.equal(w.status, 200);
    assert.deepEqual(w.cases, []);
    assert.equal(w.summary.count, 0);
    assert.equal(w.user, undefined);
    assert.deepEqual(w.fee_allocations, {
      can_allocate: true,
      total: 0,
      by_lawyer: [],
      outbound_total: 0,
      outbound_count: 0,
      outbound_cases: 0,
      outbound_by_lawyer: [],
      inbound_total: 0,
      inbound_count: 0,
      inbound_cases: 0,
      inbound_by_source: [],
      net_total: 0,
    });
    for (const route of [
      "users",
      "login",
      "register",
      "bills",
      "standards",
    ])
      assert.equal((await s.request(route)).status, 404);
    assert.equal(
      (await s.request("cases", "POST", { track: "jd" })).status,
      400,
    );
    const noCookie = await fetch(s.origin + "/api/workspace");
    assert.equal(noCookie.status, 403);
    assert.equal(
      (
        await s.request("workspace", "GET", null, {
          Origin: "https://untrusted.example",
        })
      ).status,
      403,
    );
    const cross = await fetch(s.origin + "/", {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(cross.status, 403);
    const db = JSON.parse(fs.readFileSync(path.join(s.dir, "db.json")));
    assert.deepEqual(Object.keys(db), ["schema_version", "cases", "meta"]);
  } finally {
    await s.close();
  }
});
test("all three case types allow arbitrary lawyer names and persist across restart", async () => {
  const s = await fixture();
  try {
    for (const track of ["litigation", "advisory", "project"]) {
      const r = await s.request("cases", "POST", {
        track,
        case_no: track,
        client: "甲公司，乙公司",
        lawyer: "任意承办",
        co_lawyers: ["任意协办"],
        contract_amount: "1000.10",
        invoice_amount: 600,
        collected_amount: 200,
        fee_note: "分两期支付",
      });
      assert.equal(r.status, 200);
      assert.equal(r.case.client, "甲公司,乙公司");
      assert.equal(r.case.fee_summary.unpaid, 800.1);
      assert.deepEqual(r.case.co_lawyers, ["任意协办"]);
    }
    await s.restart();
    const w = await s.request("workspace");
    assert.equal(w.cases.length, 3);
    assert.equal(w.summary.signed, 3000.3);
    assert.equal(w.summary.received, 600);
    assert.equal(w.summary.unpaid, 2400.3);
    assert.equal(w.summary.invoiced_unpaid, 1200);
  } finally {
    await s.close();
  }
});
test("receipt arithmetic, cumulative edits and deletion do not double count", async () => {
  const s = await fixture();
  try {
    const c = (
      await s.request("cases", "POST", {
        track: "project",
        contract_amount: 1,
        invoice_amount: 1,
        collected_amount: 0.1,
      })
    ).case;
    for (const value of [0.2, 0.3])
      assert.equal(
        (
          await s.request("cases/" + c.id + "/collections", "POST", {
            amount: value,
            date: "2026-10-31",
            note: "到账",
          })
        ).status,
        200,
      );
    let current = (await s.request("cases/" + c.id)).case;
    assert.equal(current.collected_amount, 0.6);
    assert.equal(current.opening_received, 0.1);
    assert.equal(current.fee_summary.unpaid, 0.4);
    assert.equal(
      (await s.request("cases/" + c.id, "PUT", { collected_amount: 0.4 }))
        .status,
      400,
    );
    assert.equal(
      (await s.request("cases/" + c.id, "PUT", { collected_amount: 0.8 }))
        .status,
      200,
    );
    current = (await s.request("cases/" + c.id)).case;
    assert.equal(current.opening_received, 0.3);
    assert.equal(
      (
        await s.request(
          "cases/" + c.id + "/collections/" + current.collections[0].id,
          "DELETE",
          {},
        )
      ).status,
      200,
    );
    current = (await s.request("cases/" + c.id)).case;
    assert.equal(current.collected_amount, 0.6);
    assert.equal(current.collections.length, 1);
    for (const value of [-1, 0, "bad", 0.001, "1e3"])
      assert.equal(
        (
          await s.request("cases/" + c.id + "/collections", "POST", {
            amount: value,
            date: "2026-10-31",
          })
        ).status,
        400,
      );
    assert.equal(
      (
        await s.request("cases/" + c.id + "/collections", "POST", {
          amount: 1,
          date: "2026-02-30",
        })
      ).status,
      400,
    );
  } finally {
    await s.close();
  }
});
test("stale case changes are rejected and duplicate numbers never overwrite", async () => {
  const s = await fixture();
  try {
    const c = (
      await s.request("cases", "POST", { case_no: "UNIQUE", client: "甲" })
    ).case;
    assert.equal(
      (await s.request("cases", "POST", { case_no: "UNIQUE", client: "乙" }))
        .status,
      400,
    );
    assert.equal(
      (
        await s.request("cases/" + c.id, "PUT", {
          revision: c.revision,
          notes: "第一次",
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await s.request("cases/" + c.id, "PUT", {
          revision: c.revision,
          notes: "过期内容",
        })
      ).status,
      409,
    );
    assert.equal((await s.request("cases/" + c.id)).case.notes, "第一次");
  } finally {
    await s.close();
  }
});
test("Excel import stages the entire batch, protects receipts and exports only selected cases", async () => {
  const s = await fixture();
  try {
    const rows = [
      {
        track: "诉讼",
        internal_no: "IMPORT-1",
        client: "甲",
        lawyer: "外部律师",
        co_lawyers: "乙、丙",
        contract_amount: "1,000.25（分两期）",
        collected_amount: 100,
      },
      { track: "顾问", internal_no: "IMPORT-2", client: "顾问客户" },
    ];
    let p = await s.request("cases/import-preview", "POST", { rows });
    assert.equal(p.status, 200);
    assert.equal(p.added, 2);
    assert.equal((await s.request("workspace")).cases.length, 0);
    assert.equal(
      (
        await s.request("cases/import", "POST", {
          rows,
          preview_id: p.preview_id,
        })
      ).status,
      200,
    );
    let w = await s.request("workspace");
    const c = w.cases.find((c) => c.case_no === "IMPORT-1");
    assert.equal(c.contract_amount, 1000.25);
    assert.equal(c.fee_note, "分两期");
    assert.deepEqual(c.co_lawyers, ["乙", "丙"]);
    const update = [
      { track: "诉讼", internal_no: "IMPORT-1", client: "", notes: "新增备注" },
    ];
    p = await s.request("cases/import-preview", "POST", { rows: update });
    assert.equal(p.merged, 1);
    await s.request("cases/import", "POST", {
      rows: update,
      preview_id: p.preview_id,
    });
    assert.equal((await s.request("cases/" + c.id)).case.client, "甲");
    const bad = [
      { track: "诉讼", internal_no: "IMPORT-NEW", client: "不应落库" },
      { track: "诉讼", contract_amount: "非法金额" },
    ];
    assert.equal(
      (await s.request("cases/import-preview", "POST", { rows: bad })).status,
      400,
    );
    assert.equal((await s.request("workspace")).cases.length, 2);
    const exported = await s.request("cases/export-ledger", "POST", {
      ids: [c.id],
    });
    assert.equal(exported.total, 1);
    assert.equal(exported.sheets.flatMap((s) => s.rows).length, 1);
    const stale = await s.request("cases/import-preview", "POST", {
      rows: update,
    });
    await s.request("cases", "POST", { client: "后来新增" });
    assert.equal(
      (
        await s.request("cases/import", "POST", {
          rows: update,
          preview_id: stale.preview_id,
        })
      ).status,
      409,
    );
  } finally {
    await s.close();
  }
});
test("renewal creates a separate clean receivable and handles leap-year expiry", async () => {
  assert.equal(
    advisoryRenewalDraft(
      { case_no: "顾问", service_period: "2023-03-01 至 2024-02-29" },
      [],
    ).service_period,
    "2024-03-01 至 2025-02-28",
  );
  const s = await fixture();
  try {
    const c = (
      await s.request("cases", "POST", {
        track: "advisory",
        case_no: "A-1",
        client: "顾问客户",
        lawyer: "甲",
        contract_amount: 1000,
        collected_amount: 600,
        invoice_amount: 800,
        fee_note: "年度费用",
        service_period: "2026-01-01 至 2026-12-31",
      })
    ).case;
    await s.request("cases/" + c.id + "/progress", "POST", { text: "原进展" });
    const renewal = (await s.request("cases", "POST", { renew_from: c.id }))
      .case;
    assert.notEqual(renewal.id, c.id);
    assert.equal(renewal.case_no, "A-1-续签");
    assert.equal(renewal.service_period, "2027-01-01 至 2027-12-31");
    assert.equal(renewal.collected_amount, 0);
    assert.equal(renewal.invoice_amount, 0);
    assert.deepEqual(renewal.progress, []);
    assert.equal(renewal.fee_note, "年度费用");
    assert.equal(renewal.fee_summary.unpaid, 1000);
    assert.equal((await s.request("cases/" + c.id)).case.collected_amount, 600);
    assert.equal(
      (
        await s.request("cases", "POST", {
          renew_from: c.id,
          service_period: "2027-12-31 至 2027-01-01",
        })
      ).status,
      400,
    );
  } finally {
    await s.close();
  }
});
test("payable cycles are idempotent and never change financial records", async () => {
  const s = await fixture();
  try {
    const c = (
      await s.request("cases", "POST", {
        client: "付款客户",
        contract_amount: 1000,
      })
    ).case;
    const calls = await Promise.all(
      ["payable-first", "payable-second"].map((request_id) =>
        s.request("cases/" + c.id + "/payable", "POST", {
          request_id,
          amount: 100,
          note: "一期费用",
        }),
      ),
    );
    assert.equal(calls.filter((r) => r.status === 200).length, 1);
    assert.equal(calls.filter((r) => r.status === 409).length, 1);
    const info = await s.request("cases/" + c.id + "/payable");
    assert.equal(info.cycles.length, 1);
    await s.request(
      "cases/" + c.id + "/payable/" + info.current.id + "/complete",
      "POST",
      {},
    );
    assert.equal(
      (
        await s.request(
          "cases/" + c.id + "/payable/" + info.current.id + "/complete",
          "POST",
          {},
        )
      ).already_completed,
      true,
    );
    const after = (await s.request("cases/" + c.id)).case;
    assert.equal(after.invoice_amount, c.invoice_amount);
    assert.equal(after.collected_amount, c.collected_amount);
    assert.deepEqual(after.fee_summary, c.fee_summary);
  } finally {
    await s.close();
  }
});
test("complete backup restores every record and preserves pre-restore state", async () => {
  const s = await fixture();
  try {
    const c = (
      await s.request("cases", "POST", {
        client: "恢复客户",
        contract_amount: 1000,
        collected_amount: 100,
      })
    ).case;
    await s.request("cases/" + c.id + "/collections", "POST", {
      date: "2026-10-31",
      amount: 200,
      note: "银行到账",
    });
    await s.request("cases/" + c.id + "/progress", "POST", {
      text: "测试进展",
    });
    await s.request("cases/" + c.id + "/payable", "POST", {
      request_id: "payable-restore",
      amount: 500,
      note: "待开票",
    });
    const original = structuredClone(s.app.store.db),
      backup = await s.request("backups/export");
    delete backup.status;
    const tampered = structuredClone(backup);
    tampered.data.cases[0].client = "被修改";
    assert.equal(
      (await s.request("backups/preview", "POST", { backup: tampered })).status,
      400,
    );
    await s.request("cases/" + c.id, "DELETE", {});
    assert.equal((await s.request("workspace")).cases.length, 0);
    const preview = await s.request("backups/preview", "POST", { backup });
    assert.equal(preview.collections, 1);
    assert.equal(preview.progress, 1);
    assert.equal(preview.reminders, 1);
    assert.equal(preview.current_cases, 0);
    const result = await s.request("backups/restore", "POST", {
      backup,
      confirm: preview.checksum,
      current_checksum: preview.current_checksum,
    });
    assert.equal(result.status, 200);
    assert.deepEqual(s.app.store.db, original);
    assert.equal(
      s.app.store.getBackup(result.safety_backup).data.cases.length,
      0,
    );
    await s.restart();
    assert.deepEqual(s.app.store.db, original);
  } finally {
    await s.close();
  }
});
test("restoring a stale preview is refused", async () => {
  const s = await fixture();
  try {
    const backup = backupDocument(s.app.store.db),
      p = await s.request("backups/preview", "POST", { backup });
    await s.request("cases", "POST", { client: "新增" });
    assert.equal(
      (
        await s.request("backups/restore", "POST", {
          backup,
          confirm: p.checksum,
          current_checksum: p.current_checksum,
        })
      ).status,
      409,
    );
    assert.equal(s.app.store.db.cases.length, 1);
  } finally {
    await s.close();
  }
});
test("automatic backups respect 48 hours across restart and manual backups retain five copies", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hz-backup-interval-"));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 9, 31) });
  try {
    assert.equal(BACKUP_INTERVAL, 48 * 60 * 60 * 1000);
    assert.equal(BACKUP_RETENTION, 5);
    let store = new LocalStore(dir);
    assert.equal(store.backups().length, 1);
    const first = store.backups()[0].id;
    store.update((db) => { db.meta.dashboard_motto = "最新数据"; });
    t.mock.timers.tick(BACKUP_INTERVAL - 1);
    store = new LocalStore(dir);
    assert.equal(store.backups()[0].id, first);
    assert.equal(store.snapshot("auto", false), null);
    assert.equal(store.backupDelay(), 1);
    t.mock.timers.tick(1);
    assert(store.snapshot("auto", false));
    assert.equal(store.backups().length, 2);
    assert.equal(store.getBackup(store.backups()[0].id).data.meta.dashboard_motto, "最新数据");
    t.mock.timers.tick(1000);
    const manual = store.snapshot("manual");
    assert(manual);
    assert.equal(new LocalStore(dir).backups()[0].id, manual);
    assert.equal(new LocalStore(dir).backupDelay(), BACKUP_INTERVAL);
    for (let i = 0; i < 10; i++) store.snapshot("manual");
    assert.equal(store.backups().length, 5);
    assert.equal(fs.readdirSync(store.backupDir).filter((n) => n.endsWith(".json")).length, 5);
    for (let i = 1; i <= 30; i++)
      fs.writeFileSync(path.join(store.backupDir, (Date.now() - i * 1000) + "-legacy.json"),
        JSON.stringify(backupDocument(store.db, "auto")));
    assert.equal(fs.readdirSync(store.backupDir).length, 35);
    const newest = store.backups()[0].id;
    store = new LocalStore(dir);
    assert.equal(store.backups().length, 5);
    assert.equal(store.backups()[0].id, newest);
  } finally {
    t.mock.timers.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("running app backs up current data after 48 hours even without another save", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hz-backup-timer-"));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 9, 31) });
  let app;
  try {
    app = createLocalApp({ dataDir: dir });
    await app.start();
    app.store.update((db) => { db.meta.dashboard_motto = "定时备份的数据"; });
    assert.equal(app.store.backups().length, 1);
    t.mock.timers.tick(BACKUP_INTERVAL - 1);
    assert.equal(app.store.backups().length, 1);
    t.mock.timers.tick(1);
    assert.equal(app.store.backups().length, 2);
    assert.equal(app.store.getBackup(app.store.backups()[0].id).data.meta.dashboard_motto, "定时备份的数据");
    let attempts = 0;
    const snapshotMock = t.mock.method(app.store, "snapshot", () => { attempts++; throw Error("disk unavailable"); });
    t.mock.timers.tick(BACKUP_INTERVAL);
    assert.equal(attempts, 1);
    assert.match(app.store.backupError, /自动备份未能完成/);
    t.mock.timers.tick(1000);
    assert.equal(attempts, 1);
    snapshotMock.mock.restore();
    await app.close();
    app = null;
    t.mock.timers.tick(BACKUP_INTERVAL);
  } finally {
    if (app) await app.close();
    t.mock.timers.reset();
    t.mock.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("import and deletion stay within backup interval while manual exports always work", async () => {
  const s = await fixture();
  try {
    const initial = (await s.request("backups")).backups.map((b) => b.id);
    const rows = [{ track: "专项", internal_no: "BACKUP-1", client: "备份测试" }];
    const preview = await s.request("cases/import-preview", "POST", { rows });
    assert.equal((await s.request("cases/import", "POST", { rows, preview_id: preview.preview_id })).status, 200);
    const c = (await s.request("workspace")).cases[0];
    await s.request("cases/" + c.id + "/collections", "POST", { amount: 100, date: "2026-10-31" });
    const receipt = (await s.request("cases/" + c.id)).case.collections[0];
    assert.equal((await s.request("cases/" + c.id + "/collections/" + receipt.id, "DELETE", {})).status, 200);
    assert.equal((await s.request("cases/" + c.id, "DELETE", {})).status, 200);
    assert.deepEqual((await s.request("backups")).backups.map((b) => b.id), initial);
    await s.restart();
    assert.deepEqual((await s.request("backups")).backups.map((b) => b.id), initial);
    for (let i = 0; i < 7; i++) {
      const exported = await s.request("backups/export");
      assert.equal(exported.status, 200);
      delete exported.status;
      assert.equal(readBackup(exported).cases.length, 0);
    }
    const info = await s.request("backups");
    assert.equal(info.backups.length, 5);
    assert.equal(info.retention, 5);
    assert.equal(info.automatic_interval_hours, 48);
    assert.equal(info.automatic_error, null);
    assert(info.backups.every((b) => b.reason === "manual"));
  } finally { await s.close(); }
});

test("backup retention, structural validation and damaged startup preserve originals", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hz-backup-test-"));
  try {
    const store = new LocalStore(dir);
    for (let i = 0; i < 35; i++) store.snapshot("manual");
    assert.equal(store.backups().length, 5);
    const original = fs.readFileSync(store.file, "utf8");
    assert.throws(() => store.restore({ format: "unknown" }));
    assert.equal(fs.readFileSync(store.file, "utf8"), original);
    const malformed = structuredClone(store.db);
    malformed.users = [];
    assert.throws(() => readBackup(backupDocument(malformed)));
    const c = prepareCase({ contract_amount: 100, collected_amount: 50 });
    assert.equal(caseFinance(c).unpaid, 50);
    fs.writeFileSync(store.file, "damaged");
    assert.throws(() => new LocalStore(dir), /原文件已保留/);
    assert.equal(fs.readFileSync(store.file, "utf8"), "damaged");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("editable invoiced unpaid survives editing, import, export and old-version backups", async () => {
  const s = await fixture();
  try {
    const c = (
      await s.request("cases", "POST", {
        track: "project",
        case_no: "MANUAL-1",
        invoice_amount: 1000,
        collected_amount: 100,
        invoiced_unpaid: 700.25,
      })
    ).case;
    assert.equal(c.fee_summary.invoiced_unpaid, 700.25);
    await s.request("cases/" + c.id, "PUT", { notes: "只更新备注" });
    await s.request("cases/" + c.id + "/collections", "POST", {
      amount: 50,
      date: "2026-10-31",
    });
    assert.equal(
      (await s.request("cases/" + c.id)).case.fee_summary.invoiced_unpaid,
      700.25,
    );
    assert.equal(
      (await s.request("workspace")).summary.invoiced_unpaid,
      700.25,
    );
    const exported = await s.request("cases/export-ledger", "POST", {
        ids: [c.id],
      }),
      sheet = exported.sheets.find((s) => s.track === "project");
    assert.equal(sheet.headers.filter((h) => h === "开票未付金额").length, 1);
    assert.equal(sheet.rows[0][sheet.headers.indexOf("开票未付金额")], 700.25);
    for (const spec of Object.values((await s.request("templates")).templates))
      assert(
        spec.fields.some(
          (f) => f.key === "invoiced_unpaid" && f.label === "开票未付金额",
        ),
      );
    const rows = [
        { track: "专项", internal_no: "MANUAL-1", invoiced_unpaid: 123.45 },
      ],
      p = await s.request("cases/import-preview", "POST", { rows });
    assert.equal(p.status, 200);
    await s.request("cases/import", "POST", { rows, preview_id: p.preview_id });
    assert.equal(
      (await s.request("cases/" + c.id)).case.fee_summary.invoiced_unpaid,
      123.45,
    );
    await s.request("cases/" + c.id, "PUT", { invoiced_unpaid: "" });
    assert.equal(
      (await s.request("cases/" + c.id)).case.fee_summary.invoiced_unpaid,
      850,
    );
    await s.request("cases/" + c.id, "PUT", { invoiced_unpaid: 0 });
    assert.equal(
      (await s.request("cases/" + c.id)).case.fee_summary.invoiced_unpaid,
      0,
    );
    for (const value of [-1, 0.001, "bad"])
      assert.equal(
        (await s.request("cases/" + c.id, "PUT", { invoiced_unpaid: value }))
          .status,
        400,
      );
    await s.restart();
    assert.equal(
      (await s.request("cases/" + c.id)).case.fee_summary.invoiced_unpaid,
      0,
    );
    const old = structuredClone(s.app.store.db);
    delete old.cases[0].invoiced_unpaid;
    s.app.store.restore(backupDocument(old));
    await s.restart();
    assert.equal(
      (await s.request("cases/" + c.id)).case.fee_summary.invoiced_unpaid,
      850,
    );
  } finally {
    await s.close();
  }
});

function buildMinimalZip(fileName, contentBuffer) {
  const nameBuf = Buffer.from(fileName, "utf8");
  const dataBuf = Buffer.from(contentBuffer);
  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(0, 8);
  localHeader.writeUInt32LE(0, 14);
  localHeader.writeUInt32LE(dataBuf.length, 18);
  localHeader.writeUInt32LE(dataBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const centralDirOffset = localHeader.length + dataBuf.length;
  const centralHeader = Buffer.alloc(46 + nameBuf.length);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(0, 10);
  centralHeader.writeUInt32LE(0, 16);
  centralHeader.writeUInt32LE(dataBuf.length, 20);
  centralHeader.writeUInt32LE(dataBuf.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt32LE(0, 42);
  nameBuf.copy(centralHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.length, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);
  return Buffer.concat([localHeader, dataBuf, centralHeader, eocd]);
}

test("AI config persists with masked key, never leaks into backups, and extracts Word/PDF contracts", async () => {
  const aiCalls = [];
  const s = await fixture({
    aiFetch: async (url, options) => {
      aiCalls.push({ url, options });
      if (String(url).includes("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "Qwen/Qwen3-8B" },
              { id: "Pro/deepseek-ai/DeepSeek-V3" },
            ],
          }),
          { status: 200 },
        );
      }
      const reqBody = JSON.parse(options.body);
      if (
        String(reqBody.messages?.[0]?.content || "").includes("连接正常")
      ) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "连接正常" } }],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: `<think>分析合同主体与费用</think>\`\`\`json
{
  "track": "litigation",
  "case_no": "HZ-2026-088",
  "client": "成都宏远科技有限公司",
  "client_contact": "王经理 13800000000",
  "plaintiff": "成都宏远科技有限公司",
  "defendant": "山海建设集团有限公司",
  "third_party": "",
  "case_type": "买卖合同纠纷",
  "case_stage": "一审",
  "scope": ["一审", "二审", "执行"],
  "lawyer": "潘松、李明",
  "co_lawyers": ["张华"],
  "sign_date": "2026年11月15日",
  "contract_amount": "5万元",
  "fee_note": "固定律师费50,000元，签约5日内付30,000元，一审开庭后付20,000元",
  "notes": "高新区法院管辖"
}
\`\`\``,
              },
            },
          ],
        }),
        { status: 200 },
      );
    },
  });
  try {
    const initial = (await s.request("workspace")).ai;
    assert.equal(initial.provider, "siliconflow");
    assert.equal(initial.model, "Qwen/Qwen3-8B");
    assert.equal(initial.is_free_model, true);
    assert.equal(initial.has_api_key, false);

    const contract = "委托代理合同。律所内部案号：HZ-2026-088。委托人：成都宏远科技有限公司。原告：成都宏远科技有限公司。被告：山海建设集团有限公司。案由：买卖合同纠纷。代理范围：一审、二审、执行。承办律师：潘松。协办律师：李明、张华。签约日期：2026年11月15日。诉讼标的额：123,456.78元。固定律师费：50000元。";
    const xml = '<w:document><w:body><w:p><w:r><w:t>'+contract+'</w:t></w:r></w:p></w:body></w:document>';
    const docxBuffer = buildMinimalZip("word/document.xml", xml);

    const noKey = await s.request("cases/extract-contract", "POST", {
      filename: "委托代理合同.docx",
      data_base64: docxBuffer.toString("base64"),
    });
    assert.equal(noKey.status, 400);
    assert.match(noKey.error, /API Key/);

    const saved = await s.request("ai/config", "PUT", {
      provider: "siliconflow",
      base_url: "https://api.siliconflow.cn/v1",
      api_key: "sk-secret-siliconflow-1234",
      model: "Qwen/Qwen3-8B",
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.ai.has_api_key, true);
    assert.equal(saved.ai.masked_api_key, "sk-••••1234");
    assert(!JSON.stringify(saved).includes("sk-secret-siliconflow-1234"));
    assert(!fs.readFileSync(s.app.store.file, "utf8").includes("sk-secret"));

    const modelsRes = await s.request("ai/models", "POST", {});
    assert.equal(modelsRes.status, 200);
    assert(modelsRes.models.some((m) => m.id === "Qwen/Qwen3-8B" && m.free));

    const testRes = await s.request("ai/test", "POST", {});
    assert.equal(testRes.status, 200);
    assert.equal(testRes.reply, "连接正常");

    const extracted = await s.request("cases/extract-contract", "POST", {
      filename: "委托代理合同.docx",
      data_base64: docxBuffer.toString("base64"),
    });
    assert.equal(extracted.status, 200);
    assert.equal(extracted.document.format, "docx");
    assert.equal(extracted.extracted.track, "litigation");
    assert.equal(extracted.extracted.client, "成都宏远科技有限公司");
    assert.equal(extracted.extracted.defendant, "山海建设集团有限公司");
    assert.equal(extracted.extracted.case_type, "买卖合同纠纷");
    assert.equal(extracted.extracted.case_stage, "");
    assert.equal(extracted.extracted.subject_amount, 123456.78);
    assert.match(extracted.extracted.evidence.subject_amount, /123,456.78/);
    assert.equal(extracted.extracted.notes, "");
    assert.deepEqual(extracted.extracted.scope, ["一审", "二审", "执行"]);
    assert.equal(extracted.extracted.lawyer, "潘松");
    assert.deepEqual(extracted.extracted.co_lawyers, ["李明", "张华"]);
    assert.equal(extracted.extracted.sign_date, "2026-11-15");
    assert.equal(extracted.extracted.contract_amount, 50000);

    const tooShortText = await s.request("cases/extract-contract", "POST", {
      text: "太短",
    });
    assert.equal(tooShortText.status, 400);

    const textExtracted = await s.request("cases/extract-contract", "POST", {
      text: "委托人：成都宏远科技有限公司。委托代理买卖合同纠纷，固定律师费5万元。",
    });
    assert.equal(textExtracted.status, 200);
    assert.equal(textExtracted.document.format, "text");
    assert.equal(textExtracted.document.filename, "粘贴文字");
    assert.equal(textExtracted.extracted.client, "成都宏远科技有限公司");
    assert.equal(textExtracted.extracted.contract_amount, 50000);
    const receipt = await s.request("cases/extract-contract", "POST", {text:"签收回执：收到材料两份，印章码5101000000000。"});
    assert.equal(receipt.extracted.track, "");
    assert.deepEqual(receipt.extracted.evidence, {});
    assert.equal(
      fs
        .readdirSync(s.dir)
        .filter((f) => f.endsWith(".docx") || f.endsWith(".pdf")).length,
      0,
    );
  } finally {
    await s.close();
  }
});

test("scanned PDF contracts use free multimodal VLM OCR, filter seal codes, reject an unsupported date, and fail over on TPM limits", async () => {
  const modelsCalled = [];
  let qwen3Attempts = 0;
  const s = await fixture({
    extractContract: async ({ filename }) => ({
      format: "pdf",
      pages: 2,
      ocr_pages: 2,
      page_images: [
        {
          page: 1,
          data_url: "data:image/jpeg;base64,AAA=",
          vision_text: "常年法律顾问合同。律所内部案号：大成蓉（2026）顾字第40号。甲方：合成文化交流测试有限公司。承办律师：潘松。协办律师：谢骏莉、陈芸、谢欣伶、田文俊。固定律师费：78000元。",
        },
        {
          page: 2,
          data_url: "data:image/jpeg;base64,BBB=",
          vision_text: "期限为壹年，即从2026年5月1日起至2027年生月30日止。法人代表火：01100856-32 签订日期：2026年4月24日",
        },
      ],
      char_count: 110,
      truncated: false,
      text: "期限为壹年，即从2026年5月1日起至2027年生月30日止。",
      filename,
    }),
    aiFetch: async (_url, options) => {
      const reqBody = JSON.parse(options.body);
      modelsCalled.push(reqBody.model);
      if (reqBody.model === "PaddlePaddle/PaddleOCR-VL-1.5") {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    "大成蓉（2026）顾字第40号\\n指派\\(\\underline{\\text{潘松、谢骏莉、陈芸、谢欣伶、田文俊}}\\)等律师\\n期限为壹年，即从\\(\\underline{2026}\\)年\\(\\underline{5}\\)月\\(\\underline{1}\\)日起至\\(\\underline{2027}\\)年\\(\\underline{4}\\)月\\(\\underline{30}\\)日止。<|LOC_100|>",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (reqBody.model === "Qwen/Qwen3-8B" && qwen3Attempts++ === 0) {
        return new Response(
          JSON.stringify({
            message: "Request was rejected due to rate limiting. Details: TPM limit reached.",
          }),
          { status: 400 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  track: "advisory",
                  case_no: "大成蓉（2026）顾字第40号",
                  client: "合成文化交流测试有限公司",
                  client_contact: "法人代表：01100856-32",
                  service_start: "2026-05-01",
                  service_end: "2027-05-30",
                  lawyer: "潘松",
                  co_lawyers: ["谢骏莉", "陈芸", "谢欣伶", "田文俊"],
                  sign_date: "2026-04-24",
                  contract_amount: "78000元",
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    },
  });
  try {
    await s.request("ai/config", "PUT", {
      provider: "siliconflow",
      base_url: "https://api.siliconflow.cn/v1",
      api_key: "sk-free-vlm-key-9999",
      model: "Qwen/Qwen3-8B",
    });
    const res = await s.request("cases/extract-contract", "POST", {
      filename: "合成常年法律顾问合同.pdf",
      data_base64: Buffer.from("%PDF-1.4 scanned").toString("base64"),
    });
    assert.equal(res.status, 200);
    assert.equal(res.document.ocr_model, "PaddlePaddle/PaddleOCR-VL-1.5");
    assert(modelsCalled.includes("PaddlePaddle/PaddleOCR-VL-1.5"));
    assert(modelsCalled.includes("Qwen/Qwen2.5-7B-Instruct"));
    assert.equal(res.extracted.client_contact, "");
    assert.equal(res.extracted.service_start, "2026-05-01");
    assert.equal(res.extracted.service_end, "");
    assert.equal(res.extracted.lawyer, "潘松");
    assert.deepEqual(res.extracted.co_lawyers, ["谢骏莉", "陈芸", "谢欣伶", "田文俊"]);
    assert.equal(res.extracted.contract_amount, 78000);
  } finally {
    await s.close();
  }
});

test("lawyer fee allocation supports percentage and fixed splits, idempotency, basis locking, voiding, backup round-trip, and deletion cascade", async () => {
  const s = await fixture();
  try {
    const a = (
      await s.request("cases", "POST", {
        track: "project",
        name: "分配案件甲",
        lawyer: "潘松",
        contract_amount: 10000,
      })
    ).case;
    const b = (
      await s.request("cases", "POST", {
        track: "advisory",
        client: "分配客户乙",
        lawyer: "潘松",
        contract_amount: 20000,
      })
    ).case;

    await s.request("cases/" + a.id + "/collections", "POST", {
      date: "2026-10-19",
      amount: 500,
    });
    await s.request("cases/" + a.id + "/collections", "POST", {
      date: "2026-10-20",
      amount: 1000,
    });

    let allocs = await s.request("fee-allocations");
    assert.equal(allocs.status, 200);
    assert.equal(allocs.can_allocate, true);
    const optA = allocs.cases.find((c) => c.id === a.id);
    const optB = allocs.cases.find((c) => c.id === b.id);
    assert.equal(optA.latest_receipt.amount, 1000);
    assert.equal(optB.latest_receipt, null);

    const cases = [
      { case_id: a.id, basis_id: optA.default_basis, base_amount: 1000 },
      { case_id: b.id, basis_id: optB.default_basis, base_amount: 500 },
    ];
    const recipients = [
      { name: "陈芸", kind: "rate", value: 30 },
      { name: "谢骏莉", kind: "amount", value: 100 },
    ];
    const payload = { request_id: "batch-one", cases, recipients, note: "首期分配" };

    const preview = await s.request("fee-allocations/preview", "POST", payload);
    assert.equal(preview.status, 200);
    assert.equal(preview.total, 650);
    assert.equal(preview.plans.length, 2);
    assert.equal((await s.request("fee-allocations")).records.length, 0);

    const committed = await s.request("fee-allocations", "POST", payload);
    assert.equal(committed.status, 200);
    assert.equal(committed.total, 650);
    assert.equal((await s.request("fee-allocations", "POST", payload)).unchanged, true);
    assert.equal(
      (await s.request("fee-allocations", "POST", { ...payload, note: "篡改" }))
        .status,
      409,
    );

    const summary = await s.request("fee-allocations/summary");
    assert.equal(summary.total, 650);
    assert.equal(
      summary.by_lawyer.find((r) => r.lawyer === "陈芸").allocated,
      450,
    );
    assert.equal(
      summary.by_lawyer.find((r) => r.lawyer === "谢骏莉").allocated,
      200,
    );
    assert.equal((await s.request("cases/" + a.id)).case.fee_summary.received, 1500);

    const second = {
      request_id: "batch-two",
      cases: [cases[0]],
      recipients: [{ name: "谢欣伶", kind: "rate", value: 60 }],
    };
    assert.equal((await s.request("fee-allocations", "POST", second)).status, 200);
    allocs = await s.request("fee-allocations");
    assert.equal(allocs.records.length, 5);
    assert.equal(
      allocs.cases
        .find((c) => c.id === a.id)
        .bases.find((x) => x.id === optA.default_basis).remaining,
      0,
    );

    // Overflow & locked basis modification rejected
    assert.equal(
      (
        await s.request("fee-allocations", "POST", {
          request_id: "overflow",
          cases,
          recipients: [{ name: "陈芸", kind: "amount", value: 1 }],
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await s.request("fee-allocations", "POST", {
          request_id: "changed-base",
          cases: [{ ...cases[0], base_amount: 2000 }],
          recipients: [{ name: "陈芸", kind: "amount", value: 1 }],
        })
      ).status,
      409,
    );

    // Void one allocation record and verify quota release
    const rec = allocs.records.find(
      (r) => r.case_id === a.id && r.recipient === "陈芸",
    );
    assert.equal(
      (
        await s.request("fee-allocations/" + rec.id + "/void", "POST", {
          reason: "重新核算",
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await s.request("fee-allocations/" + rec.id + "/void", "POST", {
          reason: "重复撤销",
        })
      ).unchanged,
      true,
    );
    allocs = await s.request("fee-allocations");
    assert.equal(
      allocs.cases
        .find((c) => c.id === a.id)
        .bases.find((x) => x.id === optA.default_basis).remaining,
      300,
    );

    // Inbound allocation validation, summary breakdown & backup round-trip
    assert.equal(
      (
        await s.request("fee-allocations", "POST", {
          request_id: "inbound-missing-from",
          direction: "inbound",
          cases: [cases[0]],
          recipients: [{ name: "本机", kind: "amount", value: 100 }],
        })
      ).status,
      400,
    );
    const inboundRes = await s.request("fee-allocations", "POST", {
      request_id: "batch-inbound-one",
      direction: "inbound",
      from_lawyer: "来源律师丙",
      cases: [cases[0]],
      recipients: [{ name: "本机", kind: "amount", value: 200 }],
      note: "合作案分入",
    });
    assert.equal(inboundRes.status, 200);
    assert.equal(inboundRes.direction, "inbound");
    assert.equal(inboundRes.from_lawyer, "来源律师丙");
    assert.equal(inboundRes.total, 200);

    const biSummary = await s.request("fee-allocations/summary");
    assert.equal(biSummary.outbound_total, 950);
    assert.equal(biSummary.inbound_total, 200);
    assert.equal(biSummary.net_total, -750);
    assert.equal(
      biSummary.inbound_by_source.find((r) => r.lawyer === "来源律师丙")
        .allocated,
      200,
    );

    // Backup export & restore preserves bidirectional records
    const backup = await s.request("backups/export");
    assert.equal(backup.status, 200);
    delete backup.status;
    const backupPayload = { backup };
    const previewRestore = await s.request(
      "backups/preview",
      "POST",
      backupPayload,
    );
    assert.equal(previewRestore.status, 200);
    const restored = await s.request("backups/restore", "POST", {
      ...backupPayload,
      confirm: previewRestore.checksum,
      current_checksum: previewRestore.current_checksum,
    });
    assert.equal(restored.status, 200);
    const afterRestoreSummary = await s.request("fee-allocations/summary");
    assert.equal(afterRestoreSummary.outbound_total, 950);
    assert.equal(afterRestoreSummary.inbound_total, 200);
    assert.equal(afterRestoreSummary.net_total, -750);

    // Deleting case cascades its allocations
    const latestA = (await s.request("cases/" + a.id)).case;
    assert.equal(
      (await s.request("cases/" + a.id, "DELETE", { revision: latestA.revision }))
        .status,
      200,
    );
    allocs = await s.request("fee-allocations");
    assert(allocs.records.every((r) => r.case_id !== a.id));
    const afterDeleteSummary = await s.request("fee-allocations/summary");
    assert.equal(afterDeleteSummary.total, 250);
    assert.equal(afterDeleteSummary.outbound_total, 250);
    assert.equal(afterDeleteSummary.inbound_total, 0);
  } finally {
    await s.close();
  }
});

test("in-app quick links ship 6 public presets only, support drag sorting, custom URLs, and survive backup/restore", async () => {
  const s = await fixture();
  try {
    const initial = await s.request("quick-links");
    assert.equal(initial.status, 200);
    assert.equal(initial.items.length, 6);
    const urls = initial.items.map((x) => x.url).join(" ");
    for (const forbidden of [
      "dachenglaw.com",
      "222.212.88.95",
      "10.1.6.20",
      "ready2021.top",
    ]) {
      assert.equal(urls.includes(forbidden), false, `private URL leaked: ${forbidden}`);
    }

    // Reject unsafe URLs
    assert.equal(
      (
        await s.request("quick-links", "POST", {
          action: "save_link",
          title: "恶意脚本",
          url: "javascript:alert(1)",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await s.request("quick-links", "POST", {
          action: "save_link",
          title: "含密码链接",
          url: "https://user:pass@example.com/",
        })
      ).status,
      400,
    );

    // Add custom site, reorder via drag payload, verify hasQuickLinkUrl guard
    const added = await s.request("quick-links", "POST", {
      action: "save_link",
      title: "本地法院服务",
      url: "court.example.org",
      category: "诉讼审判",
      desc: "自定义法院入口",
    });
    assert.equal(added.status, 200);
    assert.equal(added.items.length, 7);
    const custom = added.items.find((x) => x.title === "本地法院服务");
    assert.equal(custom.url, "https://court.example.org");
    assert.equal(s.app.hasQuickLinkUrl("https://court.example.org"), "https://court.example.org");
    assert.equal(s.app.hasQuickLinkUrl("https://unregistered.example.com/"), null);

    const reordered = await s.request("quick-links", "POST", {
      action: "reorder_links",
      order_ids: [custom.id, "preset-feishu", "preset-court-online"],
      pinned_ids: [custom.id],
    });
    assert.equal(reordered.status, 200);
    assert.equal(reordered.has_custom_order, true);
    assert.deepEqual(
      reordered.items.slice(0, 3).map((x) => x.id),
      [custom.id, "preset-feishu", "preset-court-online"],
    );

    // Export backup, reset defaults, then restore backup and confirm quick_links survive intact
    const exported = await s.request("backups/export");
    delete exported.status;
    await s.request("quick-links", "POST", { action: "reset_defaults" });
    await s.request("quick-links", "POST", { action: "reset_order" });
    const afterReset = await s.request("quick-links");
    assert.equal(afterReset.items.length, 6);
    assert.equal(afterReset.has_custom_order, false);

    const preview = await s.request("backups/preview", "POST", { backup: exported });
    const restored = await s.request("backups/restore", "POST", {
      backup: exported,
      confirm: preview.checksum,
      current_checksum: preview.current_checksum,
    });
    assert.equal(restored.status, 200);
    const afterRestore = await s.request("quick-links");
    assert.equal(afterRestore.items.length, 7);
    assert.equal(afterRestore.has_custom_order, true);
    assert.equal(afterRestore.items[0].id, custom.id);
  } finally {
    await s.close();
  }
});
