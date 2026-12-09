import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import ExcelJS from "exceljs";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { catalogueImportSourceLinks, catalogueProducts, staffIdentities, staffMemberships } from "@/db/schema";
import { hasIntegrationDatabase, resetAndMigrate } from "@/db/test-utils";
import { parseSpreadsheetUpload } from "@/lib/catalogue/catalogue-import-parser";
import { getDraftProduct } from "@/lib/catalogue/products";
import { quotesTenantFixture } from "@/lib/tenant/fixtures";
import { createTenantHierarchy } from "@/lib/tenant/repository";

import { POST as applyPOST } from "./apply/route";
import { POST as previewPOST } from "./preview/route";

const staffMocks = vi.hoisted(() => ({ requireStaffIdentity: vi.fn() }));

vi.mock("@/lib/staff/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/staff/auth")>();
  return { ...actual, requireStaffIdentity: staffMocks.requireStaffIdentity };
});

const integrationDescribe = hasIntegrationDatabase() ? describe : describe.skip;

const FIXTURE_DIR = path.join(process.cwd(), "fixtures/catalogue-import");
const CSV_PATH = path.join(FIXTURE_DIR, "quotes-synthetic.csv");
const XLSX_PATH = path.join(FIXTURE_DIR, "quotes-synthetic.xlsx");
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const ADMIN = "admin.xlsx-import@test";

/** Same rows as quotes-synthetic.csv, stored as typed text cells. */
const SYNTHETIC_ROWS = [
  ["source_id", "internal_name", "display_name_en", "display_name_ar", "amount_minor", "currency"],
  ["quotes-fw-001", "flat-white", "Flat White", "فلات وايت", "1800", "AED"],
  ["quotes-es-002", "espresso-single", "Single Espresso", "إسpresso مفرد", "1200", "AED"],
  ["quotes-formula-003", "formula-safe", "=SUM(1,2)", "+formula", "900", "AED"],
];

if (process.env.UPDATE_CATALOGUE_IMPORT_XLSX_FIXTURE === "1") {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "QOS synthetic fixture";
  workbook.created = new Date("2026-12-09T00:00:00.000Z");
  workbook.modified = workbook.created;
  const sheet = workbook.addWorksheet("catalogue");
  for (const row of SYNTHETIC_ROWS) {
    sheet.addRow(row);
  }
  writeFileSync(XLSX_PATH, Buffer.from(await workbook.xlsx.writeBuffer()));
}

function xlsxBytes() {
  return readFileSync(XLSX_PATH);
}

describe("synthetic XLSX catalogue fixture", () => {
  it("parses to the same rows as the synthetic CSV through the exceljs import path", async () => {
    const fromXlsx = await parseSpreadsheetUpload({ fileName: "quotes-synthetic.xlsx", bytes: xlsxBytes() });
    const fromCsv = await parseSpreadsheetUpload({ fileName: "quotes-synthetic.csv", bytes: readFileSync(CSV_PATH) });

    expect(fromXlsx.headers).toEqual(fromCsv.headers);
    expect(fromXlsx.rows).toEqual(fromCsv.rows);
    expect(fromXlsx.rows.map((row) => row.display_name_en)).toEqual(["Flat White", "Single Espresso", "'=SUM(1,2)"]);
  });

  it("reads through the exceljs streaming reader, which is the part that loads unzipper", async () => {
    const rows: string[][] = [];
    const reader = new ExcelJS.stream.xlsx.WorkbookReader(XLSX_PATH, {});
    for await (const worksheet of reader) {
      for await (const row of worksheet) {
        rows.push((row.values as unknown[]).slice(1).map((value) => String(value)));
      }
    }
    expect(rows).toEqual(SYNTHETIC_ROWS);
  });
});

