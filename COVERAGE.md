# GarageBand MCP Coverage Matrix

This file tracks the current coverage strategy for GarageBand functionality.

GarageBand does not expose a complete object model for tracks, regions, notes, plug-ins, automation, or mix state. Coverage is therefore layered:

- Direct app/file control: `NSWorkspace`
- Bundled project templates: discover and instantiate GarageBand New Project templates
- Visible UI control: `AXUIElement`
- Visual UI feedback: CoreGraphics window listing and screenshots
- Non-accessible UI fallback: CoreGraphics keyboard/mouse/text events
- Menu commands: recursive menu command index plus menu execution
- Local project discovery: bounded search for `.band`, `.gbProj`, and `.mwand` packages
- Audio hardware discovery: CoreAudio device enumeration
- Plug-in discovery: AudioToolbox AudioComponent enumeration
- Application bundle discovery: Info.plist capabilities, document/UTI declarations, executable metadata, and bundled resources
- Music Apps resource framework discovery: MAResources, MAResourcesGB, MAResourcesPlugInsShared mappings and assets
- CoreUI asset catalog discovery: compiled `.car` colors, glyphs, images, vectors, and appearance resources
- LaunchServices discovery: document type registration, UTI claims, extension bindings
- Security profile discovery: code signing, entitlements, sandbox/privacy declarations, xattrs
- Bundled component discovery: frameworks, MIDI device plug-ins, app extensions, Spotlight importers
- Control-surface plug-in discovery: Logic Remote, iControl, MIDI Device Plug-ins, executable control-path strings
- Spotlight metadata discovery: registered importers, mdfind search, mdls inspection
- Quick Look discovery: preview/thumbnail app extensions, qlmanage thumbnail generation diagnostics
- Help resource discovery: Help menu, Quick Help, overlay help, What's New, local HTML
- NIB UI resource discovery: compiled dialogs, preferences, editors, panels, export/share sheets
- User defaults discovery: GarageBand/Logic-related Preferences plist domains
- Localized resource discovery: menu strings, Quick Help plists, alert text, preference labels, and UI text
- Key-command metadata discovery: bundled `.logikcs` profiles and Touch Bar command-id metadata
- Loop discovery: Apple Loops filesystem plus audio metadata inspection
- Patch/preset discovery: `.patch` packages, `.cst` channel strips, `.pst` plug-in settings, `.aupreset` files
- Loop index discovery: Audio Music Apps LoopsDatabaseV10.db read-only queries
- Sound library discovery: GarageBand/Logic samples, presets, lessons, tags, databases, and plists
- Musical input: CoreMIDI/IAC
- Headless composition draft: Standard MIDI file generation

## Implemented Coverage

