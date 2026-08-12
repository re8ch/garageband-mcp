import type { ExecutionLevel, JobOperation } from "./types.js";

const backgroundSafeTools = new Set([
  "garageband_ax_is_trusted",
  "garageband_interface_audit",
  "garageband_applescript_dictionary",
  "garageband_applescript",
  "garageband_project_session",
  "garageband_tracks",
  "garageband_regions",
  "garageband_control_bar",
  "garageband_project_settings",
  "garageband_visual_state",
  "garageband_windows",
  "garageband_screenshot",
  "garageband_ui_inventory",
  "garageband_ax_snapshot",
  "garageband_ax_describe",
  "garageband_ax_find",
  "garageband_ax_wait",
  "garageband_ax_press",
  "garageband_ax_action",
  "garageband_ax_set_value",
  "garageband_ax_focus",
  "garageband_audio_devices",
  "garageband_audio_units",
  "garageband_midi_topology",
  "garageband_midi_destinations",
  "garageband_send_midi",
  "garageband_create_midi_file",
  "garageband_media_file",
  "garageband_project_discovery",
  "garageband_project_package",
  "garageband_loop_library",
  "garageband_loop_database",
  "garageband_sound_library",
  "garageband_patch_library",
  "garageband_project_templates",
  "garageband_app_bundle",
  "garageband_music_app_resources",
  "garageband_asset_catalogs",
  "garageband_launch_services",
  "garageband_bundled_components",
  "garageband_control_surfaces",
  "garageband_user_state",
  "garageband_projectdata",
  "garageband_capability_map",
  "garageband_security_profile",
  "garageband_spotlight",
  "garageband_quicklook",
  "garageband_help_resources",
  "garageband_nib_resources",
  "garageband_preferences",
  "garageband_localized_resources",
  "garageband_key_commands"
]);

const foregroundTools = new Set([
  "garageband_launch",
  "garageband_open_file",
  "garageband_project_chooser",
  "garageband_new_track",
  "garageband_view_options",
  "garageband_recording_options",
  "garageband_mix_options",
  "garageband_track_workflow",
  "garageband_track_operation",
  "garageband_region_workflow",
  "garageband_mix_workflow",
  "garageband_panel_workflow",
  "garageband_library",
  "garageband_movie",
  "garageband_record_midi_take",
  "garageband_click_menu",
  "garageband_menu_snapshot",
  "garageband_menu_command_index",
  "garageband_command_palette",
  "garageband_execute_menu_command",
  "garageband_keystroke",
  "garageband_transport",
  "garageband_type_text",
  "garageband_paste_text",
  "garageband_mouse_click",
  "garageband_mouse_drag",
  "garageband_scroll",
  "garageband_import_workflow",
  "garageband_export_workflow",
  "garageband_project_file",
  "garageband_project_workflow"
]);

const destructiveActions = new Set([
  "delete",
  "delete_selected",
  "delete_track",
  "terminate",
  "relaunch",
  "quit",
  "close_front_document",
  "remove_movie",
  "save_as"
]);

export function classifyTool(tool: string, args: Record<string, unknown> = {}): ExecutionLevel {
  const action = typeof args.action === "string" ? args.action : "";
  if (destructiveActions.has(action) || args.allowDestructive === true || args.overwrite === true) return "destructive";
  if (backgroundSafeTools.has(tool)) return "background_safe";
  if (foregroundTools.has(tool)) return "foreground_required";
  throw new Error(`Tool has no production execution classification: ${tool}`);
}

export function classifyOperation(operation: JobOperation, payload: Record<string, unknown>): ExecutionLevel {
  if (operation === "critique") return "background_safe";
  if (operation === "edit" && typeof payload.tool === "string") {
    return classifyTool(payload.tool, (payload.arguments as Record<string, unknown> | undefined) ?? {});
  }
  if (operation === "create" && payload.overwrite === true) return "destructive";
  return "foreground_required";
}

export function expectedImpact(operation: JobOperation): string {
  const impacts: Record<JobOperation, string> = {
    create: "Creates an isolated GarageBand project working copy.",
    edit: "Changes the active project using a classified semantic GarageBand command.",
    import: "Imports a validated media asset into the active project working copy.",
    export: "Renders the active project and writes a validated delivery artifact.",
    critique: "Reads an audio artifact and writes a structured aesthetic critique."
  };
  return impacts[operation];
}

export const semanticToolAllowlist = new Set([
  ...backgroundSafeTools,
  ...foregroundTools
]);

export function executionCatalog() {
  return [...semanticToolAllowlist].sort().map((tool) => ({
    tool,
    level: backgroundSafeTools.has(tool) ? "background_safe" as const : "foreground_required" as const
  }));
}