integrationDescribe("catalogue XLSX import routes (DB)", () => {
  let connection: Awaited<ReturnType<typeof resetAndMigrate>>;
  let tenantId: string;
  let membership: { membershipId: string; role: "administrator"; staffIdentityId: string };

  beforeAll(async () => {
    connection = await resetAndMigrate();
    const quotes = await createTenantHierarchy(connection.db, quotesTenantFixture());
    tenantId = quotes.tenant.id;
    const [identity] = await connection.db
      .insert(staffIdentities)
      .values({ providerSubject: ADMIN, email: ADMIN })
      .returning();
    const [row] = await connection.db
      .insert(staffMemberships)
      .values({ tenantId, staffIdentityId: identity.id, role: "administrator" })
      .returning();
    membership = { membershipId: row.id, role: "administrator", staffIdentityId: identity.id };
    staffMocks.requireStaffIdentity.mockResolvedValue({ subject: ADMIN });
  }, 180_000);

  afterAll(async () => {
    await connection.sql.end({ timeout: 5 });
  });

  const params = () => ({ params: Promise.resolve({ tenantId }) });

  async function preview(fileName: string, bytes: Buffer, type: string, idempotencyKey: string) {
    const form = new FormData();
    form.set("file", new File([new Uint8Array(bytes)], fileName, { type }));
    form.set("connectionKey", "quotes.synthetic");
    const response = await previewPOST(
      new Request("http://localhost/preview", {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey },
        body: form,
      }),
      params(),
    );
    return { status: response.status, body: await response.json() };
  }

  it("previews and applies an uploaded XLSX workbook end to end, and a CSV of the same rows then has nothing to change", async () => {
    const previewed = await preview("quotes-synthetic.xlsx", xlsxBytes(), XLSX_TYPE, "xlsx-preview-001");
    expect(previewed.status).toBe(200);
    expect(previewed.body).toMatchObject({
      replayed: false,
      headers: SYNTHETIC_ROWS[0],
      preview: { createCount: 3, updateCount: 0, errorCount: 0 },
    });

    const applied = await applyPOST(
      new Request("http://localhost/apply", {
        method: "POST",
        headers: { "idempotency-key": "xlsx-preview-001", "content-type": "application/json" },
        body: JSON.stringify({
          operationPublicId: previewed.body.operationPublicId,
          previewHash: previewed.body.previewHash,
        }),
      }),
      params(),
    );
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ replayed: false, report: { createCount: 3, errorCount: 0 } });

    const links = await connection.db
      .select({ sourceId: catalogueImportSourceLinks.sourceId, publicId: catalogueProducts.publicId })
      .from(catalogueImportSourceLinks)
      .innerJoin(
        catalogueProducts,
        and(
          eq(catalogueProducts.tenantId, catalogueImportSourceLinks.tenantId),
          eq(catalogueProducts.id, catalogueImportSourceLinks.productId),
        ),
      )
      .where(eq(catalogueImportSourceLinks.tenantId, tenantId));
    expect(links.map((link) => link.sourceId).sort()).toEqual(["quotes-es-002", "quotes-formula-003", "quotes-fw-001"]);

    const products = await Promise.all(
      links
        .sort((a, b) => a.sourceId.localeCompare(b.sourceId))
        .map((link) => getDraftProduct(connection.db, tenantId, membership, link.publicId)),
    );
    expect(
      products.map((product) => ({
        en: product.translations.en.displayName,
        ar: product.translations.ar.displayName,
        amountMinor: product.defaultVariant.amountMinor,
        currency: product.defaultVariant.currency,
      })),
    ).toEqual([
      { en: "Single Espresso", ar: "إسpresso مفرد", amountMinor: 1200, currency: "AED" },
      { en: "'=SUM(1,2)", ar: "'+formula", amountMinor: 900, currency: "AED" },
      { en: "Flat White", ar: "فلات وايت", amountMinor: 1800, currency: "AED" },
    ]);

    const csvAfter = await preview("quotes-synthetic.csv", readFileSync(CSV_PATH), "text/csv", "csv-preview-002");
    expect(csvAfter.status).toBe(200);
    expect(csvAfter.body.preview).toMatchObject({ createCount: 0, updateCount: 0, unchangedCount: 3, errorCount: 0 });
  });
});
