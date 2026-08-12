# GarageBand MCP

AI-facing MCP server and UI agent for GarageBand on macOS.

It combines four control planes:

- Native Accessibility API / `AXUIElement` for observing and pressing GarageBand UI controls.
- CoreGraphics keyboard, text, mouse, drag, and scroll events for controls that do not expose useful AX actions.
- CoreAudio hardware discovery for recording/playback input and output devices.
- CoreMIDI for sending live MIDI events to an IAC Driver bus or other virtual MIDI destination.
- Standard MIDI file generation for headless arrangement drafts that can be opened in GarageBand.
- AudioToolbox / AudioComponent discovery for installed AudioUnit instruments, effects, generators, and MIDI processors.
- GarageBand.app bundle inspection for declared document types, UTIs, executable metadata, and bundled resources.
- GarageBand Apple Music Apps resource framework inspection for MAResources, MAResourcesGB, and shared plug-in resources.
- GarageBand compiled CoreUI asset catalog (`.car`) inspection through `assetutil`.
- macOS LaunchServices registration and file-association inspection for GarageBand document types, UTIs, extensions, and claims.
- GarageBand.app code-signing, entitlement, privacy usage-description, and extended-attribute inspection.
- GarageBand.app bundled component inspection for frameworks, MIDI device plug-ins, QuickLook/Thumbnail extensions, and Spotlight importers.
- GarageBand bundled MIDI Device Plug-in/control-surface inspection for Logic Remote and iControl.
- macOS Spotlight importer, `mdfind`, and `mdls` metadata search for GarageBand projects, templates, lessons, Logic projects, audio, and movies.
- macOS Quick Look extension discovery plus guarded `qlmanage` thumbnail generation for GarageBand project previews.
- GarageBand bundled Help menu, Quick Help, overlay help, What's New, and local HTML help search.
- GarageBand compiled NIB UI resource listing/search for dialogs, preferences, editors, export/share sheets, panels, and lesson views.
- GarageBand/Logic user defaults plist discovery for headless preference and recent-state inspection.
- GarageBand.app localized resource search for menu strings, Quick Help, alerts, preference labels, and UI text.
- GarageBand/Logic key-command profile and Touch Bar command-id metadata inspection.
- Apple Loops filesystem discovery for installed GarageBand loop assets.
- GarageBand/Logic patch package, channel strip, plug-in setting, and AudioUnit preset discovery.
- Audio Music Apps loop database queries for GarageBand/Logic loop-browser metadata.
- GarageBand/Logic Sound Library discovery for installed samples, instruments, presets, lessons, tag pools, and databases.

GarageBand does not expose a full DAW scripting API for tracks, regions, notes, or plug-ins. This project therefore covers GarageBand through the surfaces macOS actually makes available:

- direct document launch/open through `NSWorkspace`;
- every visible accessible control through generic AX tree inspection and action dispatch;
- visual window inspection through CoreGraphics screenshots;
- menus through menu discovery and menu-path clicking;
- keyboard shortcuts, text entry, pointer clicks, drags, and scrolls;
- live MIDI through CoreMIDI/IAC;
- audio input/output device discovery through CoreAudio;
- generated MIDI files for importable headless arrangement drafts.
- installed AudioUnit discovery through AudioToolbox.
- installed GarageBand.app Info.plist/document-type/resource inspection through the app bundle.
- installed Apple Music Apps resource frameworks and mapping plists used by GarageBand UI, editors, mixer, score, drummer, keyboard, and plug-in controls.
- installed `.car` asset catalogs for app/framework colors, glyphs, icons, plug-in UI assets, mixer controls, and appearance resources.
- installed LaunchServices registration for GarageBand document/package types and file associations.
- installed GarageBand.app code-signing, entitlement, sandbox, iCloud, privacy usage-description, and extended-attribute inspection.
- installed bundled frameworks, app extensions, MIDI device plug-ins, and Spotlight importers.
- installed MIDI Device Plug-ins/control-surface bundles such as Logic Remote and iControl, including executable string summaries for transport/control paths.
- installed Spotlight importers plus system-indexed GarageBand/Logic project and media metadata.
- installed Quick Look/Thumbnail extensions plus guarded project thumbnail generation and preview-asset inspection.
- installed GarageBand Help menu, Quick Help, overlay help, What's New, and local HTML help resources.
- installed GarageBand compiled `.nib` UI resources for off-screen dialog/panel discovery.
- installed GarageBand/Logic-related macOS preferences and user defaults plist inspection.
- installed GarageBand.app localized strings, menu plists, Quick Help plists, and related UI text resources.
- installed GarageBand/Logic `.logikcs` key-command profiles and DefaultTouchBarAssignments metadata.
- installed Apple Loops discovery through standard macOS loop library paths.
- installed GarageBand/Logic `.patch`, `.cst`, `.pst`, and `.aupreset` discovery through app, system, and user patch roots.
- installed loop database metadata through the local Audio Music Apps SQLite index.
- installed GarageBand/Logic Sound Library discovery through standard Application Support and Audio Music Apps paths.

This is intentionally a general GarageBand agent, not only a small set of fixed commands.

## Requirements

- macOS with GarageBand installed.
- Node.js 20+.
- Xcode command line tools with `swiftc`.
- Accessibility permission for the app that launches this MCP server.
- Optional but recommended: an enabled IAC Driver or virtual MIDI destination.

## Build

```bash
cd /Users/harryneo/Downloads/thiking-machine/garageband-mcp
npm install
npm run build
```

Run a local smoke check:

