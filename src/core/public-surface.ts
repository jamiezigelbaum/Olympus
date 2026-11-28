/**
 * Olympus v0.4 public product surface.
 *
 * Positive lists are the release contract: repository-only and private-ops
 * capabilities may continue to exist in source while they are being moved or
 * deleted, but they cannot become public merely because a registry, directory,
 * or command dispatcher grows.
 */

export const V0_4_PUBLIC_NATIVE_TOOLS = [
  'olympus_limits',
  'argus_ping',
  'argus_list_models',
  'argus_complete',
  'source_answer',
  'source_index_status',
  'source_item_read',
  'source_deep_read',
  'source_deep_read_status',
  'source_index_search',
  'source_watch_create',
  'source_watches',
  'source_watch_cancel',
  'olympus_doctor',
  'olympus_setup_status',
  'ask_anonymously',
  // Importing an old export (owner decision, 2026-10-23): the agent only
  // asks, and the user approves on the computer's dashboard. Not on the
  // Hermes, remote or relay lists: those reach Olympus from outside this
  // computer.
  'archive_import',
  // The one-item privacy change (issue #1060): an agent finds an item and
  // raises it to Private; lowering is only on the dashboard on this computer.
  // Like archive_import, not on the Hermes, remote or relay lists yet.
  'privacy_item_find',
  'privacy_item_set',
  // Remote mode's agent route (owner decision, 2026-10-10): native only,
  // because only OpenClaw can vouch that the caller is the owner and run the
  // commands on the owner's computer (a paired node).
  'olympus_open_remote',
] as const;

// `source_answer_result` collects a slow source_answer that handed off to a
// background job (core/source-answer-jobs.ts). It is on the surfaces whose
// clients cut tool calls short and that can bind a job to its caller: stdio
// MCP (one client per `olympus serve` process; Codex, Claude Code and Hermes
// all cap tool calls) and remote (per connection). Native OpenClaw sets its
// own tool budget (timeoutMs up to 600000) and never hands off; a one-shot CLI
// process could not keep a job alive between two commands.
export const V0_4_PUBLIC_MCP_TOOLS = [
  'olympus_limits',
  'argus_ping',
  'argus_list_models',
  'argus_complete',
  'source_answer',
  'source_answer_result',
  'source_index_status',
  'source_item_read',
  'source_deep_read',
  'source_deep_read_status',
  'source_index_search',
  'olympus_doctor',
  'olympus_setup_status',
  'ask_anonymously',
  'archive_import',
  'privacy_item_find',
  'privacy_item_set',
] as const;

// Operation names, not typed command lines. `olympus_doctor` is exposed to the
// CLI as the command `olympus doctor` through its cliHints; see
// V0_4_PUBLIC_CLI_COMMANDS for the user-facing command roster.
export const V0_4_PUBLIC_CLI_OPERATIONS = [
  'olympus_limits',
  'argus_ping',
  'argus_list_models',
  'argus_complete',
  'source_answer',
  'source_index_status',
  'source_item_read',
  'source_deep_read',
  'source_deep_read_status',
  'source_index_search',
  'olympus_doctor',
  'olympus_setup_status',
  'ask_anonymously',
  'archive_import',
  'privacy_item_find',
  'privacy_item_set',
] as const;

// `ask_anonymously` (one typed question through zkAPI, owner decision
// 2026-10-10) is on every agent surface, so a user can ask from whichever
// agent they already use; a slow route hands off like source_answer and is
// collected with source_answer_result.
export const V0_4_HERMES_MCP_TOOLS = [
  'source_answer',
  'source_answer_result',
  'source_index_status',
  'ask_anonymously',
] as const;

// Remote MCP serves the Hermes operations plus reads of Personal items found
// through connection-bound opaque handles. Source watches stay native-only.
export const V0_4_PUBLIC_REMOTE_MCP_TOOLS = [
  ...V0_4_HERMES_MCP_TOOLS,
  'source_item_read',
  // Deep read (1.5 item 8): a remote agent names the set by a read handle and
  // sees progress only; the answer stays in Private answers on the computer.
  'source_deep_read',
  'source_deep_read_status',
] as const;

export const V0_4_PUBLIC_SKILL_DIRS = [
  'skills/ask-argus',
  'skills/ask-sources',
  'skills/import-archive',
] as const;

export const V0_4_PUBLIC_PACKAGE_NAME = 'olympus' as const;

