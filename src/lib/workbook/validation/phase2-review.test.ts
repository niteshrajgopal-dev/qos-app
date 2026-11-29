import { describe, expect, it } from "vitest";

import { reviewWorkbook, REVIEW_ENGINE_VERSION } from "@/lib/workbook/validation/review";
import { snapshotHashOf } from "@/lib/workbook/validation/snapshot";
import { seedRecords, snapshotFrom, qosInput } from "@/lib/workbook/validation/test-support";
import type { PlanDecision, ReviewRow, WorkbookReview } from "@/lib/workbook/validation/model";

/* QOS-200 review rules of the Phase 2 sheets, pure (no database): the active
   flag, standard units (D11), the recipe draft policy (D4) and the
   conflicts the snapshot can prove. */

type Row = Record<string, string>;
const TOKEN = "rv1.aaaaaaaaaaaaaaaaaaaaaa";

const UNIT_KG: Row = { unit_key: "unit_kg", qos_unit_id: "unit_kg", action: "skip", code: "kg", name: "Kilogram", name_ar: "كيلوغرام", standard_code: "kg", quantity_kind: "MASS", decimal_places: "3", active: "TRUE", expected_revision: TOKEN };
const UNIT_G: Row = { ...UNIT_KG, unit_key: "unit_g", qos_unit_id: "unit_g", code: "g", name: "Gram", name_ar: "غرام", standard_code: "g", decimal_places: "0" };
const SUPPLIER: Row = { supplier_key: "sup_1", qos_supplier_id: "sup_1", action: "skip", name: "Farm", active: "TRUE", expected_revision: TOKEN };
const ARCHIVED_SUPPLIER: Row = { ...SUPPLIER, supplier_key: "sup_2", qos_supplier_id: "sup_2", name: "Old farm", active: "FALSE" };
const WAREHOUSE: Row = { warehouse_key: "wh_1", qos_warehouse_id: "wh_1", action: "skip", branch_key: "loc_quotes_hbz", code: "MAIN", name: "Main", active: "TRUE", expected_revision: TOKEN };
const ITEM: Row = { ingredient_key: "item_milk", qos_ingredient_id: "item_milk", action: "skip", name_en: "Milk", ingredient_type: "PURCHASED", storage_unit_key: "unit_kg", recipe_unit_key: "unit_g", recipe_units_per_storage_unit: "1000", active: "TRUE", expected_revision: TOKEN };
const APPROVED: Row = { recipe_version_key: "recv_1", qos_recipe_version_id: "recv_1", action: "skip", recipe_key: "rec_latte", version_number: "1", name: "Latte", target_type: "SOLD_VARIANT", variant_key: "var_flat_white_regular", yield_quantity: "1", yield_unit_key: "unit_g", effective_from: "2026-11-01", expected_revision: TOKEN };
const DRAFT: Row = { ...APPROVED, recipe_version_key: "recv_2", qos_recipe_version_id: "recv_2", version_number: "2", effective_from: "" };
const LINE: Row = { recipe_line_key: "recl_1", qos_recipe_line_id: "recl_1", action: "skip", recipe_version_key: "recv_1", ingredient_key: "item_milk", quantity_recipe_units: "200", sort_order: "1", expected_revision: TOKEN };

function snapshot(records: Record<string, Row[]>) {
  return snapshotFrom({ records: { ...seedRecords(), ...records } });
}

function review(sheets: Record<string, Row[]>, records: Record<string, Row[]> = {}, typedLinks: Array<{ entityType: string; sourceKey: string; targetPublicId: string }> = []): WorkbookReview {
  return reviewWorkbook(qosInput(sheets), snapshotFrom({ records: { ...seedRecords(), ...records }, typedLinks }));
}

const rowOf = (result: WorkbookReview, sheet: string, key: string): ReviewRow => result.rows.find((row) => row.sheet === sheet && row.key === key)!;
const errors = (row: ReviewRow) => row.diagnostics.filter((entry) => entry.severity === "error").map((entry) => entry.params?.reason ?? entry.code);

