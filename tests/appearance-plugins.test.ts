import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { readAppearancePluginArchive } from '../src/host/plugins/appearance/archive.js'
import { AppearancePluginStore } from '../src/host/plugins/appearance/store.js'
import { PluginError } from '../src/host/plugin-archive.js'
import {
  appearanceAccentForeground, appearanceContrastRatio, appearancePluginArchiveLimit,
  type AppearancePalette, type AppearancePluginManifest,
} from '../src/shared/appearance-plugins.js'
import { zip, type ZipEntry } from './fixtures/plugin-zip.js'

const manifest: AppearancePluginManifest = {
  schemaVersion: 1, apiVersion: 1, kind: 'appearance', id: 'fjord', name: '蓝灰雨天',
  version: '1.0.0', description: '低饱和配色', entry: 'appearance.json',
}
const palette: AppearancePalette = {
  light: { accent: '#1a4d6d', surface: '#eff6f8', panel: '#dce8ed', ink: '#0d2b3d' },
  dark: { accent: '#91d4fc', surface: '#071922', panel: '#102530', ink: '#e8f4fc' },
}

function manifestEntry(value: unknown = manifest): ZipEntry {
  return ['manifest.json', Buffer.from(JSON.stringify(value))]
}

function paletteEntry(value: unknown = palette): ZipEntry {
  return ['appearance.json', Buffer.from(JSON.stringify(value))]
}

function expectError(status: number, code: string) {
  return (error: unknown) => error instanceof PluginError && error.status === status && error.code === code
}

test('appearance archive accepts only normalized light and dark sRGB colors with readable text', async () => {
  const signal = new AbortController().signal
  const source = zip([manifestEntry(), paletteEntry({
    ...palette, light: { ...palette.light, accent: palette.light.accent.toUpperCase() },
  })])
  assert.deepEqual(await readAppearancePluginArchive(source, signal), { manifest, palette })
  assert.equal(appearanceContrastRatio('#ffffff', '#000000'), 21)
  assert.equal(appearanceAccentForeground('#777777'), '#000000')
  assert.equal(appearanceAccentForeground('#121212'), '#ffffff')

  const invalid: [Buffer, string][] = [
    [zip([manifestEntry({ ...manifest, apiVersion: 2 }), paletteEntry()]), 'plugin_manifest_invalid'],
    [zip([manifestEntry({ ...manifest, kind: 'tool' }), paletteEntry()]), 'plugin_manifest_invalid'],
    [zip([manifestEntry({ ...manifest, permissions: [] }), paletteEntry()]), 'plugin_manifest_invalid'],
    [zip([manifestEntry(), paletteEntry({ light: palette.light })]), 'appearance_palette_invalid'],
    [zip([manifestEntry(), paletteEntry({ ...palette, dark: { ...palette.dark, accent: 'url(test)' } })]), 'appearance_palette_invalid'],
    [zip([manifestEntry(), paletteEntry({ ...palette, dark: { ...palette.dark, extra: '#112233' } })]), 'appearance_palette_invalid'],
    [zip([manifestEntry(), paletteEntry({ ...palette, light: { ...palette.light, ink: '#aabbcc' } })]), 'appearance_contrast_low'],
    [zip([manifestEntry(), paletteEntry({ ...palette, dark: { ...palette.dark, panel: '#afc8db' } })]), 'appearance_contrast_low'],
    [zip([manifestEntry(), paletteEntry(), ['plugins.js', Buffer.from('ignored')]]), 'plugin_archive_invalid'],
    [zip([manifestEntry(), ['nested/appearance.json', paletteEntry()[1]]]), 'plugin_archive_invalid'],
  ]
  for (const [input, code] of invalid) {
    await assert.rejects(readAppearancePluginArchive(input, signal), expectError(400, code))
  }
  const tooLargeEntry = zip([manifestEntry(), ['appearance.json', Buffer.alloc(8 * 1024 + 1, 0x20), true]])
  await assert.rejects(readAppearancePluginArchive(tooLargeEntry, signal), expectError(413, 'plugin_archive_limit'))
  await assert.rejects(readAppearancePluginArchive(Buffer.alloc(appearancePluginArchiveLimit + 1), signal),
    expectError(413, 'plugin_archive_limit'))
  await assert.rejects(readAppearancePluginArchive(source, AbortSignal.abort()), { name: 'AbortError' })
})