// The source checkout is deliberately a different, private npm package. Even
// `npm pack --ignore-scripts` therefore cannot mint a same-name public artifact
// or select the repository's committed private runtime bundles.
export const V0_4_SOURCE_CHECKOUT_PACKAGE_NAME = 'olympus-source-checkout' as const;
export const V0_4_SOURCE_CHECKOUT_PACKAGE_FILES = [
  'LICENSE',
  'README.md',
] as const;

// Slice 3D builds public-only entrypoints and scans the exact npm archive for
// private code and tenant identities before these bytes can advance.
export const V0_4_PUBLIC_PACKAGE_BUILD_READY = true;

export const V0_4_PUBLIC_PLUGIN_CONFIG_KEYS = [
  'sovereignty',
  'worker',
  'identity',
  'argus',
  'email',
  'sourceIndex',
  'remote',
] as const;

export const V0_4_PUBLIC_CONNECT_SOURCES = [
  'google',
  'gmail',
  'google-drive',
  'dropbox',
  'telegram',
  'whatsapp',
  'venice',
  'readwise',
  // Not a data source: the model-provider API key every preset needs for
  // source-index embeddings. It is on the connect roster because that is the
  // only supported way to put the key where the supervised worker reads it.
  'gemini',
] as const;

export const V0_4_PUBLIC_SOURCE_IDS = [
  'gmail.email',
  'google_drive.docs',
  'dropbox.files',
  'local.files',
  'archive.imports',
  'x.bookmarks',
  'telegram.messages',
  'whatsapp.personal.messages',
  'readwise.library',
  'evernote.notes',
] as const;

export const V0_4_PUBLIC_CLI_COMMANDS = [
  'limits',
  'setup',
  'sovereignty init',
  'worker install',
  'worker status',
  'worker start',
  'worker stop',
  'worker restart',
  'worker foreground',
  'worker upgrade',
  'worker uninstall',
  'worker run',
  'engine install',
  'engine install-helper',
  'engine uninstall',
  'engine status',
  'engine restart',
  'engine logs',
  'engine stop',
  'engine start',
  'engine rollback',
  'engine verify',
  'connect google',
  'connect gmail',
  'connect google-drive',
  'connect dropbox',
  'connect telegram',
  'connect whatsapp',
  'connect venice',
  'connect readwise',
  'connect gemini',
  'connect status',
  'connect finish',
  'connections add',
  'connections pair',
  'connections list',
  'connections revoke',
  'connections status',
  'connections requests',
  'dashboard',
  'open',
  'open-handler install',
  'open-handler uninstall',
  'open-handler status',
  'server-mode status',
  'server-mode on',
  'server-mode off',
  'server-mode auto',
  'settings show',
  'setup status',
  'settings schema',
  'settings propose',
  'source answer',
  'source index status',
  'source index search',
  'source item read',
  'source extract-pdfs',
  'data export',
  'data verify',
  'data backup',
  'data restore',
  'data delete',
  'data restore',
  'tier set',
  'tier explain',
  'tier recheck',
  'tier rules',
  'tier classifier',
  'tier migrate',
  'doctor',
  'ask',
  'archive',
  'privacy item find',
  'privacy item set',
  'argus ping',
  'argus list',
  'argus complete',
  'zkapi install-tools',
  'zkapi check-confinement',
  'zkapi test-writer',
  'zkapi funding-date',
  'zkapi recover',
  'zkapi abandon',
  'serve',
] as const;

export const V0_4_PUBLIC_CLI_GLOBALS = [
  '--help',
  '-h',
  '--version',
  'version',
  '--tools-json',
] as const;

// Opaque subprocess entrypoints required by a declared public command. They
// are packaged implementation details, not advertised user commands.
export const V0_4_PACKAGE_INTERNAL_CLI_HELPERS = [
  '__oauth-detached-child',
  '__worker-service-run',
  '__prefetch-private-model',
  '__relay-service-run',
  '__engine-run',
  '__engine-server-mode',
] as const;

export interface PublicDashboardRoute {
  method: 'GET' | 'POST';
  path: string;
  prefix?: true;
}

