import test from "node:test";
import assert from "node:assert/strict";
import { classifyOperation, classifyTool, executionCatalog } from "./execution.js";

test("classifies background Accessibility without promoting it to foreground", () => {
  assert.equal(classifyTool("garageband_ax_snapshot"), "background_safe");
  assert.equal(classifyTool("garageband_ax_action", { action: "AXPress" }), "background_safe");
});

test("classifies global input and dialogs as foreground", () => {
  assert.equal(classifyTool("garageband_mouse_drag"), "foreground_required");
  assert.equal(classifyTool("garageband_export_workflow", { action: "export_format" }), "foreground_required");
});

test("destructive flags override ordinary tool classification", () => {
  assert.equal(classifyTool("garageband_project_workflow", { action: "close_front_document" }), "destructive");
  assert.equal(classifyTool("garageband_project_file", { action: "save_as", overwrite: true }), "destructive");
});

test("unknown tools fail closed", () => {
  assert.throws(() => classifyTool("garageband_unreviewed_tool"), /no production execution classification/);
  assert.equal(classifyOperation("critique", {}), "background_safe");
});

test("all 83 MCP tools have an explicit production classification", () => {
  assert.equal(executionCatalog().length, 83);
});