```bash
npm run check
```

## Product Control Service

The repository also includes a product-facing control plane that wraps the low-level MCP tools with a persistent single-writer queue, isolated project/job directories, WebSocket events, export manifests, and structured aesthetic critique.

```bash
export GARAGEBAND_PRODUCT_TOKEN="replace-with-a-random-secret"
npm run product
```

It binds to `127.0.0.1:47821` by default. Set `GARAGEBAND_PRODUCT_HOST`, `GARAGEBAND_PRODUCT_PORT`, and `GARAGEBAND_PRODUCT_DATA` to override the listener and data root. Do not expose the service beyond a trusted network without setting `GARAGEBAND_PRODUCT_TOKEN` and terminating TLS at a reverse proxy.

Product endpoints:

- `POST /projects` with `name` plus either `sourcePath` or `templateId`
- `POST /projects/{id}/commands` with a reviewed semantic `tool` and `arguments`, or a deterministic play/stop/record/tempo instruction
- `POST /projects/{id}/imports` with `sourcePath` or `fileName` plus `dataBase64`
- `POST /projects/{id}/exports` with `format` (`WAVE`, `AIFF`, `MP3`, or `AAC`)
- `POST /projects/{id}/critiques` with `sourcePath`
- `GET /jobs/{id}`, `GET /workers`, and `GET /execution-levels`
- `WS /sessions/{projectId}` for job and worker events

Each Mac worker holds an exclusive GarageBand writer lease and executes one GarageBand job at a time. Offline critique work remains independent of the DAW. Adding machines later does not change the public job model.

The critique engine always produces eight evidence-backed perception dimensions and a Chinese summary. It uses local FFmpeg/FFprobe features by default. Set `GARAGEBAND_CRITIQUE_MODEL_COMMAND` to an executable that accepts an audio path and returns JSON containing optional `tempo`, `key`, `mood`, `style`, `instruments`, or additional numeric features. This is the stable adapter point for pretrained small models.

Example:

```bash
curl -H "Authorization: Bearer $GARAGEBAND_PRODUCT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Dream Demo","sourcePath":"/absolute/path/Dream Demo.band"}' \
  http://127.0.0.1:47821/projects
```

The self-test checks:

- whether macOS Accessibility control is trusted;
- whether CoreMIDI destinations are visible.

## MCP Config

Add this server to a Codex/Claude Desktop-style MCP config:

```json
{
  "mcpServers": {
    "garageband": {
      "command": "node",
      "args": [
        "/Users/harryneo/Downloads/thiking-machine/garageband-mcp/dist/index.js"
      ]
    }
  }
}
```

## Tool Coverage

The server exposes both semantic helpers and low-level primitives. The low-level primitives are what make broad GarageBand coverage possible: an AI can inspect the current UI tree, choose an element path, describe its attributes/actions, then press, focus, type, drag, scroll, or use a menu/shortcut.

### UI and Accessibility

- `garageband_ax_is_trusted`
- `garageband_interface_audit`
- `garageband_applescript_dictionary`
- `garageband_applescript`
- `garageband_launch`
- `garageband_open_file`
- `garageband_project_session`
- `garageband_project_chooser`
- `garageband_new_track`
- `garageband_tracks`
- `garageband_track_operation`
- `garageband_control_bar`
- `garageband_view_options`
- `garageband_recording_options`
- `garageband_mix_options`
- `garageband_project_settings`
- `garageband_project_file`
- `garageband_project_templates`
- `garageband_project_discovery`
- `garageband_project_package`
- `garageband_projectdata`
- `garageband_project_workflow`
- `garageband_media_file`
- `garageband_import_workflow`
- `garageband_movie`
- `garageband_library`
- `garageband_record_midi_take`
- `garageband_regions`
- `garageband_region_workflow`
- `garageband_track_workflow`
- `garageband_mix_workflow`
- `garageband_panel_workflow`
- `garageband_export_workflow`
- `garageband_capability_map`
- `garageband_windows`
- `garageband_screenshot`
- `garageband_visual_state`
- `garageband_ui_inventory`
- `garageband_ax_snapshot`
- `garageband_ax_describe`
- `garageband_ax_find`
- `garageband_ax_wait`
- `garageband_ax_press`
- `garageband_ax_action`
- `garageband_ax_set_value`
- `garageband_ax_focus`
- `garageband_click_menu`
- `garageband_menu_snapshot`
- `garageband_menu_command_index`
- `garageband_command_palette`
- `garageband_execute_menu_command`
- `garageband_keystroke`
- `garageband_transport`
- `garageband_type_text`
- `garageband_paste_text`
- `garageband_mouse_click`
- `garageband_mouse_drag`
- `garageband_scroll`
- `garageband_audio_devices`
- `garageband_audio_units`
- `garageband_app_bundle`
- `garageband_launch_services`
- `garageband_security_profile`
- `garageband_bundled_components`
- `garageband_spotlight`
- `garageband_quicklook`
- `garageband_user_state`
- `garageband_preferences`
- `garageband_localized_resources`
- `garageband_key_commands`
- `garageband_loop_library`
- `garageband_loop_database`
- `garageband_sound_library`

### MIDI

- `garageband_midi_topology`
- `garageband_midi_destinations`
- `garageband_send_midi`
- `garageband_create_midi_file`

## Example MIDI File Spec