export const V0_4_PUBLIC_DASHBOARD_ROUTES: readonly PublicDashboardRoute[] = [
  { method: 'GET', path: '/dashboard' },
  { method: 'GET', path: '/dashboard.json' },
  { method: 'GET', path: '/dashboard/auth-check' },
  { method: 'GET', path: '/dashboard/panel' },
  // The standalone opening handoff: a public constant page, a bearer-only
  // mint, and a ticket-authenticated redeem. See core/dashboard-launch.ts.
  { method: 'GET', path: '/dashboard/launch' },
  { method: 'POST', path: '/dashboard/control/launch' },
  { method: 'POST', path: '/dashboard/control/launch/redeem' },
  { method: 'POST', path: '/dashboard/control/session' },
  // The local-only mint behind the Outside help card: no bearer accepted,
  // loopback origin only; its sessions alone reach the consult routes.
  { method: 'POST', path: '/dashboard/control/session/local' },
  { method: 'POST', path: '/dashboard/dispositions' },
  { method: 'GET', path: '/oauth/callback/', prefix: true },
  { method: 'POST', path: '/dashboard/connect/oauth/start' },
  { method: 'POST', path: '/dashboard/connect/oauth/cancel' },
  { method: 'POST', path: '/dashboard/connect/api-key' },
  { method: 'POST', path: '/dashboard/connect/this-computer' },
  { method: 'POST', path: '/dashboard/models/check' },
  { method: 'POST', path: '/dashboard/models/first-run-privacy' },
  { method: 'POST', path: '/dashboard/models/judge' },
  { method: 'POST', path: '/dashboard/engine/computer-use' },
  // Settings › Back up and restore (#1065): local-grade control session only.
  { method: 'POST', path: '/dashboard/backup/status' },
  { method: 'POST', path: '/dashboard/backup/settings' },
  { method: 'POST', path: '/dashboard/backup/passphrase' },
  { method: 'POST', path: '/dashboard/backup/run' },
  { method: 'POST', path: '/dashboard/backup/browse' },
  { method: 'POST', path: '/dashboard/backup/restore' },
  { method: 'POST', path: '/dashboard/engine/go-easy' },
  { method: 'POST', path: '/dashboard/engine/update' },
  { method: 'POST', path: '/dashboard/engine/update/status' },
  { method: 'POST', path: '/dashboard/settings/proposal/apply' },
  { method: 'POST', path: '/dashboard/settings/proposal/discard' },
  { method: 'POST', path: '/dashboard/models/local/discover' },
  { method: 'POST', path: '/dashboard/models/local/test' },
  { method: 'POST', path: '/dashboard/models/local/save' },
  { method: 'POST', path: '/dashboard/models/choice' },
  { method: 'POST', path: '/dashboard/models/addable' },
  { method: 'POST', path: '/dashboard/sync-now' },
  { method: 'POST', path: '/dashboard/embedding-priority' },
  { method: 'POST', path: '/dashboard/tools/call' },
  { method: 'POST', path: '/dashboard/disconnect' },
  { method: 'POST', path: '/dashboard/delete-source-data' },
  { method: 'POST', path: '/dashboard/unpair' },
  { method: 'POST', path: '/dashboard/messaging/start' },
  { method: 'POST', path: '/dashboard/messaging/status' },
  { method: 'POST', path: '/dashboard/messaging/respond' },
  { method: 'POST', path: '/dashboard/messaging/cancel' },
  { method: 'POST', path: '/dashboard/messaging/chats' },
  { method: 'POST', path: '/dashboard/messaging/scope' },
  // Importing an archive: the upload of a dropped file or folder (start, one
  // request per file, status, cancel), approval, Decline, Remove and Stop
  // (archive-import/dashboard.ts). Control session only.
  { method: 'POST', path: '/dashboard/archive-import/upload-start' },
  { method: 'POST', path: '/dashboard/archive-import/upload-file' },
  { method: 'POST', path: '/dashboard/archive-import/upload-status' },
  { method: 'POST', path: '/dashboard/archive-import/upload-cancel' },
  { method: 'POST', path: '/dashboard/archive-import/approve' },
  { method: 'POST', path: '/dashboard/archive-import/decline' },
  { method: 'POST', path: '/dashboard/archive-import/remove' },
  { method: 'POST', path: '/dashboard/archive-import/stop' },
  // One item's privacy label on the Privacy tab (classification/
  // tier-owner-items.ts): find an item, and set it Personal or Private or back
  // to the judge. Local control session only (workers/http.ts
  // DASHBOARD_PRIVACY_ITEM_PATHS).
  { method: 'POST', path: '/dashboard/privacy/items/find' },
  { method: 'POST', path: '/dashboard/privacy/items/set' },
  { method: 'POST', path: '/dashboard/privacy/items/status' },
  { method: 'POST', path: '/dashboard/privacy/items/read' },
  { method: 'POST', path: '/dashboard/privacy/judge-check' },
  // Remote agent connections: mint a pairing code, create a key (shown once),
  // revoke, and turn remote access on or off. Same control-session custody as
  // every route above.
  { method: 'POST', path: '/dashboard/agents/pairing-code' },
  { method: 'POST', path: '/dashboard/agents/keys' },
  { method: 'POST', path: '/dashboard/agents/revoke' },
  { method: 'POST', path: '/dashboard/agents/remote-access' },
  // Outside help (the Mac dashboard card, stage C5): the one place consults
  // are turned on. Control session only; the Gateway bearer is refused at the
  // HTTP boundary (workers/http.ts DASHBOARD_CONSULT_CONTROL_PATHS).
  { method: 'POST', path: '/dashboard/consult' },
  { method: 'POST', path: '/dashboard/consult/route' },
  { method: 'POST', path: '/dashboard/consult/route/add' },
  { method: 'POST', path: '/dashboard/consult/recover' },
  { method: 'POST', path: '/dashboard/consult/abandon' },
  { method: 'POST', path: '/dashboard/consult/tools/install' },
  { method: 'POST', path: '/dashboard/consult/writer' },
  { method: 'POST', path: '/dashboard/consult/writer/test' },
  { method: 'POST', path: '/dashboard/consult/standard' },
  // Private answers (design background-agents.md, B): Ask privately, and
  // Answer or Dismiss on a waiting question. Local control session only, as
  // above (workers/http.ts DASHBOARD_PRIVATE_ANSWERS_PATH).
  { method: 'POST', path: '/dashboard/private-answers' },
  // What AI apps received (#1061): the list, its retention, Clear and "This
  // should be Private". Local control session only, as above
  // (workers/http.ts DASHBOARD_APPS_RECEIVED_ROUTE).
  { method: 'POST', path: '/dashboard/apps-received' },
  // People (#1076): Same person, Not the same, Merge, Split and Rename. The
  // people list is Private: local control session only, as above
  // (workers/http.ts DASHBOARD_PEOPLE_PATH).
  { method: 'POST', path: '/dashboard/people' },
] as const;

