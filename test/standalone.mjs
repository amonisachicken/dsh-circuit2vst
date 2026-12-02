/**
 * Standalone wiring (`rustomp-standalone`): idempotent manifest edits and the
 * generated `main.rs`. The build itself needs cargo and network, so it is not
 * covered here — only the deterministic file wiring.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  enableNihPlugPatch,
  enableStandalone,
  enableStandaloneManifest,
  enableWorkspaceDependency,
  standaloneMain,
} from '../src/host/standalone.js'

const WORKSPACE = `[workspace]
members = ["plugin", "circuit"]

[workspace.dependencies]
rustomp-dsp = { path = "../.deps/rustomp/crates/rustomp-dsp" }
`

const PLUGIN = `[package]
name = "demo"
version = "0.1.0"

[lib]
name = "demo_lib"
crate-type = ["cdylib", "lib"]

[dependencies]
rustomp-dsp = { workspace = true }

[features]
default = ["gui"]
mono = []
stereo = []
gui = []
`

test('the workspace patch is added once, by path', () => {
  const first = enableNihPlugPatch(WORKSPACE, '../.deps/nih-plug')
  assert.equal(first.changed, true)
  assert.match(first.text, /\[patch\."https:\/\/github\.com\/robbert-vdh\/nih-plug\.git"\]\nnih_plug = \{ path = "..\/\.deps\/nih-plug" \}/)
  const second = enableNihPlugPatch(first.text, '../.deps/nih-plug')
  assert.equal(second.changed, false)
})

test('the workspace dependency is added once', () => {
  const first = enableWorkspaceDependency(WORKSPACE, '../.deps/rustomp-standalone/crates/rustomp-standalone')
  assert.equal(first.changed, true)
  assert.match(first.text, /^rustomp-standalone = \{ path = "\.\.\/\.deps\/rustomp-standalone\/crates\/rustomp-standalone" \}$/m)
  assert.equal(enableWorkspaceDependency(first.text, '../.deps/rustomp-standalone').changed, false)
})

test('the plugin manifest gains feature, dependency and bin once', () => {
  const first = enableStandaloneManifest(PLUGIN, 'demo-standalone')
  assert.equal(first.changed, true)
  assert.match(first.text, /standalone = \["dep:rustomp-standalone"\]/)
  assert.match(first.text, /rustomp-standalone = \{ workspace = true, optional = true \}/)
  assert.match(first.text, /\[\[bin\]\]\nname = "demo-standalone"\npath = "src\/bin\/standalone\.rs"\nrequired-features = \["standalone"\]/)
  const second = enableStandaloneManifest(first.text, 'demo-standalone')
  assert.equal(second.changed, false)
})

test('the generated main calls run::<crate::Type> with the app id', () => {
  const main = standaloneMain('demo_lib', 'Demo', 'com.example.demo.standalone')
  assert.match(main, /rustomp_standalone::run::<demo_lib::Demo>/)
  assert.match(main, /AppInfo::from_plugin::<demo_lib::Demo>\("com\.example\.demo\.standalone"\)/)
})

test('enableStandalone wires a project and is idempotent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'c2v-standalone-'))
  try {
    await mkdir(join(dir, 'plugin', 'src', 'generated'), { recursive: true })
    await writeFile(join(dir, 'Cargo.toml'), WORKSPACE, 'utf8')
    await writeFile(join(dir, 'plugin', 'Cargo.toml'), PLUGIN, 'utf8')
    await writeFile(join(dir, 'plugin', 'src', 'generated', 'plugin_impl.rs'), 'nih_export_vst3!(Demo);\n', 'utf8')

    const first = await enableStandalone(dir, { binName: 'demo-standalone', appId: 'com.example.demo.standalone' })
    assert.deepEqual(first.changed.sort(), ['Cargo.toml', 'plugin/Cargo.toml', 'plugin/src/bin/standalone.rs'])
    assert.equal(first.pluginType, 'Demo')
    assert.equal(first.libCrate, 'demo_lib')
    assert.ok(existsSync(join(dir, 'plugin', 'src', 'bin', 'standalone.rs')))

    const second = await enableStandalone(dir, { binName: 'demo-standalone', appId: 'com.example.demo.standalone' })
    assert.deepEqual(second.changed, [])
    const main = await readFile(join(dir, 'plugin', 'src', 'bin', 'standalone.rs'), 'utf8')
    assert.match(main, /demo_lib::Demo/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a hand-written main.rs is never overwritten', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'c2v-standalone-'))
  try {
    await mkdir(join(dir, 'plugin', 'src', 'bin'), { recursive: true })
    await mkdir(join(dir, 'plugin', 'src', 'generated'), { recursive: true })
    await writeFile(join(dir, 'Cargo.toml'), WORKSPACE, 'utf8')
    await writeFile(join(dir, 'plugin', 'Cargo.toml'), PLUGIN, 'utf8')
    await writeFile(join(dir, 'plugin', 'src', 'generated', 'plugin_impl.rs'), '', 'utf8')
    await writeFile(join(dir, 'plugin', 'src', 'bin', 'standalone.rs'), '// mine\n', 'utf8')
    await enableStandalone(dir, { binName: 'demo-standalone', appId: 'com.example.demo.standalone' })
    assert.equal(await readFile(join(dir, 'plugin', 'src', 'bin', 'standalone.rs'), 'utf8'), '// mine\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