```json
{
  "outPath": "/Users/harryneo/Downloads/thiking-machine/garageband-mcp/out/dark-techno.mid",
  "spec": {
    "tempo": 128,
    "tracks": [
      {
        "name": "Bass",
        "channel": 0,
        "program": 38,
        "notes": [
          { "beat": 0, "note": "F1", "durationBeats": 0.5, "velocity": 108 },
          { "beat": 1.5, "note": "F1", "durationBeats": 0.5, "velocity": 92 },
          { "beat": 2, "note": "Ab1", "durationBeats": 0.5, "velocity": 96 },
          { "beat": 3, "note": "Eb1", "durationBeats": 0.5, "velocity": 96 }
        ]
      },
      {
        "name": "Lead",
        "channel": 1,
        "program": 81,
        "notes": [
          { "beat": 0, "note": "C4", "durationBeats": 0.25, "velocity": 72 },
          { "beat": 0.5, "note": "Eb4", "durationBeats": 0.25, "velocity": 78 },
          { "beat": 1, "note": "F4", "durationBeats": 0.25, "velocity": 84 },
          { "beat": 1.5, "note": "Ab4", "durationBeats": 0.25, "velocity": 88 }
        ]
      }
    ]
  }
}
```

After creating the MIDI file, call `garageband_open_file` with the returned path.

## Example Live MIDI Events

```json
{
  "destination": "GarageBand Virtual In",
  "channel": 0,
  "events": [
    { "timeMs": 0, "type": "note_on", "note": 60, "velocity": 96 },
    { "timeMs": 250, "type": "note_off", "note": 60 },
    { "timeMs": 250, "type": "note_on", "note": 63, "velocity": 96 },
    { "timeMs": 500, "type": "note_off", "note": 63 }
  ]
}
```

GarageBand must have a software instrument track selected or record-enabled for live MIDI input to be useful.

Supported live MIDI event types:

- `note_on`
- `note_off`
- `cc`
- `program`
- `channel_pressure`
- `poly_pressure`
- `pitch_bend`
- `raw`

## CoreMIDI Topology

`garageband_midi_topology` expands MIDI discovery beyond output destinations:

- global CoreMIDI sources and destinations;
- devices, entities, sources, and destinations;
- display names, manufacturers, models, unique IDs, driver owners;
- offline/private endpoint state.

Use it when `garageband_midi_destinations` is empty: the topology can still reveal installed but offline devices such as IAC Driver buses.

## Audio Devices

`garageband_audio_devices` lists macOS CoreAudio devices relevant to GarageBand recording and playback:

- default input/output/system output device IDs;
- input/output stream counts;
- nominal sample rate;
- manufacturer, UID, model UID, transport type;
- filters for `input`, `output`, and `duplex` devices.

This is read-only discovery. Changing GarageBand's selected input/output device still goes through GarageBand settings or macOS system settings.

## Audio Units

`garageband_audio_units` enumerates installed macOS AudioUnit components:

- `music_device`
- `music_effect`
- `effect`
- `generator`
- `midi_processor`
- and related AudioUnit component types

Use `query` to search by component name, type, subtype, manufacturer, or category. This discovers what GarageBand may offer as instruments/effects, but inserting a plug-in and editing parameters still goes through GarageBand's visible UI, menus, and AX controls.

## App Bundle

`garageband_app_bundle` inspects the installed GarageBand application bundle without launching it:

- `summary`
- `info_plist`
- `document_types`
- `resources`
- `inspect_resource`

It reads `/Applications/GarageBand.app` by default. The tool exposes Info.plist identity, version, AppleScript flag, iCloud containers, document types, imported/exported UTIs, executable metadata, and bundled resources such as Project Templates, Patches, Plug-In Settings Internal, AppleLoopsIndex, NIBs, strings, images, and plists. Resource inspection is read-only and path-guarded to stay inside the app bundle.

## Music Apps Resources

`garageband_music_app_resources` inspects GarageBand's bundled Apple Music Apps resource frameworks:

- `status`
- `frameworks`
- `search`
- `inspect`
- `mapping`

It reads `MAResources.framework`, `MAResourcesGB.framework`, and `MAResourcesPlugInsShared.framework` under `GarageBand.app/Contents/Frameworks`. These contain mapping plists and thousands of UI/music assets for transport, mixer, editor, piano-roll, score, drummer, keyboard, Smart Controls, plug-ins, and window chrome. `mapping` flattens resource mapping plists such as `MAResourcesMapping.plist`, making it useful for discovering asset names like quantize controls, drum editor elements, note images, score glyphs, and other hidden UI resources before visual/AX automation.

## Asset Catalogs

`garageband_asset_catalogs` parses GarageBand's compiled CoreUI `.car` asset catalogs with `assetutil`:

- `status`
- `list`
- `inspect`
- `search`

It discovers catalogs in `GarageBand.app/Contents/Resources` and bundled frameworks such as `MAMixer`, `MAPlugInGUISwift`, `MASwiftUIControls`, `MAResources`, `MAResourcesGB`, and related appearance catalogs. Search exposes asset names, rendition names, asset types, colorspaces, glyph sizes, scales, pixel dimensions, template flags, and SHA digests. Use it to find hidden UI glyphs and colors such as arpeggiator icons, mixer controls, plug-in XY pad colors, toolbar appearances, and vector assets before screenshot or AX work.

## LaunchServices

`garageband_launch_services` inspects macOS LaunchServices registration without changing it:

- `status`
- `document_types`
- `search`
- `inspect_file`

It combines GarageBand's Info.plist document/UTI declarations with bounded `lsregister -dump` searches. Use it to see which UTIs and extensions GarageBand claims, such as `.band`, `.gbProj`, `.mwand`, `.logicx`, MIDI/audio-related types, and Spotlight importer claims. `inspect_file` reads a target file's Spotlight content type and then finds matching LaunchServices type/claim blocks, which helps explain why `garageband_open_file` should or should not route a package to GarageBand.