describe("Phase 2 review rules", () => {
  it("is engine qos200.3", () => {
    expect(REVIEW_ENGINE_VERSION).toBe("qos200.3");
  });

  it("reads the active flag as archive and restore, and refuses an inactive create", () => {
    const result = review(
      {
        Suppliers: [
          { ...SUPPLIER, action: "update", active: "FALSE" },
          { ...ARCHIVED_SUPPLIER, action: "update", active: "TRUE" },
          { supplier_key: "s-new", action: "create", name: "New", active: "FALSE" },
        ],
      },
      { Suppliers: [SUPPLIER, ARCHIVED_SUPPLIER] },
    );
    expect(rowOf(result, "Suppliers", "sup_1")).toMatchObject({ classification: "update", operation: "archive" });
    expect(rowOf(result, "Suppliers", "sup_2")).toMatchObject({ classification: "update", operation: "restore" });
    expect(rowOf(result, "Suppliers", "s-new").classification).toBe("invalid");
    expect(errors(rowOf(result, "Suppliers", "s-new"))).toEqual(["create_inactive"]);
  });

  it("adds standard units by code or by name, refuses custom units without code or Arabic name, and resolves an existing standard unit by its code", () => {
    const result = review(
      {
        Units: [
          { unit_key: "u1", action: "create", name: "ml", quantity_kind: "VOLUME", decimal_places: "0", active: "TRUE" },
          { unit_key: "u2", action: "create", name: "Tray", quantity_kind: "PACK", decimal_places: "0", active: "TRUE" },
          { unit_key: "u3", action: "create", code: "tray", name: "Large tray", quantity_kind: "PACK", decimal_places: "0", active: "TRUE" },
          { unit_key: "u4", action: "create", standard_code: "kg", name: "Kilo", quantity_kind: "MASS", decimal_places: "3", active: "TRUE" },
          { unit_key: "u5", action: "create", name: "BATCH", code: "batch", name_ar: "دفعة", quantity_kind: "BATCH", decimal_places: "0", active: "TRUE" },
        ],
      },
      { Units: [UNIT_KG] },
    );
    expect(rowOf(result, "Units", "u1").classification).toBe("create");
    expect(errors(rowOf(result, "Units", "u2"))).toEqual(["code_required"]);
    expect(errors(rowOf(result, "Units", "u3"))).toEqual(["arabic_name_required"]);
    // The business already has kg: the row is that unit (D11), and its new name is an update, not a question.
    expect(rowOf(result, "Units", "u4")).toMatchObject({
      classification: "update",
      identity: expect.objectContaining({ via: "standard_code", targetPublicId: "unit_kg" }),
      changes: [expect.objectContaining({ column: "name", before: "Kilogram", after: "Kilo" })],
    });
    expect(rowOf(result, "Units", "u4").candidates).toBeUndefined();
    expect(rowOf(result, "Units", "u5").classification).toBe("create");
    // Code, kind and standard are fixed after create.
    const update = review({ Units: [{ ...UNIT_KG, action: "update", code: "kilo" }] }, { Units: [UNIT_KG] });
    expect(errors(rowOf(update, "Units", "unit_kg"))).toEqual(["immutable_field"]);
  });

  it("checks the storage to recipe factor against the standard conversion and types decimals and dates strictly", () => {
    const result = review(
      {
        Ingredients: [
          { ...ITEM, action: "update", recipe_units_per_storage_unit: "1001" },
          { ingredient_key: "i2", action: "create", name_en: "Flour", ingredient_type: "PURCHASED", storage_unit_key: "unit_kg", recipe_unit_key: "unit_g", recipe_units_per_storage_unit: "1000.0", reference_cost_per_storage_unit: "0", cost_effective_date: "2026-02-30", active: "TRUE" },
          { ingredient_key: "i3", action: "create", name_en: "Rice", ingredient_type: "PURCHASED", storage_unit_key: "unit_kg", recipe_unit_key: "unit_g", recipe_units_per_storage_unit: "0", active: "TRUE" },
        ],
      },
      { Units: [UNIT_KG, UNIT_G], Ingredients: [ITEM] },
    );
    expect(errors(rowOf(result, "Ingredients", "item_milk"))).toEqual(["factor_conflicts_with_standard"]);
    const flour = rowOf(result, "Ingredients", "i2");
    expect(errors(flour)).toEqual(["malformed_date"]);
    // "1000.0" is read exactly as 1000; "0" is a known zero cost, never blank.
    expect(flour.after).toMatchObject({ recipe_units_per_storage_unit: "1000", reference_cost_per_storage_unit: "0" });
    expect(errors(rowOf(result, "Ingredients", "i3"))).toEqual(["value_not_positive"]);
  });

  it("applies the draft policy: an approved version gets a draft, an open draft is a conflict, children need their recipe row", () => {
    const records = { Units: [UNIT_KG, UNIT_G], Ingredients: [ITEM], Recipes: [APPROVED], "Recipe Lines": [LINE] };
    const edited = review({ Recipes: [{ ...APPROVED, action: "update", yield_quantity: "2" }] }, records);
    expect(rowOf(edited, "Recipes", "recv_1")).toMatchObject({ classification: "update", operation: "update" });

    const withDraft = review({ Recipes: [{ ...APPROVED, action: "update", yield_quantity: "2" }] }, { ...records, Recipes: [APPROVED, DRAFT] });
    const conflict = rowOf(withDraft, "Recipes", "recv_1");
    expect(conflict).toMatchObject({ classification: "conflicting", candidates: [expect.objectContaining({ publicId: "recv_2" })] });
    expect(conflict.diagnostics).toContainEqual(expect.objectContaining({ code: "existing_record_conflict", params: expect.objectContaining({ reason: "draft_exists" }) }));
    const chosen = reviewWorkbook(qosInput({ Recipes: [{ ...APPROVED, action: "update", yield_quantity: "2" }] }), snapshot({ ...records, Recipes: [APPROVED, DRAFT] }), [
      { kind: "match_existing", sheet: "Recipes", row: 7, targetPublicId: "recv_2" },
    ]);
    expect(rowOf(chosen, "Recipes", "recv_1")).toMatchObject({ classification: "update", identity: expect.objectContaining({ targetPublicId: "recv_2" }) });

    const archived = review({ Recipes: [{ ...APPROVED, action: "archive" }] }, records);
    expect(errors(rowOf(archived, "Recipes", "recv_1"))).toEqual(["version_not_draft"]);

    const lineOnly = review({ "Recipe Lines": [{ ...LINE, action: "update", quantity_recipe_units: "250" }] }, records);
    expect(errors(rowOf(lineOnly, "Recipe Lines", "recl_1"))).toEqual(["recipe_draft_required"]);

    // An unchanged recipe row of the approved version becomes the update that makes the draft for its children.
    const withParent = review({ Recipes: [APPROVED], "Recipe Lines": [{ ...LINE, action: "update", quantity_recipe_units: "250" }] }, records);
    expect(rowOf(withParent, "Recipes", "recv_1")).toMatchObject({ classification: "skipped" });
    const promoted = review({ Recipes: [{ ...APPROVED, action: "update" }], "Recipe Lines": [{ ...LINE, action: "update", quantity_recipe_units: "250" }] }, records);
    expect(rowOf(promoted, "Recipes", "recv_1")).toMatchObject({ classification: "update", operation: "update", changes: [] });
    expect(rowOf(promoted, "Recipes", "recv_1").diagnostics).toContainEqual(expect.objectContaining({ code: "recipe_draft_created" }));
    expect(rowOf(promoted, "Recipe Lines", "recl_1")).toMatchObject({ classification: "update" });
  });

  it("keeps one open draft per recipe and one recipe link per sold variant", () => {
    const records = { Units: [UNIT_KG, UNIT_G], Recipes: [APPROVED] };
    const syrup: Row = { ...ITEM, ingredient_key: "item_syrup", qos_ingredient_id: "item_syrup", name_en: "Syrup", ingredient_type: "PREPARED" };
    const linkedVariant = review(
      { Recipes: [{ recipe_version_key: "a1", action: "create", recipe_key: "fam", name: "Mocha", target_type: "SOLD_VARIANT", yield_quantity: "1", yield_unit_key: "unit_g", variant_key: "var_flat_white_regular" }] },
      records,
    );
    expect(rowOf(linkedVariant, "Recipes", "a1")).toMatchObject({ classification: "conflicting", candidates: [expect.objectContaining({ publicId: "recv_1" })] });
    expect(rowOf(linkedVariant, "Recipes", "a1").diagnostics).toContainEqual(expect.objectContaining({ params: expect.objectContaining({ reason: "variant_linked_elsewhere" }) }));
    const twoNew = review(
      {
        Recipes: [
          { recipe_version_key: "b1", action: "create", recipe_key: "fam2", name: "Syrup", target_type: "PREPARED_ITEM", prepared_ingredient_key: "item_syrup", yield_quantity: "1", yield_unit_key: "unit_g" },
          { recipe_version_key: "b2", action: "create", recipe_key: "fam2", name: "Syrup batch", target_type: "PREPARED_ITEM", prepared_ingredient_key: "item_syrup", yield_quantity: "2", yield_unit_key: "unit_g" },
        ],
      },
      { ...records, Ingredients: [syrup] },
    );
    expect(rowOf(twoNew, "Recipes", "b1").diagnostics.filter((d) => d.severity !== "info")).toEqual([]);
    expect(rowOf(twoNew, "Recipes", "b1").classification).toBe("create");
    expect(errors(rowOf(twoNew, "Recipes", "b2"))).toEqual(["draft_exists"]);
    // A purchased item cannot be a prepared recipe's output.
    const purchased = review(
      { Recipes: [{ recipe_version_key: "c1", action: "create", recipe_key: "fam3", name: "Milk batch", target_type: "PREPARED_ITEM", prepared_ingredient_key: "item_milk", yield_quantity: "1", yield_unit_key: "unit_g" }] },
      { ...records, Ingredients: [ITEM] },
    );
    expect(errors(rowOf(purchased, "Recipes", "c1"))).toEqual(["output_item_not_prepared"]);
    // A new version of a linked family is not a name collision with its own versions.
    const linked = review(
      { Recipes: [{ recipe_version_key: "v-new", action: "create", recipe_key: "r-latte", name: "Latte", target_type: "SOLD_VARIANT", yield_quantity: "1", yield_unit_key: "unit_g" }] },
      records,
      [{ entityType: "recipe", sourceKey: "r-latte", targetPublicId: "rec_latte" }],
    );
    expect(rowOf(linked, "Recipes", "v-new")).toMatchObject({ classification: "create" });
  });

  it("keeps a warehouse with its branch and one active warehouse per branch", () => {
    const records = { Warehouses: [WAREHOUSE] };
    const result = review(
      {
        Warehouses: [
          { ...WAREHOUSE, action: "update", branch_key: "loc_quotes_hct" },
          { warehouse_key: "w-2", action: "create", branch_key: "loc_quotes_hbz", code: "TWO", name: "Two", active: "TRUE" },
          { warehouse_key: "w-3", action: "create", branch_key: "loc_quotes_hct", code: "THREE", name: "Three", active: "TRUE" },
          { warehouse_key: "w-4", action: "create", branch_key: "loc_quotes_hct", code: "FOUR", name: "Four", active: "TRUE" },
        ],
      },
      records,
    );
    expect(errors(rowOf(result, "Warehouses", "wh_1"))).toEqual(["location_immutable"]);
    expect(rowOf(result, "Warehouses", "w-2").classification).toBe("conflicting");
    expect(rowOf(result, "Warehouses", "w-3").classification).toBe("create");
    expect(errors(rowOf(result, "Warehouses", "w-4"))).toEqual(["warehouse_branch_taken"]);
  });

  it("checks effect shapes, keeps deferred step and line columns with their owner and never proposes them", () => {
    const records = { Units: [UNIT_KG, UNIT_G], Ingredients: [ITEM], Recipes: [DRAFT] };
    const result = review(
      {
        "Recipe Lines": [{ recipe_line_key: "l1", action: "create", recipe_version_key: "recv_2", ingredient_key: "item_milk", quantity_recipe_units: "2.5", sort_order: "1", notes: "warm" }],
        "Prep Steps": [{ prep_step_key: "p1", action: "create", recipe_version_key: "recv_2", step_number: "1", title: "Steam", instruction: "Steam it", expected_minutes: "2", checkpoint_required: "TRUE" }],
        "Modifier Effects": [
          { effect_key: "e1", action: "create", modifier_option_key: "opt_oat", recipe_version_key: "recv_2", effect_type: "ADD", target_recipe_line_key: "l1", ingredient_key: "item_milk", quantity_per_sold_unit: "1" },
          { effect_key: "e2", action: "create", modifier_option_key: "opt_oat", recipe_version_key: "recv_2", effect_type: "REMOVE", target_recipe_line_key: "l1", ingredient_key: "item_milk" },
        ],
      },
      records,
    );
    // The recipe unit g allows no decimal places.
    expect(errors(rowOf(result, "Recipe Lines", "l1"))).toEqual(["quantity_too_precise"]);
    const step = rowOf(result, "Prep Steps", "p1");
    expect(step.classification).toBe("create");
    expect(step.deferredFields.map((field) => field.column).sort()).toEqual(["checkpoint_required", "expected_minutes", "title"]);
    expect(Object.keys(step.after ?? {})).not.toEqual(expect.arrayContaining(["title"]));
    expect(rowOf(result, "Recipe Lines", "l1").deferredFields).toEqual([
      { column: "notes", value: "warm", owner: "Recipe editor: line notes have no field yet; line labels are edited in the recipe editor" },
    ]);
    expect(errors(rowOf(result, "Modifier Effects", "e1"))).toEqual(["target_line_not_allowed"]);
    expect(errors(rowOf(result, "Modifier Effects", "e2"))).toEqual(["effect_item_not_allowed"]);
  });
  describe("an open draft reached through a workbook key (QOS-200 follow-up)", () => {
    const records = { Units: [UNIT_KG, UNIT_G], Ingredients: [ITEM], Recipes: [APPROVED, DRAFT] };
    const template = { keysVerified: false, isExport: false };
    const keyLink = { entityType: "recipe_version", sourceKey: "rv-1", targetPublicId: "recv_2", planId: "plan-a" };
    const edit = { recipe_version_key: "rv-1", action: "update", yield_quantity: "2" };

    it("is Conflicting with that draft for a new upload; the plan that moved the key follows it; choosing the draft resolves it", () => {
      const source = { records: { ...seedRecords(), ...records }, typedLinks: [keyLink] };
      const fresh = reviewWorkbook(qosInput({ Recipes: [edit] }, template), snapshotFrom(source));
      const conflict = rowOf(fresh, "Recipes", "rv-1");
      expect(conflict).toMatchObject({ classification: "conflicting", candidates: [expect.objectContaining({ publicId: "recv_2" })] });
      expect(conflict.diagnostics).toContainEqual(expect.objectContaining({ code: "existing_record_conflict", params: expect.objectContaining({ reason: "draft_exists" }) }));

      const retry = reviewWorkbook(qosInput({ Recipes: [edit] }, template), snapshotFrom(source), [], { planId: "plan-a" });
      expect(rowOf(retry, "Recipes", "rv-1")).toMatchObject({ classification: "update", identity: expect.objectContaining({ targetPublicId: "recv_2" }) });

      const chosen = reviewWorkbook(qosInput({ Recipes: [edit] }, template), snapshotFrom(source), [{ kind: "match_existing", sheet: "Recipes", row: 7, key: "rv-1", targetPublicId: "recv_2" }]);
      expect(rowOf(chosen, "Recipes", "rv-1")).toMatchObject({ classification: "update", identity: expect.objectContaining({ targetPublicId: "recv_2" }) });

      // A link with no known plan is never treated as this plan's.
      const unknown = reviewWorkbook(qosInput({ Recipes: [edit] }, template), snapshotFrom({ ...source, typedLinks: [{ ...keyLink, planId: null }] }), [], { planId: "plan-a" });
      expect(rowOf(unknown, "Recipes", "rv-1").classification).toBe("conflicting");
    });

    it("does not follow an approved version named by id to a draft another plan made", () => {
      const source = { records: { ...seedRecords(), ...records }, typedLinks: [{ entityType: "recipe_version", sourceKey: "recv_1", targetPublicId: "recv_2", planId: "plan-a" }] };
      const row = { ...APPROVED, action: "update", yield_quantity: "2" };
      const fresh = reviewWorkbook(qosInput({ Recipes: [row] }), snapshotFrom(source));
      expect(rowOf(fresh, "Recipes", "recv_1")).toMatchObject({ classification: "conflicting", candidates: [expect.objectContaining({ publicId: "recv_2" })] });
      const retry = reviewWorkbook(qosInput({ Recipes: [row] }), snapshotFrom(source), [], { planId: "plan-a" });
      expect(rowOf(retry, "Recipes", "recv_1")).toMatchObject({ classification: "update", identity: expect.objectContaining({ targetPublicId: "recv_2" }) });
    });

    it("matches a child row whose link still names the approved version's record to its copy on the draft", () => {
      const copy: Row = { ...LINE, recipe_line_key: "recl_2", qos_recipe_line_id: "recl_2", recipe_version_key: "recv_2" };
      const source = {
        records: { ...seedRecords(), ...records, "Recipe Lines": [LINE, copy] },
        typedLinks: [keyLink, { entityType: "recipe_line", sourceKey: "l-1", targetPublicId: "recl_1", planId: "plan-a" }],
      };
      const sheets = { Recipes: [edit], "Recipe Lines": [{ recipe_line_key: "l-1", action: "update", recipe_version_key: "rv-1", quantity_recipe_units: "250" }] };
      const retry = reviewWorkbook(qosInput(sheets, template), snapshotFrom(source), [], { planId: "plan-a" });
      expect(rowOf(retry, "Recipe Lines", "l-1")).toMatchObject({ classification: "update", identity: expect.objectContaining({ targetPublicId: "recl_2" }) });
      expect(rowOf(retry, "Recipe Lines", "l-1").changes).toEqual([expect.objectContaining({ column: "quantity_recipe_units", before: "200", after: "250" })]);
      // A new upload: the recipe row is Conflicting and its line waits for that decision.
      const fresh = reviewWorkbook(qosInput(sheets, template), snapshotFrom(source));
      expect(rowOf(fresh, "Recipes", "rv-1").classification).toBe("conflicting");
      expect(rowOf(fresh, "Recipe Lines", "l-1")).toMatchObject({ classification: "blocked" });
    });

    it("keeps the snapshot hash independent of which plan wrote a link", () => {
      const base = { records: { ...seedRecords(), ...records }, permittedBranches: [], brandPublicId: "brd_quotes" };
      expect(snapshotHashOf({ ...base, typedLinks: [keyLink] })).toBe(snapshotHashOf({ ...base, typedLinks: [{ ...keyLink, planId: undefined }] }));
    });
  });
});

