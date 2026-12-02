/**
 * Standalone-app support (`rustomp-standalone`).
 *
 * A project becomes a desktop app with three edits and one tiny `main.rs`:
 *
 * 1. the workspace patches nih-plug to the visibility fork the host needs;
 * 2. the plugin crate depends on `rustomp-standalone` behind a `standalone`
 *    feature and declares a `[[bin]]`;
 * 3. `src/bin/standalone.rs` calls `rustomp_standalone::run::<Plugin>`.
 *
 * The edits are idempotent and never overwrite a hand-written `main.rs`; the
 * build then runs `cargo build --release --features standalone` and hands the
 * binary to the standalone repository's packagers (`.app` / tar.gz / zip).
 */
import { existsSync } from 'node:fs'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { run } from './exec.js'

/** Marker so a second run can tell its own patch block apart. */
const PATCH_MARKER = '[patch."https://github.com/robbert-vdh/nih-plug.git"]'

/**
 * Ensure the workspace Cargo.toml patches nih-plug to the visibility fork.
 * @param text - workspace Cargo.toml.
 * @param patchPath - path cargo should use (usually a clone under deps/).
 * @returns `{text, changed}`.
 */
export function enableNihPlugPatch(text, patchPath) {
  if (text.includes(PATCH_MARKER)) return { text, changed: false }
  const block = `\n${PATCH_MARKER}\nnih_plug = { path = ${JSON.stringify(patchPath)} }\n`
  return { text: `${text.trimEnd()}\n${block}`, changed: true }
}

/**
 * Ensure `[workspace.dependencies]` exposes `rustomp-standalone`.
 * @param text - workspace Cargo.toml.
 * @param path - dependency path (relative to the project root).
 * @returns `{text, changed}`.
 */
export function enableWorkspaceDependency(text, path) {
  if (/^rustomp-standalone\s*=/m.test(text)) return { text, changed: false }
  const header = /^\[workspace\.dependencies\]$/m
  if (!header.test(text)) {
    return { text: `${text.trimEnd()}\n\n[workspace.dependencies]\nrustomp-standalone = { path = ${JSON.stringify(path)} }\n`, changed: true }
  }
  return {
    text: text.replace(header, `[workspace.dependencies]\nrustomp-standalone = { path = ${JSON.stringify(path)} }`),
    changed: true,
  }
}

/**
 * Ensure the plugin crate declares the `standalone` feature, its dependency and
 * the binary target.
 * @param text - plugin/Cargo.toml.
 * @param binName - binary name (`<slug>-standalone`).
 * @returns `{text, changed}`.
 */
export function enableStandaloneManifest(text, binName) {
  let next = text
  let changed = false

  if (!/^standalone\s*=\s*\["dep:rustomp-standalone"\]/m.test(next)) {
    // Append to the existing `[features]` table (it always exists in the template).
    if (/^\[features\]$/m.test(next)) {
      next = next.replace(/^\[features\]$/m, '[features]\nstandalone = ["dep:rustomp-standalone"]')
    } else {
      next = `${next.trimEnd()}\n\n[features]\nstandalone = ["dep:rustomp-standalone"]\n`
    }
    changed = true
  }

  if (!/^rustomp-standalone\s*=/m.test(next)) {
    next = next.replace(
      /^\[dependencies\]$/m,
      '[dependencies]\nrustomp-standalone = { workspace = true, optional = true }',
    )
    changed = true
  }

  if (!new RegExp(`^name\\s*=\\s*"${binName}"`, 'm').test(next)) {
    next = `${next.trimEnd()}\n\n[[bin]]\nname = "${binName}"\npath = "src/bin/standalone.rs"\nrequired-features = ["standalone"]\n`
    changed = true
  }

  return { text: next, changed }
}

/**
 * The hand-written `main.rs` the host crate expects.
 * @param libCrate - the plugin crate's library name (underscored).
 * @param pluginType - generated plugin struct (e.g. `RedFace`).
 * @param appId - standalone app id (must differ from CLAP/VST3/AU ids).
 * @returns Rust source.
 */
export function standaloneMain(libCrate, pluginType, appId) {
  return `// SPDX-License-Identifier: GPL-3.0-or-later

//! **手写的 standalone 入口**：把插件放进 \`rustomp-standalone\` 宿主。
//!
//! 用 \`circuit2vst standalone <project>\` 生成/更新；DSP、参数、编辑器都不用改。

fn main() {
    rustomp_standalone::run::<${libCrate}::${pluginType}>(
        rustomp_standalone::AppInfo::from_plugin::<${libCrate}::${pluginType}>("${appId}"),
    );
}
`
}

/**
 * Read the plugin struct name out of the generated `plugin_impl.rs`.
 * @param projectDir - project root.
 * @returns the struct name, or `Plugin` when the file is missing.
 */
export async function pluginTypeName(projectDir) {
  const path = join(projectDir, 'plugin', 'src', 'generated', 'plugin_impl.rs')
  if (!existsSync(path)) return 'Plugin'
  const text = await readFile(path, 'utf8')
  const match = /nih_export_vst3!\(\s*([A-Za-z_][\w]*)\s*\)/.exec(text)
  return match === null ? 'Plugin' : match[1]
}

/**
 * Read `[lib] name` (falling back to the package name with underscores).
 * @param projectDir - project root.
 * @returns crate name usable in Rust code.
 */