## Security Profile

`garageband_security_profile` inspects GarageBand's macOS security and permission declarations without changing them:

- `summary`
- `signature`
- `entitlements`
- `xattrs`

It reads `codesign` metadata, entitlements, Info.plist privacy usage descriptions, iCloud container declarations, and app extended attributes. This covers declared capabilities such as sandboxing, microphone/audio input, Apple Events automation, AudioUnit hosting exceptions, Music library access, user-selected file access, network access, and iCloud containers. It does not read or modify the system TCC database; actual permission grants still depend on macOS privacy settings and user prompts.

## Bundled Components

`garageband_bundled_components` inspects GarageBand's bundled code and metadata packages without launching or loading them:

- `summary`
- `list`
- `search`
- `inspect`

It reads `GarageBand.app/Contents/Frameworks`, `Contents/PlugIns`, `Contents/PlugIns/MIDI Device Plug-ins`, and `Contents/Library/Spotlight`. It reports framework bundle IDs, executable metadata, app-extension points, QuickLook/thumbnail supported content types, MIDI device plug-in bundle IDs, Spotlight importer document types, Info.plist summaries, and bounded internal file listings. Inspection is read-only and path-guarded to stay inside the app bundle.

## Control Surfaces

`garageband_control_surfaces` inspects GarageBand's bundled MIDI Device Plug-ins without loading them:

- `status`
- `list`
- `search`
- `inspect`

It covers bundles such as `Logic Remote.bundle` and `iControl.bundle` under `GarageBand.app/Contents/PlugIns/MIDI Device Plug-ins`. Inspection reads Info.plist identity, executable metadata, bundled images, and printable executable strings. For Logic Remote this exposes transport/control paths such as `/cs/transport/play`, `/cs/transport/record`, click, cycle, track navigation, and marker navigation. Pairing or using a control surface still happens through GarageBand, Logic Remote, CoreMIDI, and network/OS state; this tool is a read-only capability map.

## User State

`garageband_user_state` inspects GarageBand-related user-state roots without changing them:

- `status`
- `roots`
- `search`
- `inspect`

It covers GarageBand sandbox containers, user Application Support, `~/Music/Audio Music Apps`, `~/Music/GarageBand`, saved application state, caches, logs, Preferences, and shared file-list locations. Search is bounded and path-guarded to standard GarageBand/Logic roots. Inspection understands plists and `.sfl2` files through `plutil`, SQLite databases through read-only `sqlite3`, GarageBand project packages through `garageband_project_package`, media through `garageband_media_file`, and patch/preset files through the patch-library inspector. macOS privacy may make some roots visible but non-enumerable; the tool reports that as access metadata instead of hanging.

## ProjectData Reverse Engineering

`garageband_projectdata` inspects GarageBand's private `projectData` files without treating them as a stable public API:

- `inspect`
- `schema`
- `search`
- `diff`
- `extract`
- `experimental_patch`

The read-only actions detect XML, binary plist, JSON-like, or opaque binary forms; return size, hash, headers, root XML tag, tag/attribute/path counts, semantic buckets, UUID/media references, and bounded search matches. `diff` compares two project packages by hash, size, XML tag/key/path counts, and semantic buckets. `experimental_patch` is deliberately guarded: it requires `allowExperimentalWrite: true`, copies the source project to `out/experimental-projectdata-*`, writes only the copy, leaves a backup beside the copied ProjectData file, reinspects package health, and can optionally open the copied project for session verification. It never edits the original project package.

## Capability And Workflow Tools

`garageband_capability_map` reports coverage as direct tools, executable recipes, experimental paths, or unavailable private APIs. The high-level workflow tools compose lower-level AX/menu/file/MIDI primitives:

- `garageband_track_workflow`
- `garageband_import_workflow`
- `garageband_region_workflow`
- `garageband_mix_workflow`
- `garageband_panel_workflow`
- `garageband_export_workflow`
- `garageband_project_workflow`

These cover the remaining disposable-project workflows: four track-type creation, import preflight/open, region split/join/delete plus move/resize/loop/quantize recipes, mix controls across visible tracks, Smart Controls/Editor/Keyboard/Musical Typing/Loop Browser verification, WAVE/AAC/MP3/AIFF export validation, and save-copy/reopen project flows. Destructive actions require `allowDestructive`; write operations require `allowWrite` or `allowExperimentalWrite` where applicable.

## Spotlight Metadata

`garageband_spotlight` uses macOS Spotlight without opening GarageBand:

- `status`
- `search`
- `inspect`

`status` reports registered GarageBand/Logic Spotlight importers and bundled importer packages. `search` uses fixed `mdfind` content-type predicates for GarageBand projects, bundled-style templates, Learn to Play lessons, Logic projects, audio, movies, or any GarageBand package, with optional `-onlyin` root and post-filter query. `inspect` reads selected `mdls` attributes for a path, including content type, content-type tree, kind, dates, duration, audio fields, genre, authors, and where-from metadata. This is read-only and depends on the system Spotlight index being enabled and up to date.

## Quick Look

`garageband_quicklook` inspects and uses GarageBand's macOS Quick Look surface:

- `status`
- `inspect`
- `thumbnail`