describe("a Units row that names a standard unit the business has (QOS-200 follow-up 2)", () => {
  const template = { keysVerified: false, isExport: false };
  const UNIT_BOX: Row = { unit_key: "unit_box", qos_unit_id: "unit_box", action: "skip", code: "box", name: "Box", name_ar: "صندوق", standard_code: "", quantity_kind: "PACK", decimal_places: "0", active: "TRUE", expected_revision: TOKEN };
  const kgRow = (key: string, values: Row = {}) => ({ unit_key: key, action: "create", name: "kg", quantity_kind: "MASS", decimal_places: "3", active: "TRUE", ...values });
  const units = (rows: Row[], records: Row[] = [UNIT_KG, UNIT_G], decisions: PlanDecision[] = [], typedLinks: Array<{ entityType: string; sourceKey: string; targetPublicId: string }> = []) =>
    reviewWorkbook(qosInput({ Units: rows }, template), snapshotFrom({ records: { ...seedRecords(), Units: records }, typedLinks }), decisions);

  it("resolves the row to that unit by code or exact English name, with no decision, on every upload", () => {
    for (const values of [{}, { name: "Kilogram" }, { name: "KG" }, { name: "Kilo", standard_code: "kg" }] as Row[]) {
      const result = units([kgRow("u-kg", values)]);
      const unit = rowOf(result, "Units", "u-kg");
      expect(unit.identity, JSON.stringify(values)).toMatchObject({ via: "standard_code", targetPublicId: "unit_kg" });
      expect(unit.classification, JSON.stringify(values)).toBe(values.name === "Kilo" ? "update" : "unchanged");
      expect(result.counts.conflicting).toBe(0);
    }
    const gram = units([{ unit_key: "u-g", action: "create", name: "Gram", standard_code: "g", quantity_kind: "MASS", decimal_places: "0", active: "TRUE" }]);
    expect(rowOf(gram, "Units", "u-g")).toMatchObject({ classification: "unchanged", identity: expect.objectContaining({ via: "standard_code", targetPublicId: "unit_g" }) });
    // A key-only update row without a QOS id is that unit too.
    const update = units([{ unit_key: "u-kg", action: "update", name: "kg", decimal_places: "3" }]);
    expect(rowOf(update, "Units", "u-kg")).toMatchObject({ classification: "unchanged", identity: expect.objectContaining({ via: "standard_code", targetPublicId: "unit_kg" }) });
    const places = units([{ unit_key: "u-kg", action: "update", name: "kg", decimal_places: "2" }]);
    expect(rowOf(places, "Units", "u-kg")).toMatchObject({ classification: "update", changes: [expect.objectContaining({ column: "decimal_places", before: "3", after: "2" })] });
  });

  it("anchors a skip row, so an ingredient that names its key uses that unit", () => {
    const result = reviewWorkbook(
      qosInput(
        {
          Units: [{ unit_key: "u-kg", action: "skip", name: "kg" }],
          Ingredients: [{ ingredient_key: "i-flour", action: "create", name_en: "Flour", ingredient_type: "PURCHASED", storage_unit_key: "u-kg", recipe_unit_key: "u-kg", recipe_units_per_storage_unit: "1", active: "TRUE" }],
        },
        template,
      ),
      snapshotFrom({ records: { ...seedRecords(), Units: [UNIT_KG, UNIT_G] } }),
    );
    expect(rowOf(result, "Units", "u-kg")).toMatchObject({ classification: "skipped", identity: expect.objectContaining({ targetPublicId: "unit_kg" }) });
    const flour = rowOf(result, "Ingredients", "i-flour");
    expect(flour.classification).toBe("create");
    expect(flour.after).toMatchObject({ storage_unit_key: "unit_kg", recipe_unit_key: "unit_kg" });
  });

  it("still asks when the business lacks the standard unit and a custom unit has its name, and a live link wins", () => {
    const customGram: Row = { ...UNIT_BOX, unit_key: "unit_gram", qos_unit_id: "unit_gram", code: "gram", name: "Gram", name_ar: "غرام" };
    const loose = units([{ unit_key: "u-g", action: "create", name: "Gram", quantity_kind: "MASS", decimal_places: "0", active: "TRUE" }], [UNIT_KG, customGram]);
    const gram = rowOf(loose, "Units", "u-g");
    expect(gram).toMatchObject({ classification: "conflicting", candidates: [expect.objectContaining({ publicId: "unit_gram" })] });
    expect(gram.diagnostics).toContainEqual(expect.objectContaining({ code: "name_collision" }));
    const linked = units([kgRow("u-kg")], [UNIT_KG, UNIT_G, UNIT_BOX], [], [{ entityType: "unit", sourceKey: "u-kg", targetPublicId: "unit_box" }]);
    expect(rowOf(linked, "Units", "u-kg").identity).toMatchObject({ via: "source_link", targetPublicId: "unit_box" });
  });

  it("keeps a Match existing decision that names the same unit and rejects any other choice", () => {
    const decide = (decision: PlanDecision) => rowOf(units([kgRow("u-kg")], [UNIT_KG, UNIT_G], [decision]), "Units", "u-kg");
    const same = decide({ kind: "match_existing", sheet: "Units", row: 7, key: "u-kg", targetPublicId: "unit_kg" });
    expect(same).toMatchObject({ classification: "unchanged", decision: expect.objectContaining({ kind: "match_existing", targetPublicId: "unit_kg" }) });
    for (const decision of [
      { kind: "match_existing" as const, sheet: "Units", row: 7, key: "u-kg", targetPublicId: "unit_g" },
      { kind: "create_new" as const, sheet: "Units", row: 7, key: "u-kg" },
    ]) {
      const rejected = decide(decision);
      expect(rejected, decision.kind).toMatchObject({ classification: "unchanged", decision: null, identity: expect.objectContaining({ targetPublicId: "unit_kg" }) });
      expect(rejected.diagnostics).toContainEqual(expect.objectContaining({ code: "decision_rejected", params: expect.objectContaining({ kind: decision.kind, reason: "standard_unit" }) }));
    }
  });
});