export async function libCrateName(projectDir) {
  const path = join(projectDir, 'plugin', 'Cargo.toml')
  const text = await readFile(path, 'utf8')
  const lib = /^\[lib\][\s\S]*?^name\s*=\s*"([^"]+)"/m.exec(text)
  if (lib !== null) return lib[1]
  const pkg = /^\[package\][\s\S]*?^name\s*=\s*"([^"]+)"/m.exec(text)
  return pkg === null ? 'plugin' : String(pkg[1]).replace(/-/g, '_')
}

/**
 * Enable the standalone app for one project (idempotent).
 * @param projectDir - project root.
 * @param options - `{binName, appId, libCrate, pluginType}` overrides.
 * @returns `{changed, binName, appId, pluginType, libCrate}`.
 */
export async function enableStandalone(projectDir, options = {}) {
  const changed = []
  const workspacePath = join(projectDir, 'Cargo.toml')
  const pluginPath = join(projectDir, 'plugin', 'Cargo.toml')
  const workspace = await readFile(workspacePath, 'utf8')
  const plugin = await readFile(pluginPath, 'utf8')

  const binName = options.binName ?? `${/^\[package\][\s\S]*?^name\s*=\s*"([^"]+)"/m.exec(workspace)?.[1] ?? 'plugin'}-standalone`
  const libCrate = options.libCrate ?? (await libCrateName(projectDir))
  const pluginType = options.pluginType ?? (await pluginTypeName(projectDir))
  const appId = options.appId ?? 'com.example.plugin.standalone'

  const patched = enableNihPlugPatch(workspace, '../.deps/nih-plug')
  // The host repository is a workspace; the crate lives under crates/.
  const withDep = enableWorkspaceDependency(patched.text, '../.deps/rustomp-standalone/crates/rustomp-standalone')
  if (patched.changed || withDep.changed) {
    await writeFile(workspacePath, withDep.text, 'utf8')
    changed.push('Cargo.toml')
  }

  const manifest = enableStandaloneManifest(plugin, binName)
  if (manifest.changed) {
    await writeFile(pluginPath, manifest.text, 'utf8')
    changed.push('plugin/Cargo.toml')
  }

  const mainPath = join(projectDir, 'plugin', 'src', 'bin', 'standalone.rs')
  if (!existsSync(mainPath)) {
    await mkdir(dirname(mainPath), { recursive: true })
    await writeFile(mainPath, standaloneMain(libCrate, pluginType, appId), 'utf8')
    changed.push('plugin/src/bin/standalone.rs')
  }

  return { changed, binName, appId, pluginType, libCrate }
}

/**
 * Package one built standalone binary with the host repository's packager.
 * @param settings - resolved plugin settings.
 * @param projectDir - project root.
 * @param meta - `{binary, binName, name, appId, version}`.
 * @returns `{artifacts: string[], log}`.
 */
export async function packageStandalone(settings, projectDir, meta) {
  const host = settings.standalone?.dir
  if (host === undefined) throw new Error('没有 standalone 宿主依赖：先运行 circuit2vst prepare（或 enable）')
  const platform = settings.platform
  const out = join(projectDir, 'dist')
  const script = platform === 'darwin'
    ? join(host, 'packaging', 'macos', 'make-app.sh')
    : platform === 'linux'
      ? join(host, 'packaging', 'linux', 'make-tar.sh')
      : platform === 'win32'
        ? join(host, 'packaging', 'windows', 'make-zip.sh')
        : null
  if (script === null || !existsSync(script)) {
    return { artifacts: [meta.binary], log: `没有 ${platform} 的打包脚本，只产出二进制：${meta.binary}` }
  }
  // `make-app.sh` derives the bundle name from the binary; the tar/zip packagers
  // need the binary name inside the archive, so only they take `--bin-name`.
  const args = [
    '--binary', meta.binary,
    ...(platform === 'win32' || platform === 'linux' ? ['--bin-name', meta.binName] : []),
    '--name', meta.name,
    '--app-id', meta.appId,
    '--version', meta.version,
    '--out', out,
  ]
  const result = await run('bash', [script, ...args], { timeoutMs: 600000 })
  const artifacts = result.stdout.split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('ARTIFACT:'))
    .map((line) => line.slice('ARTIFACT:'.length).trim())
  if (!result.ok) {
    throw Object.assign(new Error(`standalone 打包失败：${result.stderr.trim() || result.stdout.trim()}`), { log: `${result.stdout}\n${result.stderr}` })
  }
  return { artifacts: artifacts.length === 0 ? [meta.binary] : artifacts, log: result.stdout }
}

/**
 * Build the standalone binary for one project.
 * @param settings - resolved plugin settings.
 * @param projectDir - project root.
 * @param meta - `{binName, name, version}`.
 * @returns `{artifacts, log, binary}`.
 */
export async function buildStandalone(settings, projectDir, meta) {
  const result = await run('cargo', [
    'build', '--release', '--features', 'standalone', '--bin', meta.binName,
  ], { cwd: projectDir, timeoutMs: 1800000 })
  const log = `${result.stdout}\n${result.stderr}`
  if (!result.ok) {
    throw Object.assign(new Error(`standalone 构建失败：${result.stderr.trim().split('\n').slice(-12).join('\n')}`), { log })
  }
  const binary = join(projectDir, 'target', 'release', settings.platform === 'win32' ? `${meta.binName}.exe` : meta.binName)
  if (!existsSync(binary)) {
    throw Object.assign(new Error(`构建成功但没有找到 ${binary}`), { log })
  }
  return { binary, log }
}