`status` reports the bundled Quick Look preview and thumbnail app extensions. `inspect` reads Spotlight type metadata for a target path and reports known GarageBand package preview assets such as `Alternatives/000/WindowImage.jpg` or bundled template thumbnails. `thumbnail` runs `qlmanage -t` with a timeout and writes generated files to an explicit output directory; it requires `allowWrite: true`. Quick Look extensions can crash or block for some project packages depending on macOS state, so failures and timeouts are returned as diagnostics rather than hanging the MCP server.

## Help Resources

`garageband_help_resources` searches GarageBand's bundled local help resources without opening Help Viewer:

- `status`
- `files`
- `read`
- `search`

It reads locale-specific resources such as `HelpMenu.plist`, `QuickHelp.plist`, `QuickHelpDefault.plist`, `OverlayHelp.plist`, `WhatsNew.html`, and local unavailable/loading HTML pages. Use it to find GarageBand's own wording for UI areas, editors, Loop Browser, Smart Controls, Score Editor, plug-in controls, export/help menu entries, and other workflow hints. Plist resources can be flattened into key/value rows, while HTML is converted to plain text for search.

## NIB Resources

`garageband_nib_resources` indexes GarageBand's compiled `.nib` UI resources without launching the app:

- `status`
- `list`
- `inspect`
- `search`

It covers bundled UI definitions such as Preferences, export/share sheets, movie panels, editor inspectors, track sheets, lesson views, welcome/about panels, and other dialogs. Modern `ibtool` cannot open these compiled nibs, so the tool reports file metadata plus printable strings such as controller class names, title keys, radio/button option labels, and format labels. Use it to preflight hidden dialog structure before opening a GarageBand workflow through AX or menus.

## Preferences

`garageband_preferences` inspects GarageBand/Logic-related macOS user defaults plist files without writing to them:

- `domains`
- `read`
- `search`

It scans standard Preferences roots such as `~/Library/Preferences`, relevant GarageBand container preferences folders, and `/Library/Preferences` for GarageBand/Logic/MusicApps plist domains. It reports discovered domains, top-level key counts, key-kind summaries, and flattened keys where the plist can be safely read. Container preference files can block normal file reads on some systems, so those are exposed as metadata-only entries with `readable: false` instead of hanging the MCP server. `search` can look across keys and optionally values; `read` can include primitive values or raw parsed plists when explicitly requested. Missing preference files are reported as diagnostics, because GarageBand may not create a plist until a setting has changed or cfprefsd flushes it.

## Localized Resources

`garageband_localized_resources` searches and parses GarageBand's localized UI resources without launching it:

- `locales`
- `files`
- `search`
- `read`

It reads `.strings`, `.stringsdict`, and `.plist` files under GarageBand's `.lproj` resource folders. This covers UI/menu text, alert strings, preference labels, Quick Help plists, Help menu plists, scale names, patch names, loop names, and Smart Controls strings. Search flattens nested plist/string structures into key/value rows, making it useful for finding stable UI text before AX/menu automation.

## Key Commands

`garageband_key_commands` inspects GarageBand's bundled key-command and Touch Bar metadata without launching it:

- `profiles`
- `inspect_profile`
- `touch_bar`

It lists `.logikcs` profiles from `GarageBand.app/Contents/Resources/Key Commands`, including Default, U.S., localized profiles, and Pro Tools-style mappings. Profile inspection reports Content, Version, file stats, and a stable hash/header for the opaque `LogicBinaryPreferences` assignment blob. Touch Bar inspection parses readable command-id metadata from `DefaultTouchBarAssignments.plist`, including short names and color IDs, and reports the compressed/inflated assignment blob by size/hash. It does not edit or guess Apple's private key-command binary format.

## Apple Loops

`garageband_loop_library` discovers installed Apple Loops without opening GarageBand:

- `roots`
- `search`
- `inspect`

It searches standard roots such as `/Library/Audio/Apple Loops`, returns file paths and collection/vendor hints, and can inspect a loop with `afinfo` plus Spotlight `mdls` metadata. Importing or arranging a loop in a project still goes through GarageBand's open-file, drag/drop, Loop Browser, or other visible UI workflows.

## Loop Database

`garageband_loop_database` queries the local Audio Music Apps loop database without opening GarageBand:

- `status`
- `search`
- `keywords`
- `jam_packs`
- `inspect`

It reads `~/Music/Audio Music Apps/Databases/LoopsDatabaseV10.db` through `/usr/bin/sqlite3` in read-only mode. Search returns loop-browser metadata such as filename, tempo, key, duration, collection, author, instrument type, genre, descriptors, MIDI availability, and jam pack names. `inspect` reads one loop entry plus related metadata, user rating/favorite fields, loudness rows, and jam pack links. The tool exposes fixed read-only queries only; it does not accept arbitrary SQL.

## Sound Library

`garageband_sound_library` discovers installed GarageBand and Logic sound-library resources without opening GarageBand:

- `roots`
- `search`
- `inspect`

It searches standard roots such as `/Library/Application Support/GarageBand`, `/Library/Application Support/Logic`, and `~/Music/Audio Music Apps`. It classifies audio samples, sampler instruments, presets, Learn to Play lessons, chord trainer files, tag pools, databases, and plists. Audio samples are inspected with `afinfo` plus Spotlight metadata; plists are parsed with `plutil`; opaque databases and binary resources expose a small header fingerprint.

## Patch Library

`garageband_patch_library` inspects GarageBand and Logic patch resources without loading them into a project:

- `roots`
- `status`
- `search`
- `inspect`