| Area | Current tools | Verification |
| --- | --- | --- |
| Interface audit | `garageband_interface_audit` | Reports app metadata, Accessibility trust, session state, menu coverage, MIDI destinations, Standard MIDI support, AppleScript dictionary availability, and known limits |
| AppleScript | `garageband_applescript_dictionary`, `garageband_applescript` | Reads `sdef`, summarizes suites/commands/classes/enumerations, probes whether the public dictionary exposes DAW objects, and executes guarded standard app/document/window AppleScript actions |
| Launch/open | `garageband_launch`, `garageband_open_file` | App launches and AX root is readable |
| Project session | `garageband_project_session` | Distinguishes project, chooser, dialog, menu-bar-only, no-window, and unknown states using CG windows plus bounded AX evidence; `open_project` waits for real project UI; terminate/relaunch are guarded with `allowTerminate` |
| Project chooser | `garageband_project_chooser` | Current chooser categories are discoverable; category switching uses AX coordinates plus mouse fallback |
| New track sheet | `garageband_new_track` | Create New Track sheet exposes four AX radio buttons plus Create/Cancel |
| Tracks area | `garageband_tracks` | Track 1 Classic Electric Piano discovered and selectable from AX layout geometry |
| Track operations | `garageband_track_operation` | Track 1 renamed to `AI Electric Piano`; mute toggled twice; duplicate created Track 2 |
| Control bar | `garageband_control_bar`, `garageband_transport` | Play/Record/Cycle/view toggles exposed as AX checkboxes with values |
| View/panels | `garageband_view_options` | Status reads Library, Smart Controls, Editor, Note Pad, Loop Browser, Keyboard, and Musical Typing menu states; Note Pad and Loop Browser show/hide verified; Library restored visible |
| Recording options | `garageband_recording_options` | `Record > Count-in` menu options expose checkmarks; set to 2 Bars and back to None with verification; Count In/Metronome toggles return diagnostics when control-bar AX controls are hidden |
| Mix/automation | `garageband_mix_options` | Mix menu status reads automation/fade commands; disabled Show Automation returns `performed: false`; Move Track Automation with Regions toggled on and restored off; destructive automation delete is guarded |
| Project settings | `garageband_project_settings` | Read tempo/time/key/master volume/playhead; set tempo 121 then restored to 120 |
| Project file/export | `garageband_project_file` | Status found 6 file/share commands; Save As copy verified to requested `.band` path; Export Song to Disk dialog can be opened/canceled; verified WAVE export lands at requested `outPath` |
| Project templates | `garageband_project_templates` | Lists/searches/inspects bundled New Project templates, reads localized display names/descriptions plus tempo/key/tracks/sample rate/dependency counts, and can instantiate a copied `.band` with explicit `allowWrite` |
| Project discovery | `garageband_project_discovery` | Bounded read-only search over default roots finds `.band`, `.gbProj`, and `.mwand` packages, reports ProjectData/ProjectInformation presence, and can inspect found packages before opening |
| Project package | `garageband_project_package` | Read-only `.band` package inspection covers Alternatives, ProjectData, top-level projectData, Resources plist metadata, Media files, file listings, and plist parsing |
| ProjectData reverse engineering | `garageband_projectdata` | Detects XML/bplist/binary ProjectData, reports hashes, headers, XML tag/attribute/path/semantic summaries, bounded search/extract, schema aggregation, semantic diff, and guarded experimental copy-patching with `allowExperimentalWrite` |
| Media files | `garageband_media_file` | Read-only inspection covers audio via `afinfo`, MIDI header parsing, movie Spotlight metadata, image dimensions, and batch import preflight |
| Movie scoring | `garageband_movie` | File > Movie status reads Open/Remove/Export commands; Open Movie is guarded with `allowDialog` after system file picker proved unreliable to cancel through AX; Remove Movie is destructive-guarded |
| Library patches | `garageband_library` | Listed 16 categories and 6 visible patches; selected `Classic Suitcase Mk IV` and status confirmed it |
| MIDI recording | `garageband_record_midi_take` | Recorded a short C/E/G-style MIDI take via `GarageBand Virtual In`; screenshot confirms green MIDI regions |
| Regions | `garageband_regions` | Listed 2 visible `AI Electric Piano` MIDI regions and selected region 1 |
| Accessibility trust | `garageband_ax_is_trusted` | `npm run check` reports `trusted: true` |
| UI discovery | `garageband_ui_inventory`, `garageband_ax_snapshot`, `garageband_ax_find`, `garageband_ax_wait`, `garageband_ax_describe` | Inventory summarizes roles/actions/actionable/writable AX controls; `ax-find` finds named windows and controls |
| Visual inspection | `garageband_visual_state`, `garageband_windows`, `garageband_screenshot` | Window metadata is readable; visual state captures screenshots and reports dimensions, file size, and a simple nonblank signal when Screen Recording permission allows it |
| UI actions | `garageband_ax_press`, `garageband_ax_action`, `garageband_ax_set_value`, `garageband_ax_focus` | Native helper compiles and actions are exposed through MCP |
| Menu discovery | `garageband_menu_snapshot`, `garageband_menu_command_index`, `garageband_command_palette` | Current state enumerates menu entries and includes menu item checkmarks where AX exposes them; command palette summarizes/searches top-level menus with risk classification |
| Menu execution | `garageband_click_menu`, `garageband_execute_menu_command`, `garageband_command_palette` | Shares the same native command path executor; command palette guards dialog-opening and destructive commands |
| Keyboard/text | `garageband_keystroke`, `garageband_type_text`, `garageband_paste_text`, `garageband_transport` | Build passes; transport maps to GarageBand keyboard controls; paste is used for reliable text fields |
| Pointer fallback | `garageband_mouse_click`, `garageband_mouse_drag`, `garageband_scroll` | Native helper compiles and exposes CoreGraphics events |
| CoreAudio devices | `garageband_audio_devices` | Enumerates input/output/duplex audio devices, default device IDs, stream counts, sample rates, and transport types |
| AudioUnit discovery | `garageband_audio_units` | Enumerates installed AudioUnit components by category/query, including music devices and effects that GarageBand may expose as plug-ins |
| App bundle | `garageband_app_bundle` | Read-only app bundle inspection covers Info.plist identity/version, AppleScript flag, document types, imported/exported UTIs, executable metadata, Project Templates, Patches, Plug-In Settings Internal, AppleLoopsIndex, NIBs, strings, images, and plists |
| Music Apps resource frameworks | `garageband_music_app_resources` | Read-only inspection of GarageBand-bundled `MAResources`, `MAResourcesGB`, and `MAResourcesPlugInsShared` frameworks, including mapping plists and asset files for transport, mixer, editor, score, drummer, keyboard, Smart Controls, plug-ins, and shared UI resources |
| CoreUI asset catalogs | `garageband_asset_catalogs` | Read-only discovery/search/inspection of compiled `.car` asset catalogs in GarageBand.app and bundled frameworks using `assetutil`, exposing asset names, rendition names, types, colorspaces, glyph sizes, pixel dimensions, scales, template flags, and SHA digests |
| LaunchServices | `garageband_launch_services` | Read-only LaunchServices coverage combines GarageBand Info.plist document/UTI declarations with bounded `lsregister -dump` searches for type, claim, extension binding, and per-file association diagnostics |
| Security profile | `garageband_security_profile` | Read-only inspection covers code-signing metadata, entitlements, sandbox and privacy usage declarations, iCloud containers, app extended attributes, and the distinction between declared capability and actual TCC grants |
| Bundled components | `garageband_bundled_components` | Read-only discovery and inspection covers GarageBand.app frameworks, MIDI device plug-ins, QuickLook/Thumbnail extensions, Spotlight importers, Info.plist summaries, executable metadata, and bounded internal file listings |
| Control surfaces | `garageband_control_surfaces` | Read-only discovery and inspection of bundled MIDI Device Plug-ins/control surfaces such as Logic Remote and iControl, including Info.plist identity, resources, executable metadata, and printable transport/control-path strings |
| User state | `garageband_user_state` | Read-only status/search/inspection of GarageBand-related sandbox containers, Application Support, Audio Music Apps, user projects, preferences, saved state, caches, logs, and shared file lists, with plist, SQLite, project-package, media, and preset-aware inspection |
| Spotlight metadata | `garageband_spotlight` | Read-only Spotlight coverage reports registered GarageBand/Logic importers, searches indexed GarageBand projects/templates/lessons, Logic projects, audio, and movie assets with fixed predicates, and inspects selected `mdls` attributes |
| Quick Look | `garageband_quicklook` | Read-only Quick Look coverage reports bundled preview/thumbnail extensions, inspects Spotlight type metadata and known project preview assets, and runs guarded `qlmanage -t` thumbnail generation with explicit `allowWrite` and timeout diagnostics |
| Help resources | `garageband_help_resources` | Read-only listing/search/reading of bundled Help menu, Quick Help, Quick Help default, overlay help, What's New, and local HTML help resources across locales |
| NIB UI resources | `garageband_nib_resources` | Read-only listing/search/inspection of compiled `.nib` UI resources for preferences, editors, track sheets, lesson views, movie panels, export/share dialogs, and other hidden GarageBand UI definitions using metadata plus printable strings |
| Preferences | `garageband_preferences` | Read-only discovery, parsing, and search of GarageBand/Logic-related macOS user defaults plist files under standard Preferences roots, with key-kind summaries and optional flattened values |
| Localized resources | `garageband_localized_resources` | Read-only locale/file listing, key/value search, and parsing of `.strings`, `.stringsdict`, menu plists, Quick Help plists, alert text, preference labels, patch names, loop names, and Smart Controls strings |
| Key commands | `garageband_key_commands` | Read-only listing of bundled `.logikcs` profiles, profile Content/Version and opaque assignment-blob hashes, plus parsed DefaultTouchBarAssignments command IDs, short names, color IDs, and blob fingerprints |
| Apple Loops | `garageband_loop_library` | Finds standard Apple Loops roots, searches installed loop audio/MIDI files, and inspects loop files with `afinfo`/Spotlight metadata |
| Patch library | `garageband_patch_library` | Read-only semantic discovery and inspection of app/system/user GarageBand/Logic `.patch` packages, `.cst` channel strips, `.pst` plug-in settings, and `.aupreset` files, including patch `data.plist` summaries and printable string extraction from root channel strips |
| Loop database | `garageband_loop_database` | Read-only queries against `LoopsDatabaseV10.db` cover status/counts, loop search, keyword dictionary, jam packs, and per-loop metadata inspection |
| Sound Library | `garageband_sound_library` | Finds GarageBand/Logic sound-library roots, searches samples/instruments/presets/lessons/tags/databases/plists, and inspects audio/plist/binary headers without opening GarageBand |
| CoreMIDI | `garageband_midi_topology`, `garageband_midi_destinations`, `garageband_send_midi` | Topology enumerates sources/destinations/devices/entities and offline state; destinations can be sent note and extended MIDI events when available |
| MIDI file generation | `garageband_create_midi_file` | Smoke test generated a Standard MIDI file |
| Capability map | `garageband_capability_map`, `garageband_interface_audit` | Reports direct tools, executable recipes, experimental reverse-engineering paths, unavailable private APIs, workflow recipes, and unfinished count |
| Track workflow | `garageband_track_workflow` | High-level four-track-type creation and visible track-control verification workflow, with destructive delete guarded by `allowDestructive` |
| Import workflow | `garageband_import_workflow` | Preflights MIDI/audio/movie/loop files with media metadata, LaunchServices, Spotlight, opens target project when provided, imports/opens media, and compares visible region/session evidence |
| Region workflow | `garageband_region_workflow` | Wraps list/select/split/join/delete and returns executable recipes for move, resize, loop, and quantize when stable AX handles are unavailable |
| Mix workflow | `garageband_mix_workflow` | Verifies visible track mute, solo, input monitoring, volume, pan, and Mix-menu status through guarded AX/menu primitives |
| Panel workflow | `garageband_panel_workflow` | Opens Smart Controls, Editor/Piano Roll, Keyboard, Musical Typing, Loop Browser, and other panels, then returns AX summary plus optional screenshot evidence |
| Export workflow | `garageband_export_workflow` | Exports WAVE, AIFF, MP3, and AAC through GarageBand's Share dialog and validates generated media with the existing media inspector |
| Project workflow | `garageband_project_workflow` | Covers open-existing-project, save-copy, save-copy-and-reopen, close-front-document, relaunch, and executable project recipes with destructive guards |

## Workflow Coverage Status

The earlier workflow backlog is now represented by semantic workflow tools or explicit recipes:

- Track type creation, open-existing-project, import, delete-track, mix controls, region split/join/delete, save-copy/reopen, panel verification, and multi-format export are exposed as high-level workflow tools.
- Region move/resize/loop/quantize and key/time-signature menu selection remain recipe-backed where GarageBand does not expose stable public AX object handles.
- Private ProjectData direct mutation is experimental only and writes disposable copies guarded by `allowExperimentalWrite`.

## Practical Completion Standard

For this project, "coverage" means:

1. A function is directly available as a semantic MCP tool, or
2. It is discoverable through `garageband_menu_command_index`, or
3. It is reachable by a documented AX/menu/keyboard/mouse/CoreMIDI recipe.

Private GarageBand internals that are not exposed through AppleScript, Accessibility, menus, files, or MIDI cannot be covered as direct APIs.