function store(db: DatabaseSync) {
  db.exec('CREATE TABLE IF NOT EXISTS audit (actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT)')
  const write = db.prepare('INSERT INTO audit VALUES (?, ?, ?)')
  return new AppearancePluginStore(db, (actor, action, target) => { write.run(actor, action, target) })
}

test('appearance mutations keep enabled/default state coherent across upgrade, rollback and SQLite backup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'moew-appearance-plugin-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const saved = join(directory, 'copy.sqlite')
  const db = new DatabaseSync(join(directory, 'source.sqlite'))
  const catalog = store(db)
  const actor = 'fixture-owner'
  const id = manifest.id
  const version2 = { ...manifest, version: '2.0.0' }
  const updatedPalette = { ...palette, dark: { ...palette.dark, accent: '#c1e3ff' } }
  try {
    assert.deepEqual(catalog.catalog(), { plugins: [], defaultPluginId: null })
    assert.throws(() => catalog.install(actor, manifest, palette, true), expectError(404, 'plugin_missing'))
    assert.throws(() => catalog.setDefault(actor, id), expectError(404, 'plugin_missing'))
    assert.equal(catalog.install(actor, manifest, palette).plugins[0].enabled, false)
    assert.deepEqual(catalog.catalog().plugins, [])
    assert.throws(() => catalog.install(actor, manifest, palette), expectError(409, 'plugin_exists'))
    assert.throws(() => catalog.install(actor, manifest, palette, true), expectError(409, 'plugin_version_unchanged'))
    assert.throws(() => catalog.setDefault(actor, id), expectError(409, 'appearance_plugin_unavailable'))
    catalog.setEnabled(actor, id, true)
    catalog.setDefault(actor, id)
    catalog.setDefault(actor, id)
    catalog.install(actor, version2, updatedPalette, true)
    const expected = catalog.catalog()
    assert.deepEqual(expected, {
      plugins: [{ id, name: manifest.name, version: '2.0.0', description: manifest.description, enabled: true, palette: updatedPalette }],
      defaultPluginId: id,
    })

    db.exec(`
      CREATE TRIGGER reject_audit BEFORE INSERT ON audit
      BEGIN SELECT RAISE(ABORT, 'fixture audit unavailable'); END;
    `)
    assert.throws(() => catalog.setDefault(actor, null), /fixture audit unavailable/)
    assert.throws(() => catalog.setEnabled(actor, id, false), /fixture audit unavailable/)
    assert.throws(() => catalog.remove(actor, id), /fixture audit unavailable/)
    assert.throws(() => catalog.install(actor, { ...manifest, version: '3.0.0' }, palette, true), /fixture audit unavailable/)
    assert.deepEqual(catalog.catalog(), expected)

    db.exec('DROP TRIGGER reject_audit')
    await backup(db, saved)
    const reopenedDb = new DatabaseSync(saved)
    try {
      const reopened = store(reopenedDb)
      assert.deepEqual(reopened.catalog(), expected)
      assert.deepEqual(reopenedDb.prepare('SELECT action FROM audit ORDER BY rowid').all().map(row => row.action), [
        'appearance-plugin-install', 'appearance-plugin-enable', 'appearance-default', 'appearance-plugin-upgrade',
      ])
      const disabled = reopened.setEnabled(actor, id, false)
      assert.equal(disabled.defaultPluginId, null)
      assert.equal(disabled.plugins[0].enabled, false)
      assert.deepEqual(reopened.catalog(), { plugins: [], defaultPluginId: null })
      assert.equal(reopened.setEnabled(actor, id, true).defaultPluginId, null)
      reopened.setDefault(actor, id)
      assert.deepEqual(reopened.remove(actor, id), { plugins: [], defaultPluginId: null })
    } finally { reopenedDb.close() }
  } finally { db.close() }
})

test('appearance plugin library permits an in-place upgrade when the installation quota is full', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const catalog = store(db)
    for (let index = 0; index < 24; index++) catalog.install('fixture-owner', { ...manifest, id: `palette-${index}` }, palette)
    assert.throws(() => catalog.install('fixture-owner', manifest, palette), expectError(409, 'plugin_library_limit'))
    assert.doesNotThrow(() => catalog.install('fixture-owner', { ...manifest, id: 'palette-0', version: '2.0.0' }, palette, true))
    assert.equal(catalog.catalog(false).plugins.length, 24)
    assert.equal(catalog.catalog(false).plugins[0].version, '2.0.0')
  } finally { db.close() }
})