It searches app-bundled `Patches`, `Default Patches`, and `Plug-In Settings Internal`, plus standard system/user GarageBand and Logic support folders. It covers `.patch` packages, `.cst` channel strips, `.pst` plug-in settings, and `.aupreset` files. Patch package inspection reads `data.plist`, summarizes channel names/categories/sends/instrument IDs, and inspects `#Root.cst` with printable string extraction for Smart Controls and plug-in labels. This complements `garageband_library`, which operates the currently visible Library UI for the selected track.

## Generic Agent Loop

For most GarageBand workflows, use this loop:

1. `garageband_interface_audit` to inspect available control planes and current limitations.
2. `garageband_launch`
3. `garageband_project_session` to identify whether GarageBand is in a project, chooser, dialog, menu-bar-only startup state, or no-window state.
4. `garageband_visual_state`, `garageband_windows`, and `garageband_screenshot` when visual layout matters.
5. `garageband_ui_inventory` or `garageband_ax_snapshot` with a shallow depth to understand windows, roles, actions, and major regions.
6. `garageband_command_palette` or `garageband_menu_command_index` to discover available menu commands, enabled state, shortcut metadata, and risk classification.
7. Use `garageband_ax_find` or `garageband_ax_wait` when looking for a named button, text field, slider, region, dialog, or editor control.
8. `garageband_ax_describe` on promising element paths to inspect actions and values.
9. Use `garageband_ax_action`, `garageband_ax_set_value`, `garageband_ax_focus`, `garageband_type_text`, `garageband_keystroke`, or mouse tools.
10. Use `garageband_project_templates` to choose or instantiate a bundled new-project template.
11. Use `garageband_project_discovery` to find existing local projects or lessons before opening them.
12. Use `garageband_capability_map` to choose direct tools, recipes, or experimental paths for the next step.
13. Use `garageband_app_bundle`, `garageband_music_app_resources`, `garageband_asset_catalogs`, `garageband_launch_services`, `garageband_security_profile`, `garageband_bundled_components`, `garageband_control_surfaces`, `garageband_user_state`, `garageband_projectdata`, `garageband_spotlight`, `garageband_quicklook`, `garageband_help_resources`, `garageband_nib_resources`, `garageband_preferences`, `garageband_localized_resources`, `garageband_key_commands`, `garageband_loop_library`, `garageband_patch_library`, `garageband_loop_database`, `garageband_sound_library`, and `garageband_media_file` to preflight available projects, user state, private project data, and material before import.
14. Use `garageband_track_workflow`, `garageband_import_workflow`, `garageband_region_workflow`, `garageband_mix_workflow`, `garageband_panel_workflow`, `garageband_export_workflow`, and `garageband_project_workflow` for disposable-project end-to-end flows.
15. Use `garageband_send_midi` for live playing/recording or `garageband_create_midi_file` plus `garageband_import_workflow` for generated arrangements.

## Visual State

`garageband_visual_state` wraps CoreGraphics window inspection and screenshot capture:

- `windows`
- `capture`

Capture results include the selected window, PNG/JPEG dimensions, file size, modification time, and a small byte sample used as a quick nonblank signal. Use it when AX reports controls but the agent needs visual evidence that GarageBand actually rendered the expected window, timeline, region, or panel.

## UI Inventory

`garageband_ui_inventory` summarizes the current Accessibility tree:

- role counts;
- AX action counts;
- actionable elements with paths;
- writable/value-bearing elements such as text fields, sliders, checkboxes, and pop-up buttons;
- optional role/query filtering.

Use it before low-level AX work to choose stable element paths for `garageband_ax_action`, `garageband_ax_set_value`, or `garageband_ax_focus`.

## Menu Command Coverage

GarageBand exposes much of its application functionality through menus. `garageband_menu_command_index` recursively opens top-level menus and returns command objects:

```json
{
  "id": "File > Open...",
  "path": ["File", "Open..."],
  "title": "Open...",
  "enabled": true,
  "shortcut": {
    "char": "o",
    "modifiersRaw": 0
  }
}
```

Execute an indexed command with:

```json
{
  "path": "File > Open..."
}
```

or:

```json
{
  "path": ["File", "Open..."]
}
```

Use menu indexing before relying on hard-coded command names, because GarageBand enables, disables, or renames some commands depending on whether a project, track, region, editor, or modal dialog is active.

For agent-facing menu work, prefer `garageband_command_palette`:

- `summary`
- `search`
- `status`
- `execute`

It wraps the same menu index with risk classification: commands that may open dialogs require `allowDialog: true`, and commands that look destructive, closing, quitting, deleting, or removing content require `allowDestructive: true`. Use the lower-level `garageband_execute_menu_command` only when you intentionally want direct menu-path execution.

## Interface Audit

`garageband_interface_audit` reports the current GarageBand control surface in one call:

- app path/version/build/running state;
- Accessibility permission;
- current project/session state;
- menu command summary and risk counts;
- CoreGraphics windowing and input-event tools;
- CoreMIDI destinations;
- Standard MIDI file support;
- AppleScript dictionary availability through `sdef`;
- user-state roots such as containers, Audio Music Apps, projects, preferences, caches, and shared file lists;
- capability-map summary including direct tools, recipes, experimental paths, unavailable private APIs, and unfinished count;
- known coverage limits.

Use it before a long automation run to decide whether the agent should use AX, menus, screenshots, MIDI, or generated files for the next step.

## AppleScript Dictionary

`garageband_applescript_dictionary` reads GarageBand's `sdef` dictionary and returns a parsed summary of suites, commands, classes, and enumerations. On GarageBand 10.4.14 this exposes the standard application/document/window scripting surface, not a DAW object model for tracks, regions, notes, plug-ins, or automation.