describe("a key whose record was discarded (QOS-200 follow-up 2)", () => {
  const template = { keysVerified: false, isExport: false };
  const STEP: Row = { prep_step_key: "recs_1", qos_prep_step_id: "recs_1", action: "skip", recipe_version_key: "recv_1", step_number: "1", title: "", instruction: "Steam", expected_minutes: "", checkpoint_required: "", notes: "", expected_revision: TOKEN };
  const EFFECT: Row = { effect_key: "eff_1", qos_effect_id: "eff_1", action: "skip", modifier_option_key: "opt_oat", recipe_version_key: "recv_1", effect_type: "ADD", target_recipe_line_key: "", ingredient_key: "item_milk", quantity_per_sold_unit: "5", notes: "", expected_revision: TOKEN };
  const records = { Units: [UNIT_KG, UNIT_G], Ingredients: [ITEM], Recipes: [APPROVED], "Recipe Lines": [LINE], "Prep Steps": [STEP], "Modifier Effects": [EFFECT] };
  // Every key once named a record of the discarded draft recv_9; only the family link is live.
  const links = [
    { entityType: "recipe", sourceKey: "r-latte", targetPublicId: "rec_latte" },
    { entityType: "recipe_version", sourceKey: "rv-1", targetPublicId: "recv_9" },
    { entityType: "recipe_line", sourceKey: "l-1", targetPublicId: "recl_9" },
    { entityType: "prep_step", sourceKey: "s-1", targetPublicId: "recs_9" },
    { entityType: "modifier_effect", sourceKey: "e-1", targetPublicId: "eff_9" },
    { entityType: "unit", sourceKey: "u-g", targetPublicId: "unit_g" },
  ];
  // A full create row names its yield unit by key; QOS linked that key earlier.
  const GRAM = { unit_key: "u-g", action: "update", decimal_places: "0" };
  // What those discarded records were, as the snapshot loader reads them.
  const staleChildren = [
    { publicId: "recl_9", family: "rec_latte", ingredient: "item_milk" },
    { publicId: "recs_9", family: "rec_latte", stepNumber: "1" },
    { publicId: "eff_9", family: "rec_latte", option: "opt_oat", effectType: "ADD", ingredient: "item_milk", baseIngredient: "" },
  ];
  const recipe = (values: Row = {}) => ({ recipe_version_key: "rv-1", action: "update", recipe_key: "r-latte", yield_quantity: "1", ...values });
  const line = (values: Row = {}) => ({ recipe_line_key: "l-1", action: "update", recipe_version_key: "rv-1", quantity_recipe_units: "200", ...values });
  const step = (values: Row = {}) => ({ prep_step_key: "s-1", action: "update", recipe_version_key: "rv-1", instruction: "Steam", ...values });
  const effect = (values: Row = {}) => ({ effect_key: "e-1", action: "update", recipe_version_key: "rv-1", quantity_per_sold_unit: "5", ...values });
  const run = (sheets: Record<string, Row[]>, options: { records?: Record<string, Row[]>; typedLinks?: typeof links; decisions?: PlanDecision[] } = {}) =>
    reviewWorkbook(
      qosInput(sheets, template),
      snapshotFrom({ records: { ...seedRecords(), ...(options.records ?? records) }, typedLinks: options.typedLinks ?? links, staleChildren }),
      options.decisions ?? [],
    );

  it("keeps a link whose record is not exported out of the live links, and out of the snapshot hash", () => {
    const source = { records: { ...seedRecords(), ...records }, permittedBranches: [], brandPublicId: "brd_quotes" };
    const snapshot = snapshotFrom({ records: source.records, typedLinks: links });
    expect(snapshot.typedLinks.get("Recipes")?.has("rv-1")).toBeFalsy();
    expect(snapshot.staleLinks.get("Recipes")?.get("rv-1")).toBe("recv_9");
    expect(snapshot.staleLinks.get("Recipe Lines")?.get("l-1")).toBe("recl_9");
    expect(snapshot.staleLinks.has("Recipes:recipe_key")).toBe(false);
    const live = links.filter((link) => !link.targetPublicId.endsWith("_9"));
    expect(snapshotHashOf({ ...source, typedLinks: links })).toBe(snapshotHashOf({ ...source, typedLinks: live }));
    expect(snapshot.snapshotHash).toBe(snapshotFrom({ records: source.records, typedLinks: live }).snapshotHash);
  });

  it("points a Recipes row at its family's current approved version: equal is unchanged, a change is an update", () => {
    const same = rowOf(run({ Recipes: [recipe()] }), "Recipes", "rv-1");
    expect(same).toMatchObject({ classification: "unchanged", identity: expect.objectContaining({ targetPublicId: "recv_1", via: "source_link" }) });
    expect(rowOf(run({ Recipes: [recipe({ yield_quantity: "2" })] }), "Recipes", "rv-1")).toMatchObject({
      classification: "update",
      identity: expect.objectContaining({ targetPublicId: "recv_1" }),
      changes: [expect.objectContaining({ column: "yield_quantity", before: "1", after: "2" })],
    });
    const full = recipe({ action: "create", version_number: "1", name: "Latte", target_type: "SOLD_VARIANT", yield_unit_key: "u-g" });
    expect(rowOf(run({ Units: [GRAM], Recipes: [full] }), "Recipes", "rv-1")).toMatchObject({ classification: "unchanged", identity: expect.objectContaining({ targetPublicId: "recv_1" }) });
    // The newest approved version is the current one when none is open-ended.
    const closed = { ...APPROVED, effective_to: "2026-11-20" };
    const newer = { ...APPROVED, recipe_version_key: "recv_3", qos_recipe_version_id: "recv_3", version_number: "3", effective_from: "2026-11-20", effective_to: "2026-11-25" };
    expect(rowOf(run({ Recipes: [recipe()] }, { records: { ...records, Recipes: [closed, newer] } }), "Recipes", "rv-1").identity.targetPublicId).toBe("recv_3");
  });

  it("points line, step and effect keys at their counterparts on that version, from the row or from what the key named", () => {
    const sheets = { Recipes: [recipe()], "Recipe Lines": [line()], "Prep Steps": [step()], "Modifier Effects": [effect()] };
    const same = run(sheets);
    expect(rowOf(same, "Recipe Lines", "l-1")).toMatchObject({ classification: "unchanged", identity: expect.objectContaining({ targetPublicId: "recl_1", via: "endpoints" }) });
    expect(rowOf(same, "Prep Steps", "s-1")).toMatchObject({ classification: "unchanged", identity: expect.objectContaining({ targetPublicId: "recs_1", via: "endpoints" }) });
    expect(rowOf(same, "Modifier Effects", "e-1")).toMatchObject({ classification: "unchanged", identity: expect.objectContaining({ targetPublicId: "eff_1", via: "endpoints" }) });
    expect(rowOf(same, "Recipes", "rv-1").classification).toBe("unchanged");
    expect(same.counts).toMatchObject({ create: 0, invalid: 0, conflicting: 0 });

    // A changed line makes its recipe row the update that creates the draft.
    const changed = run({ ...sheets, "Recipe Lines": [line({ quantity_recipe_units: "250" })] });
    expect(rowOf(changed, "Recipe Lines", "l-1")).toMatchObject({ classification: "update", identity: expect.objectContaining({ targetPublicId: "recl_1" }) });
    expect(rowOf(changed, "Recipes", "rv-1")).toMatchObject({ classification: "update", identity: expect.objectContaining({ targetPublicId: "recv_1" }) });
    expect(rowOf(changed, "Recipes", "rv-1").diagnostics).toContainEqual(expect.objectContaining({ code: "recipe_draft_created" }));

    // Without the loader's facts, the row's own values find the counterpart.
    const fromRow = reviewWorkbook(
      qosInput({ Recipes: [recipe()], "Prep Steps": [step({ step_number: "1" })] }, template),
      snapshotFrom({ records: { ...seedRecords(), ...records }, typedLinks: links }),
    );
    expect(rowOf(fromRow, "Prep Steps", "s-1")).toMatchObject({ classification: "unchanged", identity: expect.objectContaining({ targetPublicId: "recs_1" }) });
  });

  it("keeps today's rules when there is no counterpart: a create row adds it, an update row cannot be matched", () => {
    const create = run({ Recipes: [recipe()], "Prep Steps": [step({ action: "create", step_number: "2", instruction: "Pour" })] }, { records: { ...records, "Prep Steps": [] } });
    expect(rowOf(create, "Prep Steps", "s-1").classification).toBe("create");
    // The new step makes the recipe row the update that creates the draft it is added to.
    expect(rowOf(create, "Recipes", "rv-1")).toMatchObject({ classification: "update", identity: expect.objectContaining({ targetPublicId: "recv_1" }) });
    const update = run({ Recipes: [recipe()], "Prep Steps": [step({ instruction: "Pour" })] }, { records: { ...records, "Prep Steps": [] } });
    expect(rowOf(update, "Prep Steps", "s-1").classification).toBe("invalid");
    expect(errors(rowOf(update, "Prep Steps", "s-1"))).toEqual(["update_requires_id"]);
  });

  it("makes a change Conflicting with the family's open draft and blocks its children until it is chosen", () => {
    const withDraft = { ...records, Recipes: [APPROVED, DRAFT] };
    const sheets = { Recipes: [recipe({ yield_quantity: "2" })], "Recipe Lines": [line({ quantity_recipe_units: "250" })] };
    expect(rowOf(run({ Recipes: [recipe()] }, { records: withDraft }), "Recipes", "rv-1").classification).toBe("unchanged");
    const conflicted = run(sheets, { records: withDraft });
    const parent = rowOf(conflicted, "Recipes", "rv-1");
    expect(parent).toMatchObject({ classification: "conflicting", candidates: [expect.objectContaining({ publicId: "recv_2" })] });
    expect(parent.diagnostics).toContainEqual(expect.objectContaining({ code: "existing_record_conflict", params: expect.objectContaining({ reason: "draft_exists" }) }));
    expect(rowOf(conflicted, "Recipe Lines", "l-1")).toMatchObject({ classification: "blocked" });
    const chosen = run(sheets, { records: withDraft, decisions: [{ kind: "match_existing", sheet: "Recipes", row: 7, key: "rv-1", targetPublicId: "recv_2" }] });
    expect(rowOf(chosen, "Recipes", "rv-1")).toMatchObject({ classification: "update", identity: expect.objectContaining({ targetPublicId: "recv_2" }) });
  });

  it("makes a family with only an open draft Conflicting with that draft", () => {
    const onlyDraft = { ...records, Recipes: [DRAFT], "Recipe Lines": [], "Prep Steps": [], "Modifier Effects": [] };
    const sheets = { Recipes: [recipe()], "Recipe Lines": [line()] };
    const result = run(sheets, { records: onlyDraft });
    expect(rowOf(result, "Recipes", "rv-1")).toMatchObject({ classification: "conflicting", candidates: [expect.objectContaining({ publicId: "recv_2" })] });
    expect(rowOf(result, "Recipe Lines", "l-1")).toMatchObject({ classification: "blocked" });
    const chosen = run({ Recipes: [recipe()] }, { records: onlyDraft, decisions: [{ kind: "match_existing", sheet: "Recipes", row: 7, key: "rv-1", targetPublicId: "recv_2" }] });
    expect(rowOf(chosen, "Recipes", "rv-1")).toMatchObject({ classification: "unchanged", identity: expect.objectContaining({ targetPublicId: "recv_2" }) });
  });

  it("keeps today's rules for an unknown family, a blank recipe key and a key QOS never linked", () => {
    const unknownFamily = run({ Recipes: [recipe({ recipe_key: "r-other" })] });
    expect(errors(rowOf(unknownFamily, "Recipes", "rv-1"))).toEqual(["update_requires_id"]);
    const blank = run({ Recipes: [recipe({ recipe_key: "" })] });
    expect(rowOf(blank, "Recipes", "rv-1").classification).toBe("invalid");
    const neverLinked = run({ Units: [GRAM], Recipes: [{ ...recipe({ action: "create", name: "Latte", target_type: "SOLD_VARIANT", yield_unit_key: "u-g" }), recipe_version_key: "rv-new" }] });
    expect(rowOf(neverLinked, "Recipes", "rv-new")).toMatchObject({ classification: "create", identity: expect.objectContaining({ targetPublicId: null }) });
  });
});