export const V0_4_CANONICAL_DOCUMENTS = [
  'README.md',
  'INSTALL_FOR_AGENTS.md',
  'CONTRIBUTING.md',
  'docs/QUICKSTART.md',
  'docs/CONTRACTS.md',
  'docs/SOURCE_CAPABILITIES.md',
  'docs/TRUST_MODEL.md',
  'docs/SOVEREIGNTY_CONFIG.md',
  'docs/UNINSTALL.md',
  'docs/V0_4_RELEASE.md',
] as const;

export const V0_4_PUBLIC_PACKAGE_FILES = [
  'assets/icon.png',
  'assets/app-icon.png',
  // Consult gate vocabulary packs (src/core/consult-gate.ts), each beside its
  // licence file, listed one by one; docs/THIRD_PARTY_DATA.md describes them.
  'assets/consult/vocabulary/cldr-countries.txt.gz',
  'assets/consult/vocabulary/cldr-countries.LICENSE.txt',
  'assets/consult/vocabulary/cldr-units.txt.gz',
  'assets/consult/vocabulary/cldr-units.LICENSE.txt',
  'assets/consult/vocabulary/en-esdb.txt.gz',
  'assets/consult/vocabulary/en-esdb.LICENSE.txt',
  'assets/consult/vocabulary/es-hunspell.txt.gz',
  'assets/consult/vocabulary/es-hunspell.LICENSE.txt',
  'assets/consult/vocabulary/fr-grammalecte.txt.gz',
  'assets/consult/vocabulary/fr-grammalecte.LICENSE.txt',
  'assets/consult/vocabulary/nl-opentaal.txt.gz',
  'assets/consult/vocabulary/nl-opentaal.LICENSE.txt',
  'assets/consult/vocabulary/olympus-terms.txt.gz',
  'assets/consult/vocabulary/olympus-terms.LICENSE.txt',
  'assets/consult/vocabulary/places.txt.gz',
  'assets/consult/vocabulary/places.LICENSE.txt',
  'assets/consult/vocabulary/pt-br-hunspell.txt.gz',
  'assets/consult/vocabulary/pt-br-hunspell.LICENSE.txt',
  'assets/consult/vocabulary/pt-pt-hunspell.txt.gz',
  'assets/consult/vocabulary/pt-pt-hunspell.LICENSE.txt',
  'assets/consult/vocabulary/rx-brands.txt.gz',
  'assets/consult/vocabulary/rx-brands.LICENSE.txt',
  'assets/consult/vocabulary/rx-ingredients.txt.gz',
  'assets/consult/vocabulary/rx-ingredients.LICENSE.txt',
  'package.json',
  'openclaw.plugin.json',
  'index.js',
  'LICENSE',
  'CHANGELOG.md',
  'README.md',
  'INSTALL_FOR_AGENTS.md',
  'CONTRIBUTING.md',
  'THIRD_PARTY_NOTICES.md',
  'bin/olympus',
  'dist/index.js',
  'dist/cli.js',
  'dist/embedding-drain.js',
  'dist/litert-helper.js',
  'dist/secret-scan-worker.js',
  'dist/engine-control-worker.js',
  'dist/model-worker.js',
  'dist/control-ui/index.js',
  'scripts/telegram-pair.py',
  'scripts/telegram-telethon-reader.py',
  'scripts/telegram-requirements.txt',
  'scripts/telegram-build-requirements.txt',
  'scripts/macos-vision-ocr.js',
  'config/systemd/user/olympus-whisper-transcribe.sh',
  'tools/whatsapp-bridge/main.go',
  'tools/whatsapp-bridge/chat_list.go',
  'tools/whatsapp-bridge/chat_kinds.go',
  'tools/whatsapp-bridge/group_names.go',
  'tools/whatsapp-bridge/history_sync.go',
  'tools/whatsapp-bridge/wa_version.go',
  'tools/whatsapp-bridge/capture_status.go',
  'tools/whatsapp-bridge/media_files.go',
  'tools/whatsapp-bridge/media_serve.go',
  'tools/whatsapp-bridge/media_waiting.go',
  'tools/whatsapp-bridge/disk_unix.go',
  'tools/whatsapp-bridge/disk_other.go',
  'tools/whatsapp-bridge/session_lock_unix.go',
  'tools/whatsapp-bridge/session_lock_other.go',
  'tools/whatsapp-bridge/boot_darwin.go',
  'tools/whatsapp-bridge/boot_linux.go',
  'tools/whatsapp-bridge/boot_other.go',
  'tools/whatsapp-bridge/go.mod',
  'tools/whatsapp-bridge/go.sum',
  'tools/whatsapp-bridge/README.md',
  'skills/manifest.json',
  'skills/ask-argus/SKILL.md',
  'skills/ask-sources/SKILL.md',
  'skills/import-archive/SKILL.md',
  'config/olympus.example.json',
  'config/source-ingestion/dropbox.personal.ingestion.json',
  'config/sovereignty/presets/local-first.json',
  'config/sovereignty/presets/local-only.json',
  'config/sovereignty/presets/private-cloud-only.json',
  'config/sovereignty/presets/no-sensitive.json',
  'config/hermes/olympus.mcp.yaml',
  'integrations/hermes/ask-sources/SKILL.md',
  'integrations/agent-skills/ask-olympus/SKILL.md',
  'docs/QUICKSTART.md',
  'docs/CONTRACTS.md',
  'docs/SOURCE_CAPABILITIES.md',
  'docs/TRUST_MODEL.md',
  'docs/SOVEREIGNTY_CONFIG.md',
  'docs/UNINSTALL.md',
  'docs/V0_4_RELEASE.md',
  'docs/THIRD_PARTY_DATA.md',
] as const;

const PUBLIC_OPERATION_NAMES = {
  native: new Set<string>(V0_4_PUBLIC_NATIVE_TOOLS),
  mcp: new Set<string>(V0_4_PUBLIC_MCP_TOOLS),
  cli: new Set<string>(V0_4_PUBLIC_CLI_OPERATIONS),
  remote: new Set<string>(V0_4_PUBLIC_REMOTE_MCP_TOOLS),
} as const;

export function isV04PublicOperation(
  surface: keyof typeof PUBLIC_OPERATION_NAMES,
  operationName: string,
): boolean {
  return PUBLIC_OPERATION_NAMES[surface].has(operationName);
}

export function isV04PublicDashboardRoute(method: string, pathname: string): boolean {
  return V0_4_PUBLIC_DASHBOARD_ROUTES.some((route) =>
    route.method === method
    && (route.prefix === true ? pathname.startsWith(route.path) : pathname === route.path));
}