Set `includeRaw: true` to include the raw XML. The tool is read-only and does not execute AppleScript.

`garageband_applescript` executes the standard AppleScript surface with guarded actions:

- `app_properties`
- `document_count`
- `list_documents`
- `list_windows`
- `open_file`
- `save_front_document`
- `close_front_document`
- `quit`
- `run_script`

Read-only queries run without extra flags. `open_file` requires `allowDialog: true`; save/close/quit require `allowDestructive: true`; arbitrary scripts require `allowArbitraryScript: true`. Every call has a timeout so Apple Events cannot hang the agent indefinitely.

## Project Session

`garageband_project_session` gives agents a compact readiness check before doing project work:

- `status`
- `activate`
- `dismiss_dialog`
- `wait_for_project`
- `wait_for_chooser`
- `open_project`
- `terminate`
- `relaunch`

The returned `state` is one of `project`, `chooser`, `dialog`, `menu_bar_only`, `no_windows`, or `unknown`. The status payload includes CoreGraphics windows, AX windows, buttons, static text, visible tracks, and a bounded AX-node count. This catches a common GarageBand edge case where CoreGraphics still reports windows but Accessibility exposes only the app/menu bar; in that state an `open-file` call can report success without a usable project window appearing.

`open_project` accepts `projectPath` and optional `waitMs`; it opens the `.band` package through `NSWorkspace`, then waits until a real project UI is detected.

`terminate` and `relaunch` require `allowTerminate: true` because GarageBand may have unsaved changes. `relaunch` can also accept `projectPath`; when provided it terminates GarageBand, opens that project package, and waits for a real project UI.

## Transport

`garageband_transport` provides common DAW controls:

- `play_stop`
- `go_to_beginning`
- `record_toggle`
- `cycle_toggle`
- `metronome_toggle`
- `count_in_toggle`
- `move_forward`
- `move_back`

## Project Chooser

`garageband_project_chooser` covers the first GarageBand workflow surface:

- `choose_selected_template`
- `choose_empty_project`
- `open_existing_project`
- `show_new_project`
- `show_recent`
- `show_learn_to_play`
- `show_lesson_store`
- `show_project_templates`

It combines AX lookup with mouse fallback for chooser category rows that GarageBand exposes as static text rather than pressable controls.

## New Track Dialog

`garageband_new_track` covers the GarageBand "Create New Track" sheet:

- `open_dialog`
- `select_type`
- `create_selected`
- `cancel`
- `create_type`

Track types:

- `software_instrument`
- `drummer`
- `audio_mic_line`
- `audio_guitar_bass`

The tool uses the AX radio buttons exposed by GarageBand: "MIDI, Software Instrument", "Drummer, Rock", "Mic or Line, Audio", and "Guitar or Bass, Audio".

## Main Project Surface

`garageband_tracks` covers visible track discovery and selection:

- `list`
- `select`

`garageband_track_operation` covers common visible track-header/menu operations:

- `rename`
- `duplicate`
- `delete`
- `mute_toggle`
- `solo_toggle`
- `input_monitoring_toggle`
- `set_volume`
- `set_pan`

Rename uses clipboard paste because GarageBand's track-name field can drop characters when driven by low-level per-character key events.

`garageband_control_bar` covers visible transport/view controls:

- `status`
- `press`

Controls:

- `cycle`
- `record`
- `play`
- `stop`
- `forward`
- `rewind`
- `tuner`
- `count_in`
- `metronome`
- `library`
- `quick_help`
- `smart_controls`
- `editors`
- `note_pad`
- `loop_browser`

`garageband_view_options` covers panels and auxiliary windows exposed through the View and Window menus:

- `status`
- `show`
- `hide`
- `toggle`

Panels:

- `library`
- `smart_controls`
- `editor`
- `note_pad`
- `loop_browser`
- `keyboard`
- `musical_typing`

The tool reads menu labels such as `Show Note Pad` versus `Hide Note Pad`, then confirms the label changed after an action. This gives agents a stateful way to prepare the UI before editing notes, browsing loops, or using Musical Typing.

`garageband_recording_options` covers recording setup that lives partly in the control bar and partly in the Record menu:

- `status`
- `set_count_in`
- `set_count_in_enabled`
- `set_metronome_enabled`
- `toggle_count_in`
- `toggle_metronome`

`set_count_in` accepts `countIn` as `none`, `one_bar`, or `two_bars`, drives `Record > Count-in`, and waits until the menu checkmark confirms the requested selection. Count In and Metronome toggles use visible control-bar AX buttons when GarageBand exposes them; if the current AX state hides those controls, the tool returns `available: false` with the underlying reason.

`garageband_mix_options` covers automation-related Mix menu workflows:

- `status`
- `show_automation`
- `create_fade_out`
- `delete_selected_track_automation`
- `move_track_automation_with_regions`

The tool reads enabled state before executing. Disabled commands return `performed: false`; `delete_selected_track_automation` requires `allowDestructive: true`.

`garageband_project_settings` covers global project controls exposed in the LCD/control bar:

- `status`
- `set_tempo`
- `set_master_volume`
- `set_playhead_bar`
- `set_playhead_beat`
- `show_time_signature_menu`
- `show_key_signature_menu`

Tempo and master volume are written through AX slider values. Time signature and key signature expose pop-up menus; the tool opens them so an agent can inspect/select using AX/menu primitives.

## Recording

`garageband_record_midi_take` records generated MIDI into the selected GarageBand project:

1. Selects a visible track.
2. Optionally disables Count In and/or Metronome.
3. Presses Record.
4. Sends scheduled CoreMIDI events to an IAC/virtual MIDI destination.
5. Presses Stop.

The target track must be a software instrument or otherwise configured to receive MIDI from the selected CoreMIDI destination.

## Library And Patches

`garageband_library` covers the visible GarageBand Library for the selected track:

- `status`
- `list_categories`
- `list_patches`
- `search`
- `select_category`
- `select_patch`

It uses the Library panel's visible AX text rows plus mouse fallback. Select a category first, then list or select patches in that category.

## Project File And Export

`garageband_project_file` covers stable file/share entry points:

- `status`
- `save`
- `save_as_dialog`
- `save_as`
- `export_song_to_disk_dialog`
- `export_song_to_disk`
- `cancel_dialog`

`save_as` accepts `projectPath`, optional `overwrite`, and optional `waitMs`. It drives the macOS Save As panel with AX, asks GarageBand to save a unique temporary `.band` package in its default project location, waits for the package's `Alternatives/000/ProjectData`, then copies the complete package to `projectPath`. The GarageBand window remains attached to the temporary source package; call `garageband_open_file` with `projectPath` if the target copy should become the active document.

`export_song_to_disk` accepts `outPath`, optional `format` (`AAC`, `MP3`, `AIFF`, `WAVE`), and optional `waitMs`. It drives the macOS export panel with AX, writes a unique temporary export through GarageBand's current/default export location, moves the completed audio file to `outPath`, and waits for the requested file to appear.

## Media Files

`garageband_media_file` inspects files before opening or importing them into GarageBand:

- `inspect`
- `batch`

It recognizes audio, MIDI, movie, and image assets. Audio uses `afinfo` plus Spotlight metadata; MIDI reads the Standard MIDI header; movies use Spotlight media metadata; images report dimensions and file sampling. This is read-only and does not import the file.

## Project Package

`garageband_project_templates` discovers GarageBand's bundled New Project templates:

- `list`
- `search`
- `inspect`
- `instantiate`

It reads templates from `GarageBand.app/Contents/Resources/Project Templates`, including Keyboard Collection, Amp Collection, Voice, Hip Hop, Electronic, and Songwriter. It reports localized display name/description, tempo, key, time signature, track count, sample rate, thumbnail status, ProjectInformation metadata, and dependency counts. `instantiate` requires `allowWrite: true` and creates a new `.band` package by copying a bundled template; it does not edit private ProjectData.

`garageband_project_discovery` finds local GarageBand packages before opening them:

- `roots`
- `search`
- `inspect`

It searches bounded default roots such as `~/Music/GarageBand`, `~/Documents`, `~/Desktop`, and this server's `out` directory for `.band`, `.gbProj`, and `.mwand` packages. Search returns package paths, modification times, package kind, ProjectData presence, and `ProjectInformation.plist` status. `inspect` delegates `.band`/`.gbProj` packages to the deeper project package inspector and treats `.mwand` lesson packages as read-only package directories.

`garageband_project_package` provides read-only offline inspection of a `.band` package:

- `inspect`
- `list_files`
- `list_media`
- `read_plist`

It checks the package root, `Alternatives`, `Alternatives/*/ProjectData`, top-level `projectData`, `Resources/ProjectInformation.plist`, Media files, plist files, and basic integrity issues. It can parse plist metadata with macOS `plutil`, but it deliberately does not edit GarageBand's private `ProjectData` format.

`garageband_movie` covers File > Movie commands for scoring to picture:

- `status`
- `open_movie_dialog`
- `remove_movie`
- `export_audio_to_movie_dialog`
- `cancel_dialog`

`open_movie_dialog` requires `allowDialog: true` because it opens a system file picker that may not expose a reliable AX Cancel button in every macOS state. `remove_movie` requires `allowDestructive: true`.

## Regions

`garageband_regions` covers visible timeline regions:

- `list`
- `select`
- `split_at_playhead`
- `join_selected`
- `delete_selected`

Regions are discovered through the visible AX timeline items and can be visually confirmed with `garageband_screenshot`.

## Coverage Limits

GarageBand internals such as the project database, region model, plug-in parameter graph, piano-roll note list, and automation curves are not publicly exposed as a native API. This agent reaches those features through the same surfaces a user can operate: AX controls, menus, shortcuts, pointer operations, file import, and CoreMIDI. For true non-GUI DAW automation, Logic Pro or a DAW with a published scripting/control API is a better target.

## Permission Setup

Open macOS System Settings and grant the MCP host app permissions:

- Privacy & Security > Accessibility
- Privacy & Security > Automation
- Privacy & Security > Input Monitoring, if keystrokes are blocked
- Privacy & Security > Screen & System Audio Recording, if you add screenshot/OCR tooling later

For IAC:

1. Open Audio MIDI Setup.
2. Window > Show MIDI Studio.
3. Open IAC Driver.
4. Enable "Device is online".
5. Create or keep a bus named something like `GarageBand Virtual In`.

## Architecture

```text
AI client
  -> MCP stdio server (Node/TypeScript)
    -> MIDI file writer
    -> Swift native helper
      -> AXUIElement / Accessibility
      -> CoreGraphics keyboard/mouse/text events
      -> CoreGraphics window screenshots
      -> CoreMIDI / IAC Driver
      -> NSWorkspace app/file launch
```

The Swift helper is intentionally a small command-line bridge. That keeps native permissions and macOS API usage isolated from the MCP protocol layer.
